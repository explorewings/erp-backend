import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, desc, eq, ilike, inArray, isNotNull, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { AccessService } from '../access/access.service';
import { logClientActivity } from '../clients/client-activity';
import { ClientsService } from '../clients/clients.service';
import { clientVisibilityCondition } from '../clients/client-visibility';
import { canAddDeals, type CrmUser } from '../crm/crm-access';
import { CrmService } from '../crm/crm.service';
import { CrmDealsService } from '../crm/crm-deals.service';
import type { CreateCrmDealDto } from '../crm/dto/create-deal.dto';
import { DRIZZLE, DrizzleDb } from '../database.module';
import {
  bookingActivityLog,
  bookingPayments,
  bookings,
  calendarEvents,
  clients,
  crmDeals,
  crmPipelineStages,
  images,
  crmPipelines,
  resorts,
  tourPackages,
  users,
  type BookingActivityAction,
  type BookingRow,
  type BookingTripType,
  type NewBookingRow,
} from '../schema';
import { bookingAccess, bookingPermissions, canAccess, isSuper, type BookingActor } from './booking-access';
import { logBookingActivities, type BookingActivityEntry, type DbOrTx } from './booking-activity';
import { BookingCalendarService, type CalendarSyncReason } from './booking-calendar.service';
import { BOOKINGS_TIMEZONE, businessYear, nightsBetween, parsePlainDate } from './booking-dates';
import { BookingClientDto } from './dto/booking-client.dto';
import {
  AssignBookingDto,
  BookingClientContactQuery,
  BookingDealsLookupQuery,
  BookingHistoryQuery,
  BookingStatusDto,
  ListBookingsQuery,
  LookupQuery,
} from './dto/booking-actions.dto';
import { StorageService } from '../storage/storage.service';
import { CreateBookingDto } from './dto/create-booking.dto';
import { UpdateBookingDto } from './dto/update-booking.dto';
import { formatInr, fromPaise, normaliseMoney, paymentStatusFor, toPaise } from './money';

type Tx = Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];

type ResolvedTrip = {
  tripType: BookingTripType;
  resortId: number | null;
  packageId: number | null;
  tripTitle: string;
  /** Resort per-night price; null for packages. */
  unitPrice: string | null;
  /** Package catalogue price; null for resorts. */
  packagePrice: string | null;
};

const HISTORY_PAGE_SIZE = 100;
const LOOKUP_LIMIT = 20;
const PAYMENT_HISTORY_ACTIONS: BookingActivityAction[] = ['payment_added', 'payment_removed', 'payment_status_changed'];

