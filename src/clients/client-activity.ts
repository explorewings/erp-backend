import { sql } from 'drizzle-orm';
import type { DrizzleDb } from '../database.module';
import { clientActivityLog, ClientActivityAction } from '../schema';

type DbOrTx = DrizzleDb | Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];

/**
 * Details of one entry. Names are stored next to ids so the history still
 * reads correctly after a pipeline, stage or user is renamed or deleted.
 */
export type ClientActivityMeta = {
  // client
  source?: string;
  importId?: number | null;
  importName?: string | null;
  via?: string;
  changedFields?: string[];
  // where the deal is (after the change)
  pipelineId?: number;
  pipelineName?: string | null;
  stageId?: number;
  stageName?: string | null;
  // where it came from
  fromPipelineId?: number;
  fromPipelineName?: string | null;
  fromStageId?: number;
  fromStageName?: string | null;
  fromDealId?: number;
  // owner
  fromUserId?: string | null;
  fromUsername?: string | null;
  toUserId?: string | null;
  toUsername?: string | null;
  method?: string | null;
  reason?: 'deal_deleted' | 'pipeline_deleted' | 'access_removed' | 'user_deleted' | 'user_deactivated';
  // remark
  text?: string;
  // booking created from the deal
  bookingId?: number;
  bookingNumber?: string;
  tripTitle?: string;
};

export type ClientActivityEntry = {
  clientId: number;
  /** The deal this happened to; leave out for changes to the client itself. */
  dealId?: number | null;
  actorId?: string | null;
  action: ClientActivityAction;
  meta?: ClientActivityMeta;
};

const INSERT_CHUNK = 1000;

/**
 * Writes entries to the client history, the single log behind both the
 * client's History (every row) and a deal's History (rows with its deal id).
 * Call it inside the transaction that makes the change, so neither can be
 * saved without the other. Bulk work is one INSERT per 1000 entries.
 */
export async function logClientActivities(db: DbOrTx, entries: ClientActivityEntry[]) {
  for (let offset = 0; offset < entries.length; offset += INSERT_CHUNK) {
    await db.insert(clientActivityLog).values(
      entries.slice(offset, offset + INSERT_CHUNK).map((entry) => ({
        clientId: entry.clientId,
        dealId: entry.dealId ?? null,
        actorId: entry.actorId ?? null,
        actorName: entry.actorId ? sql`(SELECT username FROM users WHERE id = ${entry.actorId}::uuid)` : null,
        action: entry.action,
        meta: entry.meta ?? null,
      })),
    );
  }
}

export async function logClientActivity(db: DbOrTx, entry: ClientActivityEntry) {
  await logClientActivities(db, [entry]);
}
