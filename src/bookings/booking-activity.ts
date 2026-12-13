import { sql } from 'drizzle-orm';
import type { DrizzleDb } from '../database.module';
import { bookingActivityLog, type BookingActivityAction } from '../schema';

export type DbOrTx = DrizzleDb | Parameters<Parameters<DrizzleDb['transaction']>[0]>[0];

export type BookingActivityEntry = {
  bookingId: number;
  actorId: string | null;
  action: BookingActivityAction;
  /**
   * Details shown in History. `system: true` marks an effect the server made
   * because of the actor's change (payment status recompute, calendar sync).
   */
  meta?: Record<string, unknown>;
};

/**
 * Writes History rows (docs/booking-plan.md B16). Always call it inside the
 * transaction that makes the change, so a change can never be saved without
 * its record. The username is snapshotted so entries survive user deletion.
 */
export async function logBookingActivities(db: DbOrTx, entries: BookingActivityEntry[]) {
  if (!entries.length) return;
  await db.insert(bookingActivityLog).values(
    entries.map((entry) => ({
      bookingId: entry.bookingId,
      actorId: entry.actorId,
      actorName: entry.actorId ? sql`(SELECT username FROM users WHERE id = ${entry.actorId}::uuid)` : null,
      action: entry.action,
      meta: entry.meta ?? {},
    })),
  );
}
