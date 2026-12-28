import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, ilike, inArray, ne, or, sql, SQL } from 'drizzle-orm';
import { DRIZZLE, DrizzleDb } from '../database.module';
import { bookings, clientActivityLog, clientImports, clients, users } from '../schema';
import { isUniqueViolation } from '../crm/db-errors';
import { logClientActivity } from './client-activity';
import { CreateClientDto } from './dto/create-client.dto';
import { clientVisibilityCondition, type ClientAccessActor } from './client-visibility';

/** Fields the list returns, plus provenance for the details History tab. */
const clientWithProvenance = {
  id: clients.id,
  name: clients.name,
  email: clients.email,
  phoneNumber: clients.phoneNumber,
  customFields: clients.customFields,
  importId: clients.importId,
  source: clients.source,
  createdBy: clients.createdBy,
  createdByUsername: users.username,
  importName: clientImports.name,
  createdAt: clients.createdAt,
  updatedAt: clients.updatedAt,
};

type DbOrTx = DrizzleDb | Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];
type Contact = { email: string | null; phoneNumber: string | null };

/**
 * One person is one client: two clients are the same when they share an email
 * (ignoring case) or a phone number (digits only). These expressions are the
 * unique indexes of migration 0028; `contactKeys` is the same rule in code.
 */
const emailKey = sql`NULLIF(LOWER(BTRIM(${clients.email})), '')`;
const phoneKey = sql`NULLIF(REGEXP_REPLACE(${clients.phoneNumber}, '[^0-9]', '', 'g'), '')`;

const contactKeys = ({ email, phoneNumber }: Contact) => ({
  email: email?.trim().toLowerCase() || null,
  phone: phoneNumber?.replace(/[^0-9]/g, '') || null,
});

