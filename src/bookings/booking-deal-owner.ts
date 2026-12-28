import { and, eq, inArray, sql } from 'drizzle-orm';
import { bookings, crmDeals, users } from '../schema';
import { logBookingActivities, type BookingActivityEntry, type DbOrTx } from './booking-activity';
import { BookingCalendarService } from './booking-calendar.service';

/** Why a deal's bookings changed hands; shown in booking History. */
export type DealOwnerChangeReason =
  | 'deal_owner_changed'
  | 'deal_transferred'
  | 'user_removed_from_pipeline'
  | 'user_deactivated'
  | 'user_deleted';

// Stateless; instantiated here so CRM code can call this without importing BookingsModule.
const calendar = new BookingCalendarService();

/**
 * A booking made from a CRM deal belongs to the deal's owner. Call this in the
 * same transaction, right after any statement that changes `crm_deals.assigned_user_id`:
 * every booking of those deals takes the deal's current owner (or none), gets an
 * `assigned` History entry, and its calendar event follows. Returns how many
 * bookings moved.
 */
export async function followDealOwners(
  tx: DbOrTx,
  dealIds: number[],
  actorId: string,
  reason: DealOwnerChangeReason,
): Promise<number> {
  const ids = [...new Set(dealIds)];
  if (ids.length === 0) return 0;

  const stale = await tx
    .select({
      id: bookings.id,
      version: bookings.version,
      fromUserId: bookings.assignedUserId,
      toUserId: crmDeals.assignedUserId,
      dealId: crmDeals.id,
    })
    .from(bookings)
    .innerJoin(crmDeals, eq(crmDeals.id, bookings.crmDealId))
    .where(
      and(
        inArray(bookings.crmDealId, ids),
        sql`${bookings.assignedUserId} IS DISTINCT FROM ${crmDeals.assignedUserId}`,
      ),
    )
    .for('update', { of: bookings });
  if (stale.length === 0) return 0;

  const userIds = [
    ...new Set(stale.flatMap((row) => [row.fromUserId, row.toUserId]).filter((id): id is string => Boolean(id))),
  ];
  const names = new Map(
    userIds.length
      ? (
          await tx.select({ id: users.id, username: users.username }).from(users).where(inArray(users.id, userIds))
        ).map((row) => [row.id, row.username])
      : [],
  );

  const now = new Date();
  const entries: BookingActivityEntry[] = [];
  for (const row of stale) {
    await tx
      .update(bookings)
      .set({ assignedUserId: row.toUserId, version: row.version + 1, updatedAt: now })
      .where(eq(bookings.id, row.id));
    entries.push({
      bookingId: row.id,
      actorId,
      action: 'assigned',
      meta: {
        fromUserId: row.fromUserId,
        fromUsername: row.fromUserId ? (names.get(row.fromUserId) ?? null) : null,
        toUserId: row.toUserId,
        toUsername: row.toUserId ? (names.get(row.toUserId) ?? null) : null,
        reason,
        dealId: row.dealId,
      },
    });
    entries.push(...(await calendar.sync(tx, row.id, actorId, 'booking_assigned')));
  }
  await logBookingActivities(tx, entries);
  return stale.length;
}