/** `%term%` with LIKE wildcards escaped. */
const likeTerm = (value: string) => `%${value.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;

const paidSum = sql<string>`(SELECT COALESCE(SUM(p.amount), 0)::text FROM ${bookingPayments} p WHERE p.booking_id = ${bookings.id})`;
const hasLiveEvent = sql<boolean>`EXISTS (SELECT 1 FROM ${calendarEvents} ce WHERE ce.booking_id = ${bookings.id} AND ce.deleted_at IS NULL)`;

/**
 * Bookings core (docs/booking-plan.md §5–§8). Every money-changing write locks
 * the booking row, recomputes payment status from booking_payments, syncs the
 * calendar event and writes History in one transaction.
 */
@Injectable()
export class BookingsService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDb,
    private readonly clientsService: ClientsService,
    private readonly access: AccessService,
    private readonly calendar: BookingCalendarService,
    private readonly crm: CrmService,
    private readonly crmDeals: CrmDealsService,
    private readonly storage: StorageService,
  ) {}

  // ------------------------------------------------------------------ reads

  async list(user: BookingActor, query: ListBookingsQuery) {
    const page = query.page ?? 1;
    const pageSize = query.limit ?? 20;
    const assignee = alias(users, 'assignee');

    const conditions: SQL[] = [];
    if (query.q) {
      const term = likeTerm(query.q);
      conditions.push(
        or(
          ilike(bookings.bookingNumber, term),
          ilike(bookings.tripTitle, term),
          ilike(clients.name, term),
          ilike(clients.email, term),
          ilike(clients.phoneNumber, term),
        )!,
      );
    }
    if (query.status?.length) conditions.push(inArray(bookings.status, query.status as BookingRow['status'][]));
    if (query.paymentStatus?.length) {
      conditions.push(inArray(bookings.paymentStatus, query.paymentStatus as BookingRow['paymentStatus'][]));
    }
    if (query.tripType) conditions.push(eq(bookings.tripType, query.tripType as BookingTripType));
    if (query.assignedUserId) conditions.push(eq(bookings.assignedUserId, query.assignedUserId));
    if (query.crmDealId) conditions.push(eq(bookings.crmDealId, query.crmDealId));
    // Bookings whose travel overlaps the range.
    if (query.travelFrom) conditions.push(sql`${bookings.travelEnd} >= ${query.travelFrom}`);
    if (query.travelTo) conditions.push(sql`${bookings.travelStart} <= ${query.travelTo}`);
    const access = bookingAccess(user);
    if (access) conditions.push(access);
    const where = conditions.length ? and(...conditions) : undefined;

    const order =
      query.sort === 'travel_start'
        ? [asc(bookings.travelStart), desc(bookings.id)]
        : query.sort === 'booking_number'
          ? [desc(bookings.bookingNumber)]
          : [desc(bookings.createdAt), desc(bookings.id)];

    const [rows, [{ total }]] = await Promise.all([
      this.db
        .select({
          id: bookings.id,
          bookingNumber: bookings.bookingNumber,
          tripType: bookings.tripType,
          tripTitle: bookings.tripTitle,
          resortId: bookings.resortId,
          packageId: bookings.packageId,
          status: bookings.status,
          paymentStatus: bookings.paymentStatus,
          travelStart: bookings.travelStart,
          travelEnd: bookings.travelEnd,
          nights: bookings.nights,
          members: bookings.members,
          totalAmount: bookings.totalAmount,
          paid: paidSum,
          hasCalendarEvent: hasLiveEvent,
          createdBy: bookings.createdBy,
          createdAt: bookings.createdAt,
          clientId: clients.id,
          clientName: clients.name,
          clientPhone: clients.phoneNumber,
          clientEmail: clients.email,
          assignedUserId: bookings.assignedUserId,
          assignedUsername: assignee.username,
          crmDealId: bookings.crmDealId,
        })
        .from(bookings)
        .innerJoin(clients, eq(clients.id, bookings.clientId))
        .leftJoin(assignee, eq(assignee.id, bookings.assignedUserId))
        .where(where)
        .orderBy(...order)
        .limit(pageSize)
        .offset((page - 1) * pageSize),
      this.db
        .select({ total: sql<number>`count(*)::int` })
        .from(bookings)
        .innerJoin(clients, eq(clients.id, bookings.clientId))
        .where(where),
    ]);

    return {
      items: rows.map((row) => {
        const paid = normaliseMoney(row.paid);
        return {
          id: row.id,
          bookingNumber: row.bookingNumber,
          client: { id: row.clientId, name: row.clientName, phone: row.clientPhone, email: row.clientEmail },
          tripType: row.tripType,
          tripTitle: row.tripTitle,
          inCatalogue: row.tripType === 'resort' ? row.resortId !== null : row.packageId !== null,
          travelStart: row.travelStart,
          travelEnd: row.travelEnd,
          nights: row.nights,
          members: row.members,
          status: row.status,
          paymentStatus: row.paymentStatus,
          totalAmount: row.totalAmount,
          paid,
          balance: fromPaise(Math.max(0, toPaise(row.totalAmount) - toPaise(paid))),
          assignedUser: row.assignedUserId ? { id: row.assignedUserId, username: row.assignedUsername } : null,
          hasCalendarEvent: row.hasCalendarEvent,
          canEdit: bookingPermissions(user, row, 0).canEdit,
          createdAt: row.createdAt,
        };
      }),
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  async createdByMeOnDate(user: BookingActor, date: string) {
    parsePlainDate(date, 'Booking date');
    const rows = await this.db
      .select({
        id: bookings.id,
        bookingNumber: bookings.bookingNumber,
        tripTitle: bookings.tripTitle,
        tripType: bookings.tripType,
        clientName: clients.name,
        travelStart: bookings.travelStart,
        travelEnd: bookings.travelEnd,
        members: bookings.members,
        totalAmount: bookings.totalAmount,
        paid: paidSum,
        status: bookings.status,
        paymentStatus: bookings.paymentStatus,
      })
      .from(bookings)
      .innerJoin(clients, eq(clients.id, bookings.clientId))
      .where(
        and(
          eq(bookings.createdBy, user.id),
          sql`(${bookings.createdAt} AT TIME ZONE ${BOOKINGS_TIMEZONE})::date = ${date}::date`,
        ),
      )
      .orderBy(asc(bookings.createdAt), asc(bookings.id));

    return rows.map((row) => {
      const paid = normaliseMoney(row.paid);
      return {
        ...row,
        paid,
        balance: fromPaise(Math.max(0, toPaise(row.totalAmount) - toPaise(paid))),
      };
    });
  }

  async findOne(user: BookingActor, id: number) {
    const assignee = alias(users, 'assignee');
    const creator = alias(users, 'creator');
    const canceller = alias(users, 'canceller');
    const [row] = await this.db
      .select({
        booking: bookings,
        clientName: clients.name,
        clientEmail: clients.email,
        clientPhone: clients.phoneNumber,
        assignedUsername: assignee.username,
        createdByUsername: creator.username,
        cancelledByUsername: canceller.username,
        crmPipelineId: crmDeals.pipelineId,
        crmPipelineName: crmPipelines.name,
        resortImage1Id: resorts.image1Id,
        packageImage1Id: tourPackages.image1Id,
      })
      .from(bookings)
      .innerJoin(clients, eq(clients.id, bookings.clientId))
      .leftJoin(resorts, eq(resorts.id, bookings.resortId))
      .leftJoin(tourPackages, eq(tourPackages.id, bookings.packageId))
      .leftJoin(crmDeals, eq(crmDeals.id, bookings.crmDealId))
      .leftJoin(crmPipelines, eq(crmPipelines.id, crmDeals.pipelineId))
      .leftJoin(assignee, eq(assignee.id, bookings.assignedUserId))
      .leftJoin(creator, eq(creator.id, bookings.createdBy))
      .leftJoin(canceller, eq(canceller.id, bookings.cancelledBy))
      .where(eq(bookings.id, id))
      .limit(1);
    // Outside the caller's access looks exactly like a missing booking.
    if (!row || !canAccess(user, row.booking)) throw new NotFoundException(`Booking ${id} not found.`);
    const b = row.booking;

    const recorder = alias(users, 'recorder');
    const [payments, [event]] = await Promise.all([
      this.db
        .select({
          id: bookingPayments.id,
          amount: bookingPayments.amount,
          paidAt: bookingPayments.paidAt,
          invoiceId: bookingPayments.invoiceId,
          receiptName: bookingPayments.receiptName,
          receiptContentType: bookingPayments.receiptContentType,
          receiptSize: bookingPayments.receiptSize,
          hasReceipt: isNotNull(bookingPayments.receiptKey),
          note: bookingPayments.note,
          recordedBy: bookingPayments.recordedBy,
          recordedByName: sql<string | null>`COALESCE(${recorder.username}, ${bookingPayments.recordedByName})`,
          createdAt: bookingPayments.createdAt,
        })
        .from(bookingPayments)
        .leftJoin(recorder, eq(recorder.id, bookingPayments.recordedBy))
        .where(eq(bookingPayments.bookingId, id))
        .orderBy(desc(bookingPayments.paidAt), desc(bookingPayments.id)),
      this.db
        .select({
          id: calendarEvents.id,
          status: calendarEvents.status,
          startsAt: calendarEvents.startsAt,
          endsAt: calendarEvents.endsAt,
        })
        .from(calendarEvents)
        .where(and(eq(calendarEvents.bookingId, id), sql`${calendarEvents.deletedAt} IS NULL`))
        .limit(1),
    ]);

    const imageId = b.tripType === 'resort' ? row.resortImage1Id : row.packageImage1Id;
    const [image] = imageId
      ? await this.db.select({ key: images.key }).from(images).where(eq(images.id, imageId)).limit(1)
      : [];
    const tripImage = image?.key ? await this.storage.signGetUrl(image.key) : null;
    const paidPaise = payments.reduce((sum, payment) => sum + toPaise(payment.amount), 0);
    return {
      id: b.id,
      bookingNumber: b.bookingNumber,
      client: { id: b.clientId, name: row.clientName, email: row.clientEmail, phone: row.clientPhone },
      tripType: b.tripType,
      tripTitle: b.tripTitle,
      tripImage,
      resortId: b.resortId,
      packageId: b.packageId,
      inCatalogue: b.tripType === 'resort' ? b.resortId !== null : b.packageId !== null,
      travelStart: b.travelStart,
      travelEnd: b.travelEnd,
      nights: b.nights,
      members: b.members,
      unitPrice: b.unitPrice,
      totalAmount: b.totalAmount,
      totalOverridden: b.totalOverridden,
      paid: fromPaise(paidPaise),
      balance: fromPaise(Math.max(0, toPaise(b.totalAmount) - paidPaise)),
      status: b.status,
      paymentStatus: b.paymentStatus,
      notes: b.notes,
      assignedUser: b.assignedUserId ? { id: b.assignedUserId, username: row.assignedUsername } : null,
      createdBy: b.createdBy ? { id: b.createdBy, username: row.createdByUsername } : null,
      confirmedAt: b.confirmedAt,
      cancelledAt: b.cancelledAt,
      cancelledBy: b.cancelledBy ? { id: b.cancelledBy, username: row.cancelledByUsername } : null,
      cancelReason: b.cancelReason,
      version: b.version,
      createdAt: b.createdAt,
      updatedAt: b.updatedAt,
      payments: payments.map(({ recordedBy, recordedByName, ...payment }) => ({
        ...payment,
        recordedBy: recordedBy || recordedByName ? { id: recordedBy, username: recordedByName } : null,
      })),
      calendarEvent: event ?? null,
      crmDeal:
        b.crmDealId !== null && row.crmPipelineId !== null
          ? { id: b.crmDealId, pipelineId: row.crmPipelineId, pipelineName: row.crmPipelineName }
          : null,
      permissions: bookingPermissions(user, b, payments.length),
    };
  }

  async history(user: BookingActor, id: number, query: BookingHistoryQuery) {
    await this.assertVisible(user, id);
    const page = query.page ?? 1;
    const conditions = [eq(bookingActivityLog.bookingId, id)];
    if (query.filter === 'payments') {
      conditions.push(inArray(bookingActivityLog.action, PAYMENT_HISTORY_ACTIONS));
    } else if (query.filter === 'updates') {
      conditions.push(notInArray(bookingActivityLog.action, PAYMENT_HISTORY_ACTIONS));
    }
    const where = and(...conditions);
    const actor = alias(users, 'actor');
    const [rows, [{ total }]] = await Promise.all([
      this.db
        .select({
          id: bookingActivityLog.id,
          action: bookingActivityLog.action,
          meta: bookingActivityLog.meta,
          createdAt: bookingActivityLog.createdAt,
          actorId: bookingActivityLog.actorId,
          actorName: sql<string | null>`COALESCE(${actor.username}, ${bookingActivityLog.actorName})`,
        })
        .from(bookingActivityLog)
        .leftJoin(actor, eq(actor.id, bookingActivityLog.actorId))
        .where(where)
        .orderBy(desc(bookingActivityLog.createdAt), desc(bookingActivityLog.id))
        .limit(HISTORY_PAGE_SIZE)
        .offset((page - 1) * HISTORY_PAGE_SIZE),
      this.db
        .select({ total: sql<number>`count(*)::int` })
        .from(bookingActivityLog)
        .where(where),
    ]);
    return {
      items: rows.map(({ actorId, actorName, ...row }) => ({
        ...row,
        actor: actorName ? { id: actorId, username: actorName } : null,
      })),
      total,
      page,
      pageSize: HISTORY_PAGE_SIZE,
      totalPages: Math.ceil(total / HISTORY_PAGE_SIZE),
      hasMore: page * HISTORY_PAGE_SIZE < total,
    };
  }

  async addRemark(user: BookingActor, id: number, remark: string) {
    await this.db.transaction(async (tx) => {
      const row = await this.lock(tx, id);
      if (!canAccess(user, row)) throw new NotFoundException(`Booking ${id} not found.`);
      if (row.status === 'cancelled') {
        throw new BadRequestException('Cancelled bookings cannot be changed.');
      }
      await logBookingActivities(tx, [{
        bookingId: id,
        actorId: user.id,
        action: 'remark_added',
        meta: { remark },
      }]);
    });
    return { ok: true };
  }

  // ---------------------------------------------------------------- lookups

  async lookupResorts(query: LookupQuery) {
    const term = query.q && query.q.length >= 1 ? likeTerm(query.q) : null;
    return this.db
      .select({ id: resorts.id, location: resorts.location, price: resorts.price, description: resorts.description })
      .from(resorts)
      .where(term ? or(ilike(resorts.location, term), ilike(resorts.description, term)) : undefined)
      .orderBy(desc(resorts.created_at), desc(resorts.id))
      .limit(query.limit ?? LOOKUP_LIMIT);
  }

  async lookupPackages(query: LookupQuery) {
    const term = query.q ? likeTerm(query.q) : null;
    return this.db
      .select({
        id: tourPackages.id,
        location: tourPackages.location,
        category: tourPackages.category,
        totalDays: tourPackages.totalDays,
        price: tourPackages.price,
        description: tourPackages.description,
      })
      .from(tourPackages)
      .where(
        term
          ? or(ilike(tourPackages.location, term), ilike(tourPackages.category, term), ilike(tourPackages.description, term))
          : undefined,
      )
      .orderBy(sql`${tourPackages.createdAt} DESC NULLS LAST`, desc(tourPackages.id))
      .limit(query.limit ?? LOOKUP_LIMIT);
  }

  async lookupClients(user: BookingActor, query: LookupQuery) {
    if (!(await this.access.hasMenuAccess(user.id, 'menu:clients'))) {
      throw new ForbiddenException('You need Clients menu access to search existing clients.');
    }
    const term = query.q ? likeTerm(query.q) : null;
    return this.db
      .select({ id: clients.id, name: clients.name, phone: clients.phoneNumber, email: clients.email })
      .from(clients)
      .where(
        and(
          term ? or(ilike(clients.name, term), ilike(clients.phoneNumber, term), ilike(clients.email, term)) : undefined,
          clientVisibilityCondition(user),
        ),
      )
      .orderBy(desc(clients.createdAt), desc(clients.id))
      .limit(query.limit ?? LOOKUP_LIMIT);
  }

  async lookupPipelines(user: BookingActor) {
    const pipelines = await this.crm.listPipelines(user as CrmUser);
    return pipelines.map((pipeline) => ({
      id: pipeline.id,
      name: pipeline.name,
      canManage: pipeline.canManage,
      canAddDeals: pipeline.canAddDeals,
      stages: pipeline.stages.map(({ id, name, position }) => ({ id, name, position })),
    }));
  }

  async lookupDeals(user: BookingActor, query: BookingDealsLookupQuery) {
    await this.crm.getVisiblePipeline(query.pipelineId, user as CrmUser);
    const term = query.q ? likeTerm(query.q) : null;
    const rows = await this.db
      .select({
        id: crmDeals.id,
        pipelineId: crmDeals.pipelineId,
        stageId: crmDeals.stageId,
        stageName: crmPipelineStages.name,
        assignedUserId: crmDeals.assignedUserId,
        clientId: clients.id,
        clientName: clients.name,
        clientPhone: clients.phoneNumber,
        clientEmail: clients.email,
      })
      .from(crmDeals)
      .innerJoin(clients, eq(clients.id, crmDeals.clientId))
      .innerJoin(crmPipelineStages, eq(crmPipelineStages.id, crmDeals.stageId))
      .where(
        and(
          eq(crmDeals.pipelineId, query.pipelineId),
          // Like the CRM board: only your own deals, unless superadmin/superuser.
          isSuper(user) ? undefined : eq(crmDeals.assignedUserId, user.id),
          term ? or(ilike(clients.name, term), ilike(clients.phoneNumber, term), ilike(clients.email, term)) : undefined,
        ),
      )
      .orderBy(desc(crmDeals.createdAt), desc(crmDeals.id))
      .limit(query.limit ?? LOOKUP_LIMIT);

    return rows.map(({ clientId, clientName, clientPhone, clientEmail, ...deal }) => ({
      ...deal,
      client: { id: clientId, name: clientName, phoneNumber: clientPhone, email: clientEmail },
    }));
  }

  /**
   * Phone and email are matched separately. Two different clients → `split`;
   * one client the caller can't see (or whose deal here isn't theirs) →
   * `unavailable`, without details.
   */
  private async matchContact(db: DbOrTx, user: BookingActor, contact: { email: string | null; phoneNumber: string | null }) {
    const { byPhone, byEmail } = await this.clientsService.findContactMatches(db, contact);
    const visibleName = async (row: { id: number; name: string } | null) =>
      row && (await this.clientsService.canUserViewClient(db, row.id, user)) ? row.name : null;
    if (byPhone && byEmail && byPhone.id !== byEmail.id) {
      return {
        status: 'split' as const,
        phoneClient: { name: await visibleName(byPhone) },
        emailClient: { name: await visibleName(byEmail) },
      };
    }
    const match = byPhone ?? byEmail;
    if (!match) return { status: 'available' as const };
    if (!(await this.clientsService.canUserViewClient(db, match.id, user))) return { status: 'unavailable' as const };
    const matchedOn = byPhone && byEmail ? ('both' as const) : byPhone ? ('phone' as const) : ('email' as const);
    return { status: 'matched' as const, client: match, matchedOn };
  }

  async lookupClientContact(user: BookingActor, query: BookingClientContactQuery) {
    if (!(await this.access.hasMenuAccess(user.id, 'menu:clients'))) {
      throw new ForbiddenException('You need Clients menu access to create or match clients.');
    }
    const { canManage, pipeline } = await this.crm.getVisiblePipeline(query.pipelineId, user as CrmUser);
    if (!canAddDeals(canManage, pipeline)) {
      throw new ForbiddenException('You do not have permission to create a deal in this pipeline.');
    }
    const result = await this.matchContact(this.db, user, {
      phoneNumber: query.phoneNumber?.trim() || null,
      email: query.email?.trim() || null,
    });
    if (result.status !== 'matched') return result;

    const [dealRow] = await this.db
      .select({
        id: crmDeals.id,
        pipelineId: crmDeals.pipelineId,
        stageId: crmDeals.stageId,
        stageName: crmPipelineStages.name,
        assignedUserId: crmDeals.assignedUserId,
        clientId: clients.id,
        clientName: clients.name,
        clientPhone: clients.phoneNumber,
        clientEmail: clients.email,
      })
      .from(crmDeals)
      .innerJoin(clients, eq(clients.id, crmDeals.clientId))
      .innerJoin(crmPipelineStages, eq(crmPipelineStages.id, crmDeals.stageId))
      .where(and(eq(crmDeals.clientId, result.client.id), eq(crmDeals.pipelineId, query.pipelineId)))
      .limit(1);
    if (dealRow && !isSuper(user) && dealRow.assignedUserId !== user.id) {
      return { status: 'unavailable' as const };
    }
    return {
      status: 'matched' as const,
      matchedOn: result.matchedOn,
      client: { id: result.client.id, name: result.client.name },
      deal: dealRow
        ? {
            id: dealRow.id,
            pipelineId: dealRow.pipelineId,
            stageId: dealRow.stageId,
            stageName: dealRow.stageName,
            assignedUserId: dealRow.assignedUserId,
            client: {
              id: dealRow.clientId,
              name: dealRow.clientName,
              phoneNumber: dealRow.clientPhone,
              email: dealRow.clientEmail,
            },
          }
        : null,
    };
  }

  /** Active users who can open Bookings (same rule as AccessService.hasMenuAccess). */
  /** Every bookable user by default; `q` searches username / email, `limit` caps the list. */
  async lookupStaff(query: LookupQuery = {}) {
    const term = query.q ? likeTerm(query.q) : null;
    const rows = this.db
      .select({ id: users.id, username: users.username, email: users.email, role: users.role })
      .from(users)
      .where(
        and(
          eq(users.status, 'active'),
          term ? or(ilike(users.username, term), ilike(users.email, term)) : undefined,
          sql`(${users.role} IN ('superadmin', 'superuser') OR EXISTS (
            SELECT 1 FROM access a JOIN access_items i ON i.code = a.code
            WHERE a.user_id = ${users.id} AND a.code = 'menu:bookings' AND a.allowed = true
              AND i.type = 'menu' AND i.is_active = true))`,
        ),
      )
      .orderBy(asc(users.username));
    return query.limit ? rows.limit(query.limit) : rows;
  }

  // ----------------------------------------------------------------- writes

  async create(user: BookingActor, dto: CreateBookingDto) {
    this.assertDates(dto.travelStart, dto.travelEnd);
    const nights = nightsBetween(dto.travelStart, dto.travelEnd);
    let newClientPipeline: { canManage: boolean; name: string } | null = null;
    if (!dto.crmDealId) {
      if (!dto.pipelineId || dto.client?.mode !== 'new') {
        throw new BadRequestException('Choose a pipeline and create a new client or select an existing CRM deal.');
      }
      if (!(await this.access.hasMenuAccess(user.id, 'menu:clients'))) {
        throw new ForbiddenException('You need Clients menu access to create a client.');
      }
      if (!dto.client.name?.trim()) throw new BadRequestException('Enter the new client’s name.');
      if ((dto.client.phoneNumber?.replace(/\D/g, '') ?? '').length < 7) {
        throw new BadRequestException('Enter a valid phone number for the new client.');
      }
      const pipelineAccess = await this.crm.getVisiblePipeline(dto.pipelineId, user as CrmUser);
      newClientPipeline = { canManage: pipelineAccess.canManage, name: pipelineAccess.pipeline.name };
    }

    const result = await this.db.transaction(async (tx) => {
      let deal: Awaited<ReturnType<BookingsService['resolveDeal']>> | null = null;
      let client: { id: number; name: string; created: boolean };
      if (dto.crmDealId) {
        deal = await this.resolveDeal(tx, dto.crmDealId, user);
        if (dto.pipelineId !== deal.pipelineId) {
          throw new BadRequestException('The selected pipeline does not match the CRM deal.');
        }
        if (dto.client && (dto.client.mode !== 'existing' || dto.client.clientId !== deal.clientId)) {
          throw new BadRequestException('A booking made from a CRM deal must be for the deal’s client.');
        }
        const [dealClient] = await tx
          .select({ id: clients.id, name: clients.name })
          .from(clients)
          .where(eq(clients.id, deal.clientId))
          .limit(1);
        if (!dealClient) throw new NotFoundException('The CRM deal’s client no longer exists.');
        client = { ...dealClient, created: false };
      } else {
        const clientDto = dto.client!;
        const selectedPipelineId = dto.pipelineId;
        if (!selectedPipelineId) throw new BadRequestException('Choose a pipeline.');
        const clientInput = this.clientsService.normalizeClientInput({
          name: clientDto.name ?? '',
          email: clientDto.email,
          phoneNumber: clientDto.phoneNumber,
          customFields: clientDto.customFields,
        });
        const crmClientInput = {
          name: clientInput.name,
          email: clientInput.email ?? undefined,
          phoneNumber: clientInput.phoneNumber ?? undefined,
          customFields: clientInput.customFields,
        };
        const createClientDeal = async (): Promise<{
          deal: NonNullable<Awaited<ReturnType<BookingsService['resolveDeal']>>>;
          client: { id: number; name: string; created: boolean };
        }> => {
          const createdDeal = await this.crmDeals.createDealWithClientInTransaction(
            tx,
            selectedPipelineId,
            { client: crmClientInput },
            user as CrmUser,
            Boolean(newClientPipeline?.canManage),
          );
          return {
            deal: {
              id: createdDeal.id,
              clientId: createdDeal.client.id,
              pipelineId: createdDeal.pipelineId,
              assignedUserId: createdDeal.assignedUserId,
              pipelineName: newClientPipeline?.name ?? '',
            },
            client: {
              id: createdDeal.client.id,
              name: createdDeal.client.name,
              created: !createdDeal.existingClient,
            },
          };
        };
        // Re-check what the form showed: the contact must still resolve to the same client.
        const match = await this.matchContact(tx, user, {
          phoneNumber: clientInput.phoneNumber,
          email: clientInput.email,
        });
        if (match.status === 'split') {
          throw new ConflictException({
            statusCode: 409,
            code: 'CONTACT_SPLIT',
            message: 'This phone number and email belong to two different clients. Correct one of them.',
          });
        }
        if (match.status === 'unavailable') {
          throw new ConflictException('This phone number or email is linked to a client you cannot access.');
        }
        const matchedClient = match.status === 'matched' ? match.client : null;
        if ((matchedClient?.id ?? null) !== (clientDto.matchedClientId ?? null)) {
          throw new ConflictException({
            statusCode: 409,
            code: 'CLIENT_MATCH_CHANGED',
            message: matchedClient
              ? `This contact belongs to ${matchedClient.name}. Check the client and try again.`
              : 'The matched client no longer applies. Check the client and try again.',
          });
        }

        if (matchedClient) {
          const [existingDeal] = await tx
            .select({ id: crmDeals.id, assignedUserId: crmDeals.assignedUserId })
            .from(crmDeals)
            .where(and(eq(crmDeals.clientId, matchedClient.id), eq(crmDeals.pipelineId, selectedPipelineId)))
            .limit(1);
          if (existingDeal && !isSuper(user) && existingDeal.assignedUserId !== user.id) {
            throw new ConflictException('This client already has a deal in the selected pipeline that is not available to you.');
          }
          if (existingDeal) {
            deal = await this.resolveDeal(tx, existingDeal.id, user);
            client = { id: matchedClient.id, name: matchedClient.name, created: false };
          } else {
            const created = await createClientDeal();
            deal = created.deal;
            client = created.client;
          }
        } else {
          const created = await createClientDeal();
          deal = created.deal;
          client = created.client;
        }
      }
      const trip = await this.resolveTrip(tx, dto.tripType, dto.resortId, dto.packageId);
      const { totalAmount, totalOverridden } = this.totalFor(trip, nights, dto.totalAmount);
      // The booking belongs to the deal's owner and follows it (booking-deal-owner.ts).
      let assignee: { id: string; username: string } | null = null;
      if (deal?.assignedUserId) {
        const [owner] = await tx
          .select({ id: users.id, username: users.username })
          .from(users)
          .where(eq(users.id, deal.assignedUserId))
          .limit(1);
        assignee = owner ?? null;
      }

      const now = new Date();
      const [created] = await tx
        .insert(bookings)
        .values({
          bookingNumber: await this.nextBookingNumber(tx),
          tripType: trip.tripType,
          tripTitle: trip.tripTitle,
          resortId: trip.resortId,
          packageId: trip.packageId,
          clientId: client.id,
          crmDealId: deal?.id ?? null,
          assignedUserId: assignee?.id ?? null,
          status: dto.confirm ? 'confirmed' : 'pending',
          confirmedAt: dto.confirm ? now : null,
          travelStart: dto.travelStart,
          travelEnd: dto.travelEnd,
          nights,
          members: dto.members,
          unitPrice: trip.unitPrice,
          totalAmount,
          totalOverridden,
          notes: dto.notes ?? null,
          createdBy: user.id,
        })
        .returning();

      const entries: BookingActivityEntry[] = [
        {
          bookingId: created.id,
          actorId: user.id,
          action: 'created',
          meta: {
            bookingNumber: created.bookingNumber,
            client: { id: client.id, name: client.name, newClient: client.created },
            trip: { type: trip.tripType, id: trip.resortId ?? trip.packageId, title: trip.tripTitle },
            travelStart: created.travelStart,
            travelEnd: created.travelEnd,
            nights,
            members: created.members,
            unitPrice: created.unitPrice,
            totalAmount: created.totalAmount,
            totalOverridden,
            status: created.status,
            notes: created.notes,
            crmDeal: deal ? { id: deal.id, pipelineId: deal.pipelineId, pipelineName: deal.pipelineName } : null,
          },
        },
      ];
      if (assignee) {
        entries.push({
          bookingId: created.id,
          actorId: user.id,
          action: 'assigned',
          meta: {
            fromUserId: null,
            fromUsername: null,
            toUserId: assignee.id,
            toUsername: assignee.username,
            reason: 'deal_owner',
            dealId: deal?.id ?? null,
          },
        });
      }
      await logBookingActivities(tx, entries);
      await logClientActivity(tx, {
        clientId: client.id,
        dealId: deal?.id ?? null,
        actorId: user.id,
        action: 'booking_created',
        meta: {
          bookingId: created.id,
          bookingNumber: created.bookingNumber,
          tripTitle: created.tripTitle,
          pipelineId: deal?.pipelineId ?? dto.pipelineId,
          pipelineName: deal?.pipelineName ?? null,
        },
      });
      return { created, assignee };
    });
    const { created, assignee } = result;
    // A new deal can go to someone else under the pipeline's rule; the booking goes with it.
    if (!canAccess(user, created)) {
      return {
        id: created.id,
        bookingNumber: created.bookingNumber,
        assignedUser: assignee,
        accessible: false as const,
      };
    }
    return { ...(await this.findOne(user, created.id)), accessible: true as const };
  }

  async update(user: BookingActor, id: number, dto: UpdateBookingDto) {
    await this.db.transaction(async (tx) => {
      const row = await this.lockForWork(tx, id, user, dto.version);
      const entries: BookingActivityEntry[] = [];
      const next: Partial<NewBookingRow> = {};
      const changes: Record<string, [unknown, unknown]> = {};

      // Client
      if (dto.client && row.crmDealId !== null) {
        const sameClient = dto.client.mode === 'existing' && dto.client.clientId === row.clientId;
        if (!sameClient) {
          throw new BadRequestException('This booking was made from a CRM deal, so its client can’t be changed.');
        }
      }
      if (dto.client) {
        const client = await this.resolveClient(tx, dto.client, user);
        if (client.id !== row.clientId) {
          const [previous] = await tx.select({ name: clients.name }).from(clients).where(eq(clients.id, row.clientId));
          next.clientId = client.id;
          entries.push({
            bookingId: id,
            actorId: user.id,
            action: 'client_changed',
            meta: {
              from: { id: row.clientId, name: previous?.name ?? null },
              to: { id: client.id, name: client.name, newClient: client.created },
            },
          });
        }
      }

      // Trip
      const tripType = dto.tripType ?? row.tripType;
      const tripChanged =
        tripType !== row.tripType ||
        (dto.resortId !== undefined && dto.resortId !== row.resortId) ||
        (dto.packageId !== undefined && dto.packageId !== row.packageId);
      let trip: ResolvedTrip | null = null;
      if (tripChanged) {
        trip = await this.resolveTrip(tx, tripType, dto.resortId, dto.packageId);
        next.tripType = trip.tripType;
        next.tripTitle = trip.tripTitle;
        next.resortId = trip.resortId;
        next.packageId = trip.packageId;
        next.unitPrice = trip.unitPrice;
        entries.push({
          bookingId: id,
          actorId: user.id,
          action: 'trip_changed',
          meta: {
            from: { type: row.tripType, id: row.resortId ?? row.packageId, title: row.tripTitle },
            to: { type: trip.tripType, id: trip.resortId ?? trip.packageId, title: trip.tripTitle },
          },
        });
        if (row.unitPrice !== trip.unitPrice) changes.unitPrice = [row.unitPrice, trip.unitPrice];
      }

      // Dates and nights
      const travelStart = dto.travelStart ?? row.travelStart;
      const travelEnd = dto.travelEnd ?? row.travelEnd;
      this.assertDates(travelStart, travelEnd);
      const nights = nightsBetween(travelStart, travelEnd);
      if (travelStart !== row.travelStart) changes.travelStart = [row.travelStart, travelStart];
      if (travelEnd !== row.travelEnd) changes.travelEnd = [row.travelEnd, travelEnd];
      if (nights !== row.nights) changes.nights = [row.nights, nights];
      Object.assign(next, { travelStart, travelEnd, nights });

      // Members and notes
      if (dto.members !== undefined && dto.members !== row.members) {
        changes.members = [row.members, dto.members];
        next.members = dto.members;
      }
      if (dto.notes !== undefined && (dto.notes ?? null) !== (row.notes ?? null)) {
        changes.notes = [row.notes, dto.notes ?? null];
        next.notes = dto.notes ?? null;
      }

      // Total (§5 rule 2): a typed total wins over price × nights until it is reset.
      const unitPrice = trip ? trip.unitPrice : row.unitPrice;
      let totalOverridden = row.totalOverridden;
      let totalAmount = row.totalAmount;
      if (dto.totalAmount !== undefined && dto.totalAmount !== null) {
        totalOverridden = true;
        totalAmount = normaliseMoney(dto.totalAmount);
      } else {
        if (dto.totalAmount === null || tripChanged) totalOverridden = false;
        if (!totalOverridden) {
          if (tripType === 'resort' && unitPrice !== null) {
            totalAmount = fromPaise(toPaise(unitPrice) * nights);
          } else if (tripType === 'package' && (tripChanged || dto.totalAmount === null)) {
            // A package total is a snapshot: only a new package or a reset re-reads the catalogue.
            const packagePrice = trip?.packagePrice ?? (await this.currentPackagePrice(tx, row.packageId));
            if (packagePrice !== null) totalAmount = packagePrice;
          }
        }
      }
      if (totalAmount !== row.totalAmount) changes.totalAmount = [row.totalAmount, totalAmount];
      if (totalOverridden !== row.totalOverridden) changes.totalMode = [row.totalOverridden ? 'manual' : 'calculated', totalOverridden ? 'manual' : 'calculated'];
      next.totalAmount = totalAmount;
      next.totalOverridden = totalOverridden;

      if (Object.keys(changes).length) {
        entries.unshift({ bookingId: id, actorId: user.id, action: 'updated', meta: { changes } });
      }
      if (!entries.length) return; // nothing changed: no write, no version bump

      const paidPaise = await this.paidPaise(tx, id);
      if (toPaise(totalAmount) < paidPaise) {
        throw new ConflictException(
          `This booking already has ${formatInr(fromPaise(paidPaise))} recorded in payments. Remove a payment first.`,
        );
      }
      const paymentStatus = paymentStatusFor(paidPaise, toPaise(totalAmount));
      if (paymentStatus !== row.paymentStatus) {
        next.paymentStatus = paymentStatus;
        entries.push(this.paymentStatusEntry(id, user.id, row.paymentStatus, paymentStatus, 'total_changed'));
      }

      await this.write(tx, row, next);
      await this.finish(tx, id, user.id, entries, 'booking_updated');
    });
    return this.findOne(user, id);
  }

  async setStatus(user: BookingActor, id: number, dto: BookingStatusDto) {
    await this.db.transaction(async (tx) => {
      const row = await this.lockForWork(tx, id, user, dto.version);
      const now = new Date();
      if (dto.action === 'confirm') {
        if (row.status !== 'pending') throw new BadRequestException('Only pending bookings can be confirmed.');
        await this.write(tx, row, { status: 'confirmed', confirmedAt: now });
        await this.finish(
          tx,
          id,
          user.id,
          [{ bookingId: id, actorId: user.id, action: 'status_changed', meta: { from: row.status, to: 'confirmed' } }],
          'booking_confirmed',
        );
        return;
      }
      const reason = dto.reason?.trim();
      if (!reason) throw new BadRequestException('Give a reason for cancelling.');
      await this.write(tx, row, { status: 'cancelled', cancelledAt: now, cancelledBy: user.id, cancelReason: reason });
      await this.finish(
        tx,
        id,
        user.id,
        [{ bookingId: id, actorId: user.id, action: 'status_changed', meta: { from: row.status, to: 'cancelled', reason } }],
        'booking_cancelled',
      );
    });
    return this.findOne(user, id);
  }

  async assign(user: BookingActor, id: number, dto: AssignBookingDto) {
    if (!isSuper(user)) throw new ForbiddenException('Only a superadmin can assign bookings.');
    await this.db.transaction(async (tx) => {
      const row = await this.lockOpen(tx, id, dto.version);
      if (row.crmDealId !== null) {
        throw new BadRequestException('This booking follows its CRM deal’s owner. Reassign the deal in CRM instead.');
      }
      const targetId = dto.assignedUserId ?? null;
      if (targetId === row.assignedUserId) return;
      const target = targetId ? await this.assertAssignable(tx, targetId) : null;
      const [previous] = row.assignedUserId
        ? await tx.select({ username: users.username }).from(users).where(eq(users.id, row.assignedUserId))
        : [];
      await this.write(tx, row, { assignedUserId: targetId });
      await this.finish(
        tx,
        id,
        user.id,
        [
          {
            bookingId: id,
            actorId: user.id,
            action: 'assigned',
            meta: {
              fromUserId: row.assignedUserId,
              fromUsername: previous?.username ?? null,
              toUserId: target?.id ?? null,
              toUsername: target?.username ?? null,
            },
          },
        ],
        'booking_assigned',
      );
    });
    return this.findOne(user, id);
  }

  async remove(user: BookingActor, id: number, version: number) {
    return this.db.transaction(async (tx) => {
      const row = await this.lock(tx, id);
      if (!canAccess(user, row)) throw new NotFoundException(`Booking ${id} not found.`);
      if (row.version !== version) this.versionConflict();
      const [{ count }] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(bookingPayments)
        .where(eq(bookingPayments.bookingId, id));
      if (row.status !== 'pending' || count > 0) {
        throw new ConflictException('Only pending bookings with no payments can be deleted. Cancel this booking instead.');
      }
      if (!bookingPermissions(user, row, count).canDelete) {
        throw new ForbiddenException('You cannot delete this booking.');
      }
      await tx.delete(bookings).where(eq(bookings.id, id));
      return { id, deleted: true };
    });
  }

  // ------------------------------------------------ shared with payments

  /** Locks the booking row for the rest of the transaction. */
  async lock(tx: Tx, id: number): Promise<BookingRow> {
    const [row] = await tx.select().from(bookings).where(eq(bookings.id, id)).for('update');
    if (!row) throw new NotFoundException(`Booking ${id} not found.`);
    return row;
  }

  async paidPaise(tx: DbOrTx, id: number): Promise<number> {
    const [row] = await tx
      .select({ paid: sql<string>`COALESCE(SUM(${bookingPayments.amount}), 0)::text` })
      .from(bookingPayments)
      .where(eq(bookingPayments.bookingId, id));
    return toPaise(normaliseMoney(row?.paid ?? '0'));
  }

  paymentStatusEntry(
    bookingId: number,
    actorId: string,
    from: string,
    to: string,
    cause: 'payment_added' | 'payment_removed' | 'total_changed',
  ): BookingActivityEntry {
    return { bookingId, actorId, action: 'payment_status_changed', meta: { system: true, from, to, cause } };
  }

  /** Writes the booking, bumping its version. */
  async write(tx: Tx, row: BookingRow, next: Partial<NewBookingRow>) {
    await tx
      .update(bookings)
      .set({ ...next, version: row.version + 1, updatedAt: new Date() })
      .where(eq(bookings.id, row.id));
  }

  /** Syncs the calendar event and writes every History entry of the change. */
  async finish(tx: Tx, id: number, actorId: string, entries: BookingActivityEntry[], reason: CalendarSyncReason) {
    const calendarEntries = await this.calendar.sync(tx, id, actorId, reason);
    await logBookingActivities(tx, [...entries, ...calendarEntries]);
  }

  // ---------------------------------------------------------------- helpers

  private async assertVisible(user: BookingActor, id: number) {
    const [row] = await this.db
      .select({ id: bookings.id })
      .from(bookings)
      .where(and(eq(bookings.id, id), bookingAccess(user)))
      .limit(1);
    if (!row) throw new NotFoundException(`Booking ${id} not found.`);
  }

  private versionConflict(): never {
    throw new ConflictException({
      statusCode: 409,
      code: 'VERSION_CONFLICT',
      message: 'Someone else changed this booking. Reload it and try again.',
    });
  }

  /** Lock + version + not cancelled. */
  private async lockOpen(tx: Tx, id: number, version: number) {
    const row = await this.lock(tx, id);
    if (row.version !== version) this.versionConflict();
    if (row.status === 'cancelled') throw new BadRequestException('Cancelled bookings cannot be changed.');
    return row;
  }

  /** Lock + access (404) + version + not cancelled. */
  private async lockForWork(tx: Tx, id: number, user: BookingActor, version: number) {
    const row = await this.lock(tx, id);
    if (!canAccess(user, row)) throw new NotFoundException(`Booking ${id} not found.`);
    if (row.version !== version) this.versionConflict();
    if (row.status === 'cancelled') throw new BadRequestException('Cancelled bookings cannot be changed.');
    return row;
  }

  private assertDates(start: string, end: string) {
    const startDate = parsePlainDate(start, 'Travel start');
    const endDate = parsePlainDate(end, 'Travel end');
    if (endDate < startDate) throw new BadRequestException('Travel end must be on or after travel start.');
  }

  private async nextBookingNumber(tx: Tx): Promise<string> {
    const result = await tx.execute<{ n: string }>(sql`SELECT nextval('booking_number_seq')::text AS n`);
    const n = result.rows[0]?.n ?? '0';
    return `EW-${businessYear()}-${n.padStart(5, '0')}`;
  }

  /**
   * A CRM deal the user may work with (same rule as CRM: pipeline managers
   * reach every deal, everyone else only deals assigned to them), locked so
   * it cannot be deleted while the booking is saved. Hidden = not found.
   */
  private async resolveDeal(tx: Tx, dealId: number, user: BookingActor) {
    const [deal] = await tx
      .select({
        id: crmDeals.id,
        clientId: crmDeals.clientId,
        pipelineId: crmDeals.pipelineId,
        assignedUserId: crmDeals.assignedUserId,
        pipelineName: crmPipelines.name,
      })
      .from(crmDeals)
      .innerJoin(crmPipelines, eq(crmPipelines.id, crmDeals.pipelineId))
      .where(eq(crmDeals.id, dealId))
      .for('share', { of: crmDeals })
      .limit(1);
    const missing = new NotFoundException('That CRM deal no longer exists or isn’t available to you.');
    if (!deal) throw missing;
    await this.crm.getVisiblePipeline(deal.pipelineId, user as CrmUser).catch((error: unknown) => {
      if (error instanceof NotFoundException) throw missing;
      throw error;
    });
    // Only your own deals, unless superadmin/superuser (same as the CRM board).
    if (!isSuper(user) && deal.assignedUserId !== user.id) throw missing;
    return deal;
  }

  private async resolveClient(
    tx: Tx,
    dto: BookingClientDto,
    user: BookingActor,
  ): Promise<{ id: number; name: string; created: boolean }> {
    if (dto.mode === 'existing') {
      if (!dto.clientId) throw new BadRequestException('Choose a client.');
      const [client] = await tx
        .select({ id: clients.id, name: clients.name })
        .from(clients)
        .where(eq(clients.id, dto.clientId))
        .limit(1);
      if (!client || !(await this.clientsService.canUserViewClient(tx, client.id, user))) {
        throw new BadRequestException('That client is not available to you. Choose another one.');
      }
      return { ...client, created: false };
    }

    if (!(await this.access.hasMenuAccess(user.id, 'menu:clients'))) {
      throw new ForbiddenException('You need Clients menu access to create a client.');
    }
    if (!dto.name?.trim()) throw new BadRequestException('Enter the new client’s name.');
    const input = this.clientsService.normalizeClientInput({
      name: dto.name ?? '',
      email: dto.email,
      phoneNumber: dto.phoneNumber,
      customFields: dto.customFields,
    });
    const result = await this.clientsService.findOrCreate(tx, input, user.id);
    if (!result.created) {
      if (!(await this.clientsService.canUserViewClient(tx, result.id, user))) {
        throw new ConflictException('This contact is linked to a client you cannot access.');
      }
      throw new ConflictException({
        statusCode: 409,
        code: 'CLIENT_EXISTS',
        message: `A client with this ${result.matchedOn === 'email' ? 'email' : 'phone number'} already exists: ${result.name}. Pick the existing client instead.`,
        client: { id: result.id, name: result.name },
      });
    }
    await logClientActivity(tx, {
      clientId: result.id,
      actorId: user.id,
      action: 'created',
      meta: { source: 'manual', via: 'booking' },
    });
    return { id: result.id, name: input.name, created: true };
  }

  private async resolveTrip(
    tx: Tx,
    tripType: BookingTripType,
    resortId?: number,
    packageId?: number,
  ): Promise<ResolvedTrip> {
    if (tripType === 'resort') {
      if (!resortId || packageId) throw new BadRequestException('Choose one resort for a resort booking.');
      const [resort] = await tx
        .select({ id: resorts.id, location: resorts.location, price: resorts.price })
        .from(resorts)
        .where(eq(resorts.id, resortId))
        .limit(1);
      if (!resort) throw new BadRequestException('That resort no longer exists. Choose another one.');
      return {
        tripType,
        resortId: resort.id,
        packageId: null,
        tripTitle: resort.location,
        unitPrice: normaliseMoney(resort.price),
        packagePrice: null,
      };
    }

    if (!packageId || resortId) throw new BadRequestException('Choose one package for a package booking.');
    const [pkg] = await tx
      .select({
        id: tourPackages.id,
        location: tourPackages.location,
        category: tourPackages.category,
        totalDays: tourPackages.totalDays,
        price: tourPackages.price,
      })
      .from(tourPackages)
      .where(eq(tourPackages.id, packageId))
      .limit(1);
    if (!pkg) throw new BadRequestException('That package no longer exists. Choose another one.');
    const title =
      [pkg.location, pkg.category, pkg.totalDays ? `${pkg.totalDays} days` : null].filter(Boolean).join(' · ') ||
      `Package #${pkg.id}`;
    return {
      tripType,
      resortId: null,
      packageId: pkg.id,
      tripTitle: title,
      unitPrice: null,
      packagePrice: normaliseMoney(pkg.price ?? 0),
    };
  }

  private async currentPackagePrice(tx: Tx, packageId: number | null): Promise<string | null> {
    if (!packageId) return null;
    const [pkg] = await tx
      .select({ price: tourPackages.price })
      .from(tourPackages)
      .where(eq(tourPackages.id, packageId))
      .limit(1);
    return pkg ? normaliseMoney(pkg.price ?? 0) : null;
  }

  /** §3.1 / B5: resort = price × nights unless typed; package = package price unless typed. */
  private totalFor(trip: ResolvedTrip, nights: number, typed?: string) {
    if (typed !== undefined) return { totalAmount: normaliseMoney(typed), totalOverridden: true };
    if (trip.tripType === 'resort') {
      return { totalAmount: fromPaise(toPaise(trip.unitPrice) * nights), totalOverridden: false };
    }
    return { totalAmount: trip.packagePrice ?? '0.00', totalOverridden: false };
  }

  private async assertAssignable(tx: Tx, userId: string) {
    const [target] = await tx
      .select({ id: users.id, username: users.username, status: users.status })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!target || target.status !== 'active' || !(await this.access.hasMenuAccess(target.id, 'menu:bookings'))) {
      throw new BadRequestException('Choose an active user who has access to Bookings.');
    }
    return { id: target.id, username: target.username };
  }
}