@Injectable()
export class ClientsService {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDb) {}

  async list(
    params: { search?: string; page?: number; pageSize?: number; importId?: number },
    user: ClientAccessActor,
  ) {
    const page = Math.max(1, Number(params.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(params.pageSize) || 100));
    // `%` and `_` typed by the user are literal.
    const term = params.search?.trim().replace(/[\\%_]/g, (char) => `\\${char}`);
    const searchFilter = term
      ? or(
          ilike(clients.name, `%${term}%`),
          ilike(clients.email, `%${term}%`),
          ilike(clients.phoneNumber, `%${term}%`),
        )
      : undefined;
    const where = and(
      params.importId ? eq(clients.importId, params.importId) : undefined,
      searchFilter,
      clientVisibilityCondition(user),
    );

    const countRows = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(clients)
      .where(where);
    const total = countRows[0]?.count ?? 0;
    const items = await this.db
      .select(clientWithProvenance)
      .from(clients)
      .leftJoin(users, eq(users.id, clients.createdBy))
      .leftJoin(clientImports, eq(clientImports.id, clients.importId))
      .where(where)
      .orderBy(desc(clients.createdAt), desc(clients.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize);

    return { items, total, page, pageSize, totalPages: Math.ceil(total / pageSize) };
  }

  async create(dto: CreateClientDto, actorId?: string | null) {
    return this.db.transaction(async (tx) => {
      const created = await this.findOrCreate(tx, this.normalizeClientInput(dto), actorId);
      if (!created.created) this.throwDuplicate(created);
      await logClientActivity(tx, { clientId: created.id, actorId, action: 'created', meta: { source: 'manual' } });
      return this.withProvenance(tx, created.id);
    });
  }

  /** The oldest client with this email or phone, if any; an email match wins. */
  private async findDuplicate(db: DbOrTx, contact: Contact, excludeId?: number) {
    const keys = contactKeys(contact);
    const sameEmail = keys.email ? sql`${emailKey} = ${keys.email}` : undefined;
    const samePhone = keys.phone ? sql`${phoneKey} = ${keys.phone}` : undefined;
    if (!sameEmail && !samePhone) return null;
    const rows = await db
      .select({ id: clients.id, name: clients.name, email: clients.email, phoneNumber: clients.phoneNumber })
      .from(clients)
      .where(and(or(sameEmail, samePhone), excludeId ? ne(clients.id, excludeId) : undefined))
      .orderBy(clients.id);
    const byEmail = rows.find((row) => keys.email && contactKeys(row).email === keys.email);
    const match = byEmail ?? rows[0];
    return match ? { id: match.id, name: match.name, matchedOn: byEmail ? ('email' as const) : ('phone' as const) } : null;
  }

  async findExistingContact(db: DbOrTx, contact: Contact) {
    return this.findDuplicate(db, contact);
  }

  /**
   * The client holding this phone and the client holding this email, looked up
   * separately (same keys as the unique indexes), so a caller can tell when
   * they are two different people.
   */
  async findContactMatches(db: DbOrTx, contact: Contact) {
    const keys = contactKeys(contact);
    const lookup = async (key: SQL, value: string | null) => {
      if (!value) return null;
      const [row] = await db
        .select({ id: clients.id, name: clients.name })
        .from(clients)
        .where(sql`${key} = ${value}`)
        .orderBy(clients.id)
        .limit(1);
      return row ?? null;
    };
    const [byPhone, byEmail] = await Promise.all([lookup(phoneKey, keys.phone), lookup(emailKey, keys.email)]);
    return { byPhone, byEmail };
  }

  async canUserViewClient(db: DbOrTx, id: number, user: ClientAccessActor) {
    const [row] = await db
      .select({ id: clients.id })
      .from(clients)
      .where(and(eq(clients.id, id), clientVisibilityCondition(user)))
      .limit(1);
    return Boolean(row);
  }

  private throwDuplicate({ name, matchedOn }: { name: string; matchedOn: 'email' | 'phone' }): never {
    throw new ConflictException(
      `A client with this ${matchedOn === 'email' ? 'email' : 'phone number'} already exists: ${name}.`,
    );
  }

  /** The client with this email or phone, or a new one. The caller logs a new client. */
  async findOrCreate(
    tx: DbOrTx,
    input: ReturnType<ClientsService['normalizeClientInput']>,
    actorId?: string | null,
  ): Promise<{ id: number; created: true } | { id: number; created: false; name: string; matchedOn: 'email' | 'phone' }> {
    const existing = await this.findDuplicate(tx, input);
    if (existing) return { ...existing, created: false };
    const [created] = await tx
      .insert(clients)
      .values({ ...input, source: 'manual', createdBy: actorId ?? null })
      .onConflictDoNothing()
      .returning({ id: clients.id });
    if (created) return { id: created.id, created: true };
    // Someone else added the same person a moment ago.
    const added = await this.findDuplicate(tx, input);
    if (!added) throw new Error('Unable to create client.');
    return { ...added, created: false };
  }

  /**
   * Inserts imported rows in one statement, leaving out people who are already
   * clients or appear twice in `rows`. Returns the new clients' ids.
   */
  async insertNew(tx: DbOrTx, rows: (typeof clients.$inferInsert)[]) {
    const keyed = rows.map((row) => ({
      row,
      keys: contactKeys({ email: row.email ?? null, phoneNumber: row.phoneNumber ?? null }),
    }));
    const emails = keyed.flatMap(({ keys }) => keys.email ?? []);
    const phones = keyed.flatMap(({ keys }) => keys.phone ?? []);
    const matches = [
      ...(emails.length ? [inArray(emailKey, emails)] : []),
      ...(phones.length ? [inArray(phoneKey, phones)] : []),
    ];
    const known = matches.length
      ? await tx
          .select({ email: clients.email, phoneNumber: clients.phoneNumber })
          .from(clients)
          .where(or(...matches))
      : [];
    const seenEmails = new Set(known.map((row) => contactKeys(row).email));
    const seenPhones = new Set(known.map((row) => contactKeys(row).phone));
    const fresh = keyed.filter(({ keys }) => {
      if ((keys.email && seenEmails.has(keys.email)) || (keys.phone && seenPhones.has(keys.phone))) return false;
      seenEmails.add(keys.email);
      seenPhones.add(keys.phone);
      return true;
    });
    if (fresh.length === 0) return [];
    return tx
      .insert(clients)
      .values(fresh.map(({ row }) => row))
      .onConflictDoNothing()
      .returning({ id: clients.id });
  }

  async update(id: number, dto: CreateClientDto, actorId?: string | null) {
    const input = this.normalizeClientInput(dto);
    return this.db.transaction(async (tx) => {
      const [existing] = await tx.select().from(clients).where(eq(clients.id, id)).limit(1);
      if (!existing) return null;
      const changedFields: string[] = (['name', 'email', 'phoneNumber'] as const).filter(
        (field) => (existing[field] ?? null) !== (input[field] ?? null),
      );
      const oldKeys = new Set(Object.keys(existing.customFields || {}));
      const newKeys = new Set(Object.keys(input.customFields || {}));
      const customChanged =
        oldKeys.size !== newKeys.size ||
        [...newKeys].some((key) => (existing.customFields || {})[key] !== input.customFields[key]);
      if (customChanged) changedFields.push('customFields');
      if (changedFields.includes('email') || changedFields.includes('phoneNumber')) {
        const duplicate = await this.findDuplicate(tx, input, id);
        if (duplicate) this.throwDuplicate(duplicate);
      }
      const [updated] = await tx
        .update(clients)
        .set({ ...input, updatedAt: new Date() })
        .where(eq(clients.id, id))
        .returning()
        .catch((error) => {
          if (isUniqueViolation(error)) {
            throw new ConflictException('Another client already has this email or phone number.');
          }
          throw error;
        });
      if (!updated) return null;
      if (changedFields.length) {
        await logClientActivity(tx, { clientId: id, actorId, action: 'updated', meta: { changedFields } });
      }
      return this.withProvenance(tx, id);
    });
  }

  /** One client with provenance (adder username + import name), or null. */
  private async withProvenance(db: DrizzleDb | any, id: number) {
    const [row] = await db
      .select(clientWithProvenance)
      .from(clients)
      .leftJoin(users, eq(users.id, clients.createdBy))
      .leftJoin(clientImports, eq(clientImports.id, clients.importId))
      .where(eq(clients.id, id))
      .limit(1);
    return row ?? null;
  }

  /** Everything that happened to one client, latest first. */
  async history(id: number, user: ClientAccessActor, page = 1) {
    const [existing] = await this.db
      .select({ id: clients.id })
      .from(clients)
      .where(and(eq(clients.id, id), clientVisibilityCondition(user)))
      .limit(1);
    if (!existing) throw new NotFoundException(`Client ${id} not found`);
    return this.historyPage(eq(clientActivityLog.clientId, id), page);
  }

  /** One deal's entries, latest first. The caller checks that the user may see the deal. */
  dealHistory(dealId: number, page = 1) {
    return this.historyPage(eq(clientActivityLog.dealId, dealId), page);
  }

  private async historyPage(where: SQL, rawPage: number) {
    const pageSize = 20;
    const page = Math.max(1, Number(rawPage) || 1);
    const rows = await this.db
      .select({
        id: clientActivityLog.id,
        dealId: clientActivityLog.dealId,
        action: clientActivityLog.action,
        meta: clientActivityLog.meta,
        createdAt: clientActivityLog.createdAt,
        actorId: clientActivityLog.actorId,
        actorName: sql<string | null>`COALESCE(${users.username}, ${clientActivityLog.actorName})`,
      })
      .from(clientActivityLog)
      .leftJoin(users, eq(users.id, clientActivityLog.actorId))
      .where(where)
      .orderBy(desc(clientActivityLog.createdAt), desc(clientActivityLog.id))
      .limit(pageSize + 1)
      .offset((page - 1) * pageSize);
    return {
      items: rows.slice(0, pageSize).map(({ actorId, actorName, ...row }) => ({
        ...row,
        actor: actorName ? { id: actorId, username: actorName } : null,
      })),
      hasMore: rows.length > pageSize,
      page,
    };
  }

  async remove(id: number) {
    await this.assertNoBookings(this.db, [id]);
    const [deleted] = await this.db
      .delete(clients)
      .where(eq(clients.id, id))
      .returning({ id: clients.id })
      .catch((error) => this.rethrowBookingReference(error));
    return deleted ?? null;
  }

  /**
   * bookings.client_id is ON DELETE RESTRICT (docs/booking-plan.md §6.1): a
   * client with bookings is never deleted, and a batch deletes nothing if any
   * of its clients has one.
   */
  private async assertNoBookings(db: DbOrTx, ids: number[]) {
    if (!ids.length) return;
    const rows = await db
      .select({ name: clients.name, count: sql<number>`count(${bookings.id})::int` })
      .from(bookings)
      .innerJoin(clients, eq(clients.id, bookings.clientId))
      .where(inArray(bookings.clientId, ids))
      .groupBy(clients.id, clients.name)
      .orderBy(clients.name);
    if (!rows.length) return;
    if (ids.length === 1) {
      const count = rows[0].count;
      throw new ConflictException(`This client has ${count} booking${count === 1 ? '' : 's'} and can't be deleted.`);
    }
    const names = rows.slice(0, 5).map((row) => row.name).join(', ');
    const more = rows.length > 5 ? ` and ${rows.length - 5} more` : '';
    throw new ConflictException(
      `${rows.length} of these clients have bookings and can't be deleted: ${names}${more}. Nothing was deleted.`,
    );
  }

  /** Race fallback: a booking was added between the check and the delete. */
  private rethrowBookingReference(error: unknown): never {
    const code = (error as { code?: string })?.code ?? (error as { cause?: { code?: string } })?.cause?.code;
    if (code === '23503') throw new ConflictException('This client has bookings and can\'t be deleted.');
    throw error;
  }

  async removeMany(ids: number[]) {
    if (!ids.length || ids.length > 100) {
      throw new BadRequestException('Delete between 1 and 100 clients per batch.');
    }

    const uniqueIds = [...new Set(ids)];
    await this.assertNoBookings(this.db, uniqueIds);
    const deleted = await this.db
      .delete(clients)
      .where(inArray(clients.id, uniqueIds))
      .returning({ id: clients.id })
      .catch((error) => this.rethrowBookingReference(error));
    return { deletedCount: deleted.length };
  }

  async removeImportBatch(importId: number) {
    return this.db.transaction(async (tx) => {
      const [clientImport] = await tx
        .select({ id: clientImports.id, status: clientImports.status })
        .from(clientImports)
        .where(eq(clientImports.id, importId))
        .for('update');
      if (!clientImport) throw new NotFoundException('Client import not found.');
      if (clientImport.status === 'processing') {
        throw new BadRequestException('Wait for the client import to finish before deleting it.');
      }

      // Abort instead of skipping: the frontend repeats this call until remainingCount is 0.
      const [booked] = await tx
        .select({ count: sql<number>`count(DISTINCT ${bookings.clientId})::int` })
        .from(bookings)
        .innerJoin(clients, eq(clients.id, bookings.clientId))
        .where(eq(clients.importId, importId));
      if (booked && booked.count > 0) {
        throw new ConflictException(
          `${booked.count} client${booked.count === 1 ? '' : 's'} from this import ${booked.count === 1 ? 'has' : 'have'} bookings, so the import can't be deleted.`,
        );
      }

      const batch = await tx
        .select({ id: clients.id })
        .from(clients)
        .where(eq(clients.importId, importId))
        .orderBy(clients.id)
        .limit(100);

      const deleted = batch.length
        ? await tx
            .delete(clients)
            .where(inArray(clients.id, batch.map(({ id }) => id)))
            .returning({ id: clients.id })
        : [];
      const [remaining] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(clients)
        .where(eq(clients.importId, importId));

      return {
        deletedCount: deleted.length,
        remainingCount: remaining?.count ?? 0,
      };
    });
  }

  normalizeClientInput(dto: CreateClientDto) {
    const name = dto.name?.trim();
    const email = dto.email?.trim() || null;
    const phoneNumber = dto.phoneNumber?.trim() || null;
    if (!name || name.length > 200) {
      throw new BadRequestException('Client names must be between 1 and 200 characters.');
    }
    if (!email && !phoneNumber) {
      throw new BadRequestException('Provide an email address or phone number.');
    }

    return {
      name,
      email,
      phoneNumber,
      customFields: this.normalizeCustomFields(dto.customFields),
    };
  }

  private normalizeCustomFields(fields?: Record<string, string>): Record<string, string> {
    if (!fields) return {};
    const rawEntries = Object.entries(fields);
    if (rawEntries.length > 50) {
      throw new BadRequestException('A client can have at most 50 custom fields.');
    }

    const entries = rawEntries
      .map(([key, value]) => {
        if (typeof value !== 'string') {
          throw new BadRequestException('Custom field values must be text.');
        }
        return [key.trim(), value.trim()] as const;
      })
      .filter(([key, value]) => key && value);

    if (entries.some(([key, value]) => key.length > 100 || value.length > 1000)) {
      throw new BadRequestException('Custom field names must be at most 100 characters and values at most 1000 characters.');
    }

    const normalizedKeys = new Set<string>();
    for (const [key] of entries) {
      const normalizedKey = key.toLowerCase();
      if (normalizedKeys.has(normalizedKey)) {
        throw new BadRequestException(`Custom field "${key}" is duplicated.`);
      }
      normalizedKeys.add(normalizedKey);
    }

    return Object.fromEntries(entries);
  }
}
