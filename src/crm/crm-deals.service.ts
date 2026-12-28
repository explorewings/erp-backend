import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, ilike, inArray, lte, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { followDealOwners } from '../bookings/booking-deal-owner';
import { logClientActivities, logClientActivity } from '../clients/client-activity';
import { ClientsService } from '../clients/clients.service';
import { DRIZZLE, DrizzleDb } from '../database.module';
import {
  ClientRow,
  CrmDealRow,
  access,
  accessItems,
  clients,
  crmDeals,
  crmPipelineStages,
  crmPipelines,
  users,
} from '../schema';
import { canAddDeals, CrmUser, isSuperRole } from './crm-access';
import { CrmAssignmentService, CrmTx } from './crm-assignment.service';
import { CrmService } from './crm.service';
import { AddDealRemarkDto } from './dto/add-deal-remark.dto';
import { AssignCrmDealDto } from './dto/assign-deal.dto';
import { CreateCrmDealDto } from './dto/create-deal.dto';
import { DeleteCrmDealsDto } from './dto/delete-deals.dto';
import { TransferCrmDealDto } from './dto/transfer-deal.dto';
import { TransferCrmDealsDto } from './dto/transfer-deals.dto';
import { isUniqueViolation } from './db-errors';

const assignedUsers = alias(users, 'assigned_users');

/** Kanban page size per stage column. */
export const CRM_BOARD_PAGE_SIZE = 100;

