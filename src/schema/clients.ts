import { check, index, integer, jsonb, pgTable, serial, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { clientImports } from './client-imports';
import { users } from './users';

/** Where a client first entered the system: typed in, or bulk-imported. */
export const clientSources = ['manual', 'imported'] as const;
export type ClientSource = (typeof clientSources)[number];

export const clients = pgTable(
  'clients',
  {
    id: serial('id').primaryKey(),
    name: text('name').notNull(),
    email: text('email'),
    phoneNumber: text('phone_number'),
    customFields: jsonb('custom_fields').$type<Record<string, string>>().notNull().default({}),
    importId: integer('import_id').references(() => clientImports.id, { onDelete: 'set null' }),
    source: text('source').notNull().default('manual').$type<ClientSource>(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    contactRequired: check(
      'clients_email_or_phone_required',
      sql`NULLIF(BTRIM(${table.email}), '') IS NOT NULL OR NULLIF(BTRIM(${table.phoneNumber}), '') IS NOT NULL`,
    ),
    sourceValid: check('clients_source_valid', sql`${table.source} IN ('manual', 'imported')`),
    importIdIdx: index('clients_import_id_idx').on(table.importId),
    createdByIdx: index('clients_created_by_idx').on(table.createdBy),
    /** One person, one client: same email (any case) or same phone digits. */
    emailUniqueIdx: uniqueIndex('clients_email_key_unique_idx').on(
      sql`(NULLIF(LOWER(BTRIM(${table.email})), ''))`,
    ),
    phoneUniqueIdx: uniqueIndex('clients_phone_key_unique_idx').on(
      sql`(NULLIF(REGEXP_REPLACE(${table.phoneNumber}, '[^0-9]', '', 'g'), ''))`,
    ),
  }),
);

export const CLIENT_ACTIVITY_ACTIONS = [
  'created',
  'updated',
  'added_to_pipeline',
  'stage_changed',
  'assignment_changed',
  'pipeline_changed',
  'removed_from_pipeline',
  'remark_added',
  'booking_created',
] as const;
export type ClientActivityAction = (typeof CLIENT_ACTIVITY_ACTIONS)[number];

/**
 * Everything that happened to a client, in every pipeline: the source of truth
 * for both the client's History and each deal's History (rows with its
 * `dealId`). Entries are written through clients/client-activity.ts.
 */
export const clientActivityLog = pgTable(
  'client_activity_log',
  {
    id: serial('id').primaryKey(),
    clientId: integer('client_id')
      .notNull()
      .references(() => clients.id, { onDelete: 'cascade' }),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    /** Not a foreign key: entries stay after the deal is deleted. */
    dealId: integer('deal_id'),
    /** Username at write time, so deleted users still show. */
    actorName: text('actor_name'),
    action: text('action').$type<ClientActivityAction>().notNull(),
    meta: jsonb('meta'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    clientIdx: index('client_activity_log_client_idx').on(table.clientId),
    createdIdx: index('client_activity_log_created_idx').on(table.createdAt),
    dealIdx: index('client_activity_log_deal_idx')
      .on(table.dealId, table.createdAt.desc(), table.id.desc())
      .where(sql`${table.dealId} IS NOT NULL`),
  }),
);

export type ClientRow = typeof clients.$inferSelect;
export type NewClientRow = typeof clients.$inferInsert;
export type ClientActivityRow = typeof clientActivityLog.$inferSelect;