/** Case-insensitive client name / email / phone match; `%` and `_` are literal. */
function dealSearchFilter(q?: string) {
  const term = q?.trim();
  if (!term) return undefined;
  const pattern = `%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
  return or(ilike(clients.name, pattern), ilike(clients.email, pattern), ilike(clients.phoneNumber, pattern));
}

/** Stage cursor = the last card's (created_at, id), as base64 JSON; full timestamp precision. */
const encodeStageCursor = (t: string, id: number) =>
  Buffer.from(JSON.stringify({ t, id }), 'utf8').toString('base64');

function decodeStageCursor(cursor: string): { t: string; id: number } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8')) as { t?: unknown; id?: unknown };
    if (
      typeof parsed.t === 'string' &&
      /^\d{4}-\d{2}-\d{2}[ T][0-9:.]+(Z|[+-]\d{2}(:?\d{2})?)?$/.test(parsed.t) &&
      typeof parsed.id === 'number' &&
      Number.isSafeInteger(parsed.id) &&
      parsed.id > 0
    ) {
      return { t: parsed.t, id: parsed.id };
    }
  } catch {
    // fall through to the 400 below
  }
  throw new BadRequestException('Invalid cursor.');
}

/**
 * Which deals of a pipeline someone may see and touch: superadmin/superuser
 * every deal, everyone else (admins included) only the ones assigned to them.
 * Admins' pipeline-wide powers live in the assignment tools, not here.
 * Put it in the WHERE of every deal query; a deal outside it must look exactly
 * like a missing one (404).
 */
const ownDealsOnly = (user: CrmUser) => (isSuperRole(user.role) ? undefined : eq(crmDeals.assignedUserId, user.id));

/** A pipeline row locked with `FOR UPDATE` by the assignment service. */
type LockedPipeline = Awaited<ReturnType<CrmAssignmentService['lockPipeline']>>;

/** Only the client fields a deal card needs. */
const dealClientColumns = {
  id: clients.id,
  name: clients.name,
  email: clients.email,
  phoneNumber: clients.phoneNumber,
  customFields: clients.customFields,
};

type DealClient = Pick<ClientRow, 'id' | 'name' | 'email' | 'phoneNumber' | 'customFields'>;

function toDealResponse(
  deal: CrmDealRow,
  client: DealClient,
  createdByUsername?: string | null,
  assignedUserUsername?: string | null,
) {
  return {
    id: deal.id,
    pipelineId: deal.pipelineId,
    stageId: deal.stageId,
    createdBy: deal.createdBy,
    createdByUsername: createdByUsername ?? null,
    assignedUserId: deal.assignedUserId,
    assignedUserUsername: assignedUserUsername ?? null,
    createdAt: deal.createdAt,
    updatedAt: deal.updatedAt,
    client: {
      id: client.id,
      name: client.name,
      email: client.email,
      phoneNumber: client.phoneNumber,
      customFields: client.customFields,
    },
  };
}

/**
 * Deals: a client's participation in one pipeline. Every method requires
 * access to the deal's pipeline (same rule as viewing the pipeline).
 */
@Injectable()
export class CrmDealsService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDb,
    private readonly pipelines: CrmService,
    private readonly clientsService: ClientsService,
    private readonly assignment: CrmAssignmentService,
  ) {}

  async listEligibleAssignees(pipelineId: number, user: CrmUser) {
    const pipeline = await this.pipelines.getManageablePipeline(pipelineId, user);
    return this.db.transaction((tx) =>
      this.assignment.eligibleAssignees(tx, pipeline.id, pipeline.createdBy),
    );
  }

  async listCrmEligibleUsers() {
    const activeUsers = await this.db
      .select({ id: users.id, username: users.username, role: users.role })
      .from(users)
      .where(eq(users.status, 'active'))
      .orderBy(asc(users.username));
    if (activeUsers.length === 0) return [];

    const menuItem = await this.db
      .select({ code: accessItems.code })
      .from(accessItems)
      .where(
        and(
          eq(accessItems.code, 'menu:crm'),
          eq(accessItems.type, 'menu'),
          eq(accessItems.isActive, true),
        ),
      )
      .limit(1);
    // Super roles have full access already; they are never offered for an access list.
    if (menuItem.length === 0) return [];

    const regularUserIds = activeUsers
      .filter(({ role }) => role !== 'superadmin' && role !== 'superuser')
      .map(({ id }) => id);
    const menuGrants = regularUserIds.length
      ? await this.db
          .select({ userId: access.userId })
          .from(access)
          .where(
            and(
              inArray(access.userId, regularUserIds),
              eq(access.code, 'menu:crm'),
              eq(access.type, 'menu'),
              eq(access.allowed, true),
            ),
          )
      : [];
    const grantedUserIds = new Set(menuGrants.map(({ userId }) => userId));
    return activeUsers.filter(
      ({ id, role }) => role !== 'superadmin' && role !== 'superuser' && grantedUserIds.has(id),
    );
  }

  /** A deal this user may work with, or 404: hidden and missing deals look the same. */
  private async getVisibleDeal(dealId: number, user: CrmUser) {
    const [deal] = await this.db.select().from(crmDeals).where(eq(crmDeals.id, dealId)).limit(1);
    if (!deal) throw new NotFoundException('Deal not found.');
    const { canManage } = await this.pipelines.getVisiblePipeline(deal.pipelineId, user).catch((error) => {
      if (error instanceof NotFoundException) throw new NotFoundException('Deal not found.');
      throw error;
    });
    if (!isSuperRole(user.role) && deal.assignedUserId !== user.id) throw new NotFoundException('Deal not found.');
    return { deal, canManage };
  }

  /** Checked on the locked row, because the rule can change while the form is open. */
  private assertCanAddDeals(canManage: boolean, pipeline: LockedPipeline) {
    if (!canAddDeals(canManage, pipeline)) {
      throw new ForbiddenException(
        'Adding deals is off: this pipeline doesn’t assign new deals to the person who adds them.',
      );
    }
  }

  private async getDealClient(tx: CrmTx, clientId: number) {
    const [client] = await tx.select(dealClientColumns).from(clients).where(eq(clients.id, clientId)).limit(1);
    if (!client) throw new NotFoundException('Client not found.');
    return client;
  }

  private async getUsernames(tx: CrmTx, ...userIds: (string | null)[]) {
    const ids = [...new Set(userIds.filter((id): id is string => Boolean(id)))];
    if (ids.length === 0) return new Map<string, string>();
    const rows = await tx
      .select({ id: users.id, username: users.username })
      .from(users)
      .where(inArray(users.id, ids));
    return new Map(rows.map(({ id, username }) => [id, username]));
  }

  /** Card columns: deal + client + usernames + the raw created_at text for cursors. */
  private boardSelect() {
    return this.db
      .select({
        deal: crmDeals,
        client: dealClientColumns,
        createdByUsername: users.username,
        assignedUserUsername: assignedUsers.username,
        createdAtText: sql<string>`${crmDeals.createdAt}::text`,
      })
      .from(crmDeals)
      .innerJoin(clients, eq(clients.id, crmDeals.clientId))
      .leftJoin(users, eq(users.id, crmDeals.createdBy))
      .leftJoin(assignedUsers, eq(assignedUsers.id, crmDeals.assignedUserId));
  }

  /**
   * Kanban board: the newest CRM_BOARD_PAGE_SIZE deals of every stage plus each
   * stage's true total (both filtered by `q`). Three queries regardless of size.
   */
  async listBoard(pipelineId: number, q: string | undefined, user: CrmUser) {
    await this.pipelines.getVisiblePipeline(pipelineId, user);
    const scope = and(eq(crmDeals.pipelineId, pipelineId), ownDealsOnly(user), dealSearchFilter(q));

    const ranked = this.db
      .select({
        id: crmDeals.id,
        rank: sql<number>`row_number() over (partition by ${crmDeals.stageId} order by ${crmDeals.createdAt} desc, ${crmDeals.id} desc)`.as(
          'rank',
        ),
      })
      .from(crmDeals)
      .innerJoin(clients, eq(clients.id, crmDeals.clientId))
      .where(scope)
      .as('ranked');

    const [totals, pageIds] = await Promise.all([
      this.db
        .select({ stageId: crmDeals.stageId, total: sql<number>`count(*)::int` })
        .from(crmDeals)
        .innerJoin(clients, eq(clients.id, crmDeals.clientId))
        .where(scope)
        .groupBy(crmDeals.stageId),
      this.db.select({ id: ranked.id }).from(ranked).where(lte(ranked.rank, CRM_BOARD_PAGE_SIZE)),
    ]);

    const rows = pageIds.length
      ? await this.boardSelect()
          .where(inArray(crmDeals.id, pageIds.map(({ id }) => id)))
          .orderBy(desc(crmDeals.createdAt), desc(crmDeals.id))
      : [];

    const byStage = new Map<number, typeof rows>();
    for (const row of rows) {
      const list = byStage.get(row.deal.stageId);
      if (list) list.push(row);
      else byStage.set(row.deal.stageId, [row]);
    }
    return {
      pageSize: CRM_BOARD_PAGE_SIZE,
      stages: totals.map(({ stageId, total }) => {
        const list = byStage.get(stageId) ?? [];
        const last = list[list.length - 1];
        return {
          stageId,
          total,
          deals: list.map((row) =>
            toDealResponse(row.deal, row.client, row.createdByUsername, row.assignedUserUsername),
          ),
          nextCursor: last && total > list.length ? encodeStageCursor(last.createdAtText, last.deal.id) : null,
        };
      }),
    };
  }

  /** The next CRM_BOARD_PAGE_SIZE deals of one stage, older than `cursor`. */
  async listStageDeals(
    pipelineId: number,
    stageId: number,
    query: { cursor?: string; q?: string },
    user: CrmUser,
  ) {
    await this.pipelines.getVisiblePipeline(pipelineId, user);
    const after = query.cursor ? decodeStageCursor(query.cursor) : null;
    const rows = await this.boardSelect()
      .where(
        and(
          eq(crmDeals.pipelineId, pipelineId),
          eq(crmDeals.stageId, stageId),
          ownDealsOnly(user),
          dealSearchFilter(query.q),
          after
            ? sql`(${crmDeals.createdAt}, ${crmDeals.id}) < (${after.t}::timestamptz, ${after.id}::int)`
            : undefined,
        ),
      )
      .orderBy(desc(crmDeals.createdAt), desc(crmDeals.id))
      .limit(CRM_BOARD_PAGE_SIZE + 1);

    const hasMore = rows.length > CRM_BOARD_PAGE_SIZE;
    const page = rows.slice(0, CRM_BOARD_PAGE_SIZE);
    const last = page[page.length - 1];
    return {
      stageId,
      deals: page.map((row) => toDealResponse(row.deal, row.client, row.createdByUsername, row.assignedUserUsername)),
      nextCursor: hasMore && last ? encodeStageCursor(last.createdAtText, last.deal.id) : null,
    };
  }

  /** Every deal id this user can see in the given stages of a pipeline (Deal transfer selects whole stages). */
  async listDealIdsByStages(pipelineId: number, stageIds: number[], user: CrmUser) {
    await this.pipelines.getVisiblePipeline(pipelineId, user);
    const rows = await this.db
      .select({ id: crmDeals.id })
      .from(crmDeals)
      .where(
        and(eq(crmDeals.pipelineId, pipelineId), inArray(crmDeals.stageId, stageIds), ownDealsOnly(user)),
      )
      .orderBy(asc(crmDeals.id));
    return { ids: rows.map(({ id }) => id) };
  }

  async listDeals(pipelineId: number, user: CrmUser) {
    await this.pipelines.getVisiblePipeline(pipelineId, user);

    const rows = await this.db
      .select({
        deal: crmDeals,
        client: dealClientColumns,
        createdByUsername: users.username,
        assignedUserUsername: assignedUsers.username,
      })
      .from(crmDeals)
      .innerJoin(clients, eq(clients.id, crmDeals.clientId))
      .leftJoin(users, eq(users.id, crmDeals.createdBy))
      .leftJoin(assignedUsers, eq(assignedUsers.id, crmDeals.assignedUserId))
      .where(and(eq(crmDeals.pipelineId, pipelineId), ownDealsOnly(user)))
      .orderBy(desc(crmDeals.createdAt), desc(crmDeals.id));

    return rows.map((row) =>
      toDealResponse(row.deal, row.client, row.createdByUsername, row.assignedUserUsername),
    );
  }

  /**
   * Adds a client and its deal to the pipeline's first stage, in one
   * transaction: either both are saved or neither is. One person is one client,
   * so a client who already has this email or phone is used as it is
   * (`existingClient: true`) instead of being added again.
   */
  async createDealWithClient(pipelineId: number, dto: CreateCrmDealDto, user: CrmUser) {
    const { canManage } = await this.pipelines.getVisiblePipeline(pipelineId, user);
    return this.db.transaction((tx) => this.createDealWithClientInTransaction(tx, pipelineId, dto, user, canManage));
  }

  /** Shared with BookingsService so a new client, deal, booking, and histories commit together. */
  async createDealWithClientInTransaction(
    tx: CrmTx,
    pipelineId: number,
    dto: CreateCrmDealDto,
    user: CrmUser,
    canManage: boolean,
  ) {
    const clientInput = this.clientsService.normalizeClientInput(dto.client);
    try {
      const lockedPipeline = await this.assignment.lockPipeline(tx, pipelineId);
      this.assertCanAddDeals(canManage, lockedPipeline);
      const [assignedUserId] = await this.assignment.chooseAssignees(tx, lockedPipeline, user.id, 1);
      const [firstStage] = await tx
        .select({ id: crmPipelineStages.id, name: crmPipelineStages.name })
        .from(crmPipelineStages)
        .where(eq(crmPipelineStages.pipelineId, pipelineId))
        .orderBy(asc(crmPipelineStages.position), asc(crmPipelineStages.id))
        .limit(1);
      if (!firstStage) throw new BadRequestException('This pipeline has no stages.');

      const { id: clientId, created } = await this.clientsService.findOrCreate(tx, clientInput, user.id);
      const client = await this.getDealClient(tx, clientId);
      if (created) {
        await logClientActivity(tx, {
          clientId,
          actorId: user.id,
          action: 'created',
          meta: { source: 'manual', via: 'crm', pipelineId, pipelineName: lockedPipeline.name },
        });
      }
      const [deal] = await tx
        .insert(crmDeals)
        .values({
          clientId: client.id,
          pipelineId,
          stageId: firstStage.id,
          createdBy: user.id,
          assignedUserId,
          assignmentSource: assignedUserId ? lockedPipeline.dealAssignmentMethod : null,
        })
        .returning();

      const usernames = await this.getUsernames(tx, deal.createdBy, deal.assignedUserId);
      await logClientActivity(tx, {
        clientId: client.id,
        dealId: deal.id,
        actorId: user.id,
        action: 'added_to_pipeline',
        meta: {
          pipelineId,
          pipelineName: lockedPipeline.name,
          stageId: firstStage.id,
          stageName: firstStage.name,
          toUserId: deal.assignedUserId,
          toUsername: deal.assignedUserId ? (usernames.get(deal.assignedUserId) ?? null) : null,
          method: deal.assignmentSource,
        },
      });
      return {
        ...toDealResponse(
          deal,
          client,
          deal.createdBy ? usernames.get(deal.createdBy) ?? null : null,
          deal.assignedUserId ? usernames.get(deal.assignedUserId) ?? null : null,
        ),
        existingClient: !created,
      };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('This client is already in this pipeline.');
      }
      throw error;
    }
  }

  /** Adds existing clients to the first stage, skipping duplicates in this pipeline. */
  async addExistingClients(pipelineId: number, clientIds: number[], user: CrmUser) {
    const { canManage } = await this.pipelines.getVisiblePipeline(pipelineId, user);
    const uniqueClientIds = [...new Set(clientIds)];

    return this.db.transaction(async (tx) => {
      const lockedPipeline = await this.assignment.lockPipeline(tx, pipelineId);
      this.assertCanAddDeals(canManage, lockedPipeline);
      const [firstStage] = await tx
        .select({ id: crmPipelineStages.id, name: crmPipelineStages.name })
        .from(crmPipelineStages)
        .where(eq(crmPipelineStages.pipelineId, pipelineId))
        .orderBy(asc(crmPipelineStages.position), asc(crmPipelineStages.id))
        .limit(1);
      if (!firstStage) throw new BadRequestException('This pipeline has no stages.');

      const existingClients = await tx
        .select({ id: clients.id })
        .from(clients)
        .where(inArray(clients.id, uniqueClientIds));
      const existingClientIds = existingClients.map(({ id }) => id);
      if (existingClientIds.length === 0) {
        return {
          addedCount: 0,
          alreadyInPipelineCount: 0,
          missingCount: uniqueClientIds.length,
        };
      }

      const existingDeals = await tx
        .select({ clientId: crmDeals.clientId })
        .from(crmDeals)
        .where(and(eq(crmDeals.pipelineId, pipelineId), inArray(crmDeals.clientId, existingClientIds)));
      const alreadyPresent = new Set(existingDeals.map(({ clientId }) => clientId));
      const newClientIds = existingClientIds.filter((clientId) => !alreadyPresent.has(clientId));
      if (newClientIds.length === 0) {
        return {
          addedCount: 0,
          alreadyInPipelineCount: existingClientIds.length,
          missingCount: uniqueClientIds.length - existingClientIds.length,
        };
      }

      const assignedUserIds = await this.assignment.chooseAssignees(tx, lockedPipeline, user.id, newClientIds.length);
      const addedDeals = await tx
        .insert(crmDeals)
        .values(
          newClientIds.map((clientId, index) => ({
            clientId,
            pipelineId,
            stageId: firstStage.id,
            createdBy: user.id,
            assignedUserId: assignedUserIds[index],
            assignmentSource: assignedUserIds[index] ? lockedPipeline.dealAssignmentMethod : null,
          })),
        )
        .onConflictDoNothing()
        .returning({
          id: crmDeals.id,
          clientId: crmDeals.clientId,
          assignedUserId: crmDeals.assignedUserId,
          assignmentSource: crmDeals.assignmentSource,
        });
      const ownerNames = await this.getUsernames(tx, ...addedDeals.map((deal) => deal.assignedUserId));

      // Record who added each client into this pipeline (client History thread)
      // in ONE statement — one insert per row slowed bulk adds down.
      await logClientActivities(
        tx,
        addedDeals.map((deal) => ({
          clientId: deal.clientId,
          dealId: deal.id,
          actorId: user.id,
          action: 'added_to_pipeline' as const,
          meta: {
            pipelineId,
            pipelineName: lockedPipeline.name,
            stageId: firstStage.id,
            stageName: firstStage.name,
            toUserId: deal.assignedUserId,
            toUsername: deal.assignedUserId ? (ownerNames.get(deal.assignedUserId) ?? null) : null,
            method: deal.assignmentSource,
          },
        })),
      );

      return {
        addedCount: addedDeals.length,
        alreadyInPipelineCount: existingClientIds.length - addedDeals.length,
        missingCount: uniqueClientIds.length - existingClientIds.length,
      };
    });
  }

  /**
   * Move or add deals into another pipeline, in one transaction.
   *
   * Owners are cleared first: only a `round_robin` / `single_user` target rule
   * re-assigns the deals; `creator` / `manual` leave them unassigned
   * (2026-11-17 decision). Deals whose client already has a deal in the target
   * are skipped and reported. The client sends 1–100 deal ids per chunk.
   */
  async transferSingleDeal(dealId: number, dto: TransferCrmDealDto, user: CrmUser) {
    const result = await this.transferDeals(
      {
        mode: dto.mode,
        dealIds: [dealId],
        targetPipelineId: dto.targetPipelineId,
        targetStageId: dto.targetStageId,
      },
      user,
      true,
    );
    const deal = result.deals[0];
    if (!deal) throw new NotFoundException('Deal not found.');
    return {
      deal,
      ...(dto.mode === 'copy' ? { sourceDealId: dealId } : {}),
    };
  }

  async transferDeals(
    dto: TransferCrmDealsDto,
    user: CrmUser,
    single = false,
  ) {
    const dealIds = [...new Set(dto.dealIds)];
    const rows = await this.db
      .select({ deal: crmDeals, client: dealClientColumns })
      .from(crmDeals)
      .innerJoin(clients, eq(clients.id, crmDeals.clientId))
      // Someone else's deal counts as missing, like everywhere else.
      .where(and(inArray(crmDeals.id, dealIds), ownDealsOnly(user)));
    if (single && rows.length === 0) throw new NotFoundException('Deal not found.');

    const sourcePipelineIds = [...new Set(rows.map(({ deal }) => deal.pipelineId))];
    if (sourcePipelineIds.length > 1) {
      throw new BadRequestException('All deals must come from the same pipeline.');
    }
    // Both access checks at once: each is a DB round trip.
    const [target] = await Promise.all([
      this.pipelines.getManageablePipeline(dto.targetPipelineId, user),
      ...(sourcePipelineIds.length === 1 ? [this.pipelines.getManageablePipeline(sourcePipelineIds[0], user)] : []),
    ]);
    if (sourcePipelineIds.length === 1) {
      if (sourcePipelineIds[0] === target.id) {
        throw new BadRequestException(
          dto.mode === 'move'
            ? 'A deal cannot be moved to the pipeline it is already in.'
            : 'These deals are already in this pipeline.',
        );
      }
    }

    const clientByClientId = new Map(rows.map(({ client }) => [client.id, client]));
    const missingCount = dealIds.length - rows.length;

    try {
      return await this.db.transaction(async (tx) => {
        // Deadlock-free lock order: pipelines (ascending) → deals (ascending) → target stages.
        const lockIds = [...new Set([target.id, ...sourcePipelineIds])].sort((a, b) => a - b);
        let targetRow: LockedPipeline | null = null;
        let sourceRow: LockedPipeline | null = null;
        for (const id of lockIds) {
          const row = await this.assignment.lockPipeline(tx, id);
          if (id === target.id) targetRow = row;
          else sourceRow = row;
        }
        if (!targetRow) throw new NotFoundException('Pipeline not found.');

        const lockedDeals = rows.length
          ? await tx
              .select()
              .from(crmDeals)
              .where(
                inArray(
                  crmDeals.id,
                  rows.map(({ deal }) => deal.id),
                ),
              )
              .orderBy(asc(crmDeals.id))
              .for('update')
          : [];
        if (single && lockedDeals.length === 0) throw new NotFoundException('Deal not found.');
        const targetStages = await tx
          .select()
          .from(crmPipelineStages)
          .where(eq(crmPipelineStages.pipelineId, target.id))
          .orderBy(asc(crmPipelineStages.position), asc(crmPipelineStages.id))
          .for('update');
        const entryStage =
          dto.targetStageId === undefined
            ? targetStages[0]
            : targetStages.find((stage) => stage.id === dto.targetStageId);
        if (!entryStage) {
          throw new BadRequestException(
            dto.targetStageId === undefined
              ? 'The target pipeline has no stages.'
              : 'That stage does not belong to the target pipeline.',
          );
        }

        const existingDeals = lockedDeals.length
          ? await tx
              .select({ clientId: crmDeals.clientId })
              .from(crmDeals)
              .where(
                and(
                  eq(crmDeals.pipelineId, target.id),
                  inArray(
                    crmDeals.clientId,
                    lockedDeals.map(({ clientId }) => clientId),
                  ),
                ),
              )
          : [];
        const alreadyThere = new Set(existingDeals.map(({ clientId }) => clientId));
        const skippedDuplicates = lockedDeals
          .filter(({ clientId }) => alreadyThere.has(clientId))
          .map(({ id, clientId }) => ({
            dealId: id,
            clientName: clientByClientId.get(clientId)?.name ?? '',
          }));
        if (single && skippedDuplicates.length > 0) {
          throw new ConflictException('This client is already in the target pipeline.');
        }
        const transferable = lockedDeals.filter(({ clientId }) => !alreadyThere.has(clientId));

        const method = targetRow.dealAssignmentMethod;
        const owners =
          (method === 'round_robin' || method === 'single_user') && transferable.length
            ? await this.assignment.chooseAssignees(tx, targetRow, user.id, transferable.length)
            : transferable.map(() => null);
        const assignmentSources = owners.map((owner) => (owner ? method : null));

        const done: { deal: CrmDealRow; client: DealClient }[] = [];
        if (dto.mode === 'move' && transferable.length) {
          // One UPDATE per distinct owner (1 for manual/creator, one per user for
          // round robin), never one per deal: each statement is a DB round trip.
          const idsByOwner = new Map<
            string,
            { owner: string | null; source: CrmDealRow['assignmentSource']; ids: number[] }
          >();
          transferable.forEach((deal, index) => {
            const owner = owners[index] ?? null;
            const source = assignmentSources[index] ?? null;
            const key = `${owner ?? 'unassigned'}:${source ?? 'none'}`;
            const group = idsByOwner.get(key);
            if (group) group.ids.push(deal.id);
            else idsByOwner.set(key, { owner, source, ids: [deal.id] });
          });
          const now = new Date();
          for (const { owner, source, ids } of idsByOwner.values()) {
            const updated = await tx
              .update(crmDeals)
              .set({
                pipelineId: target.id,
                stageId: entryStage.id,
                assignedUserId: owner,
                assignmentSource: source,
                updatedAt: now,
              })
              .where(inArray(crmDeals.id, ids))
              .returning();
            for (const deal of updated) done.push({ deal, client: clientByClientId.get(deal.clientId)! });
          }
          // Bookings of moved deals go with the deal's new owner.
          await followDealOwners(tx, transferable.map((deal) => deal.id), user.id, 'deal_transferred');
          done.sort((a, b) => a.deal.id - b.deal.id);
        } else if (dto.mode === 'copy' && transferable.length) {
          const inserted = await tx
            .insert(crmDeals)
            .values(
              transferable.map((deal, index) => ({
                clientId: deal.clientId,
                pipelineId: target.id,
                stageId: entryStage.id,
                createdBy: user.id,
                assignedUserId: owners[index] ?? null,
                assignmentSource: assignmentSources[index] ?? null,
              })),
            )
            .onConflictDoNothing()
            .returning();
          for (const deal of inserted) {
            done.push({ deal, client: clientByClientId.get(deal.clientId)! });
          }
        }

        const usernames = await this.getUsernames(
          tx,
          ...done.flatMap(({ deal }) => [deal.createdBy, deal.assignedUserId]),
          ...lockedDeals.map((deal) => deal.assignedUserId),
        );
        // A moved deal keeps its id, so its history goes with it; a deal added
        // to another pipeline is new, and this is the first entry it has.
        const stageNames = await this.stageNames(tx, lockedDeals.map((deal) => deal.stageId));
        const sourceByClient = new Map(lockedDeals.map((deal) => [deal.clientId, deal]));
        await logClientActivities(
          tx,
          done.map(({ deal }) => {
            const source = sourceByClient.get(deal.clientId)!;
            return {
              clientId: deal.clientId,
              dealId: deal.id,
              actorId: user.id,
              action: dto.mode === 'move' ? ('pipeline_changed' as const) : ('added_to_pipeline' as const),
              meta: {
                pipelineId: target.id,
                pipelineName: target.name,
                stageId: entryStage.id,
                stageName: entryStage.name,
                fromPipelineId: source.pipelineId,
                fromPipelineName: sourceRow?.name ?? null,
                fromStageId: source.stageId,
                fromStageName: stageNames.get(source.stageId) ?? null,
                ...(dto.mode === 'move'
                  ? {
                      fromUserId: source.assignedUserId,
                      fromUsername: source.assignedUserId ? (usernames.get(source.assignedUserId) ?? null) : null,
                    }
                  : { fromDealId: source.id }),
                toUserId: deal.assignedUserId,
                toUsername: deal.assignedUserId ? (usernames.get(deal.assignedUserId) ?? null) : null,
                method: deal.assignmentSource,
              },
            };
          }),
        );
        return {
          mode: dto.mode,
          counts: dto.mode === 'move' ? { movedCount: done.length } : { copiedCount: done.length },
          skippedDuplicates,
          missingCount,
          unassignedCount: done.filter(({ deal }) => !deal.assignedUserId).length,
          deals: done.map(({ deal, client }) =>
            toDealResponse(
              deal,
              client,
              deal.createdBy ? (usernames.get(deal.createdBy) ?? null) : null,
              deal.assignedUserId ? (usernames.get(deal.assignedUserId) ?? null) : null,
            ),
          ),
        };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException(
          single
            ? 'This client is already in the target pipeline.'
            : 'A client in this batch is already in the target pipeline. Try again.',
        );
      }
      throw error;
    }
  }

  private async stageNames(tx: CrmTx, stageIds: number[]) {
    const ids = [...new Set(stageIds)];
    if (ids.length === 0) return new Map<number, string>();
    const rows = await tx
      .select({ id: crmPipelineStages.id, name: crmPipelineStages.name })
      .from(crmPipelineStages)
      .where(inArray(crmPipelineStages.id, ids));
    return new Map(rows.map(({ id, name }) => [id, name]));
  }

  /** The deal is gone, but this and its earlier entries stay in the client's history. */
  private async logRemovedDeals(
    tx: CrmTx,
    deals: CrmDealRow[],
    pipeline: { id: number; name: string },
    user: CrmUser,
  ) {
    const stageNames = await this.stageNames(tx, deals.map((deal) => deal.stageId));
    await logClientActivities(
      tx,
      deals.map((deal) => ({
        clientId: deal.clientId,
        dealId: deal.id,
        actorId: user.id,
        action: 'removed_from_pipeline' as const,
        meta: {
          pipelineId: pipeline.id,
          pipelineName: pipeline.name,
          stageId: deal.stageId,
          stageName: stageNames.get(deal.stageId) ?? null,
          reason: 'deal_deleted' as const,
        },
      })),
    );
  }

  /** One deal in the card shape (opened from a booking's "From CRM deal" link). */
  async getDeal(dealId: number, user: CrmUser) {
    await this.getVisibleDeal(dealId, user);
    const [row] = await this.boardSelect().where(eq(crmDeals.id, dealId)).limit(1);
    if (!row) throw new NotFoundException('Deal not found.');
    return toDealResponse(row.deal, row.client, row.createdByUsername, row.assignedUserUsername);
  }

  /** The deal's own history, latest first, 20 per page. */
  async dealHistory(dealId: number, page: number, user: CrmUser) {
    await this.getVisibleDeal(dealId, user);
    return this.clientsService.dealHistory(dealId, page);
  }

  /** Adds a remark to the deal's history. Remarks are permanent, like every other entry. */
  async addRemark(dealId: number, dto: AddDealRemarkDto, user: CrmUser) {
    await this.getVisibleDeal(dealId, user);
    await this.db.transaction(async (tx) => {
      // Locked and re-read: the deal may have moved or been deleted meanwhile.
      const [deal] = await tx
        .select({
          clientId: crmDeals.clientId,
          pipelineId: crmDeals.pipelineId,
          pipelineName: crmPipelines.name,
          stageId: crmDeals.stageId,
          stageName: crmPipelineStages.name,
        })
        .from(crmDeals)
        .innerJoin(crmPipelines, eq(crmPipelines.id, crmDeals.pipelineId))
        .innerJoin(crmPipelineStages, eq(crmPipelineStages.id, crmDeals.stageId))
        .where(and(eq(crmDeals.id, dealId), ownDealsOnly(user)))
        .for('update', { of: crmDeals });
      if (!deal) throw new NotFoundException('Deal not found.');
      const { clientId, ...place } = deal;
      await logClientActivity(tx, {
        clientId,
        dealId,
        actorId: user.id,
        action: 'remark_added',
        meta: { ...place, text: dto.text },
      });
    });
    return this.clientsService.dealHistory(dealId, 1);
  }

  /**
   * Deletes one chunk of deals from a visible pipeline; clients remain intact.
   * Deals the user cannot see count as missing.
   */
  async removeDeals(dto: DeleteCrmDealsDto, user: CrmUser) {
    const dealIds = [...new Set(dto.dealIds)];
    const { pipeline } = await this.pipelines.getVisiblePipeline(dto.pipelineId, user);
    return this.db.transaction(async (tx) => {
      const lockedPipeline = await this.assignment.lockPipeline(tx, pipeline.id);
      const deleted = await tx
        .delete(crmDeals)
        .where(
          and(
            eq(crmDeals.pipelineId, lockedPipeline.id),
            inArray(crmDeals.id, dealIds),
            ownDealsOnly(user),
          ),
        )
        .returning();
      await this.logRemovedDeals(tx, deleted, lockedPipeline, user);
      return {
        deletedCount: deleted.length,
        missingCount: dealIds.length - deleted.length,
      };
    });
  }

  /** Moves a deal to another stage of the same pipeline. */
  async moveDeal(dealId: number, stageId: number, user: CrmUser) {
    await this.getVisibleDeal(dealId, user);

    return this.db.transaction(async (tx) => {
      // Re-checked on the locked row: the deal may have been given to someone else meanwhile.
      const [deal] = await tx
        .select()
        .from(crmDeals)
        .where(and(eq(crmDeals.id, dealId), ownDealsOnly(user)))
        .for('update');
      if (!deal) throw new NotFoundException('Deal not found.');

      const [stage] = await tx
        .select({ id: crmPipelineStages.id, name: crmPipelineStages.name, pipelineName: crmPipelines.name })
        .from(crmPipelineStages)
        .innerJoin(crmPipelines, eq(crmPipelines.id, crmPipelineStages.pipelineId))
        .where(and(eq(crmPipelineStages.id, stageId), eq(crmPipelineStages.pipelineId, deal.pipelineId)))
        .limit(1);
      if (!stage) throw new BadRequestException('That stage does not belong to this deal’s pipeline.');

      const [updated] =
        deal.stageId === stageId
          ? [deal]
          : await tx
              .update(crmDeals)
              .set({ stageId, updatedAt: new Date() })
              .where(eq(crmDeals.id, dealId))
              .returning();
      if (deal.stageId !== stageId) {
        const stageNames = await this.stageNames(tx, [deal.stageId]);
        await logClientActivity(tx, {
          clientId: deal.clientId,
          dealId,
          actorId: user.id,
          action: 'stage_changed',
          meta: {
            pipelineId: deal.pipelineId,
            pipelineName: stage.pipelineName,
            fromStageId: deal.stageId,
            fromStageName: stageNames.get(deal.stageId) ?? null,
            stageId,
            stageName: stage.name,
          },
        });
      }

      const client = await this.getDealClient(tx, updated.clientId);
      const usernames = await this.getUsernames(tx, updated.createdBy, updated.assignedUserId);
      return toDealResponse(
        updated,
        client,
        updated.createdBy ? usernames.get(updated.createdBy) ?? null : null,
        updated.assignedUserId ? usernames.get(updated.assignedUserId) ?? null : null,
      );
    });
  }

  async assignDeal(dealId: number, dto: AssignCrmDealDto, user: CrmUser) {
    const { deal: existing, canManage } = await this.getVisibleDeal(dealId, user);
    if (!canManage) throw new ForbiddenException('Only admins of this pipeline can change a deal’s owner.');

    return this.db.transaction(async (tx) => {
      const pipeline = await this.assignment.lockPipeline(tx, existing.pipelineId);
      const [deal] = await tx
        .select()
        .from(crmDeals)
        .where(and(eq(crmDeals.id, dealId), eq(crmDeals.pipelineId, pipeline.id)))
        .for('update');
      if (!deal) throw new NotFoundException('Deal not found.');

      if (dto.assignedUserId !== null) {
        const eligibleIds = await this.assignment.eligibleAssigneeIds(tx, pipeline.id, pipeline.createdBy);
        if (!eligibleIds.includes(dto.assignedUserId)) {
          throw new BadRequestException('Assigned user must be active and have access to this pipeline.');
        }
      }

      const [updated] = await tx
        .update(crmDeals)
        .set({
          assignedUserId: dto.assignedUserId,
          // Picked by hand in the deal drawer.
          assignmentSource: dto.assignedUserId ? 'manual' : null,
          updatedAt: new Date(),
        })
        .where(eq(crmDeals.id, dealId))
        .returning();
      await followDealOwners(tx, [dealId], user.id, 'deal_owner_changed');
      const client = await this.getDealClient(tx, updated.clientId);
      const usernames = await this.getUsernames(tx, updated.createdBy, updated.assignedUserId, deal.assignedUserId);
      if (deal.assignedUserId !== updated.assignedUserId) {
        await logClientActivity(tx, {
          clientId: deal.clientId,
          dealId,
          actorId: user.id,
          action: 'assignment_changed',
          meta: {
            pipelineId: pipeline.id,
            pipelineName: pipeline.name,
            fromUserId: deal.assignedUserId,
            fromUsername: deal.assignedUserId ? (usernames.get(deal.assignedUserId) ?? null) : null,
            toUserId: updated.assignedUserId,
            toUsername: updated.assignedUserId ? (usernames.get(updated.assignedUserId) ?? null) : null,
            method: updated.assignmentSource,
          },
        });
      }
      return toDealResponse(
        updated,
        client,
        updated.createdBy ? usernames.get(updated.createdBy) ?? null : null,
        updated.assignedUserId ? usernames.get(updated.assignedUserId) ?? null : null,
      );
    });
  }

  async removeDeal(dealId: number, user: CrmUser) {
    const { deal: existing } = await this.getVisibleDeal(dealId, user);

    return this.db.transaction(async (tx) => {
      const pipeline = await this.assignment.lockPipeline(tx, existing.pipelineId);
      const [deleted] = await tx
        .delete(crmDeals)
        .where(and(eq(crmDeals.id, dealId), eq(crmDeals.pipelineId, pipeline.id), ownDealsOnly(user)))
        .returning();
      if (!deleted) throw new NotFoundException('Deal not found.');
      await this.logRemovedDeals(tx, [deleted], pipeline, user);
      return { id: deleted.id, deleted: true };
    });
  }
}
