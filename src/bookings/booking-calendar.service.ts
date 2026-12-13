import { Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { bookings, calendarEventLog, calendarEvents, clients } from '../schema';
import type { BookingActivityEntry, DbOrTx } from './booking-activity';
import { endOfBusinessDay, startOfBusinessDay } from './booking-dates';

export type CalendarSyncReason =
  | 'payment_recorded'
  | 'payment_removed'
  | 'booking_updated'
  | 'booking_assigned'
  | 'booking_cancelled'
  | 'booking_confirmed';

/**
 * Keeps a booking's one calendar event in step with the booking
 * (docs/booking-plan.md B11, §9.2). Called inside the caller's transaction,
 * after the booking row is locked and written. Returns the History entries it
 * caused, for the caller to log with its own.
 *
 * - partially paid / paid, not cancelled → a live `scheduled` event (created,
 *   restored from a soft delete, or updated to match the booking)
 * - cancelled → the live event is marked cancelled
 * - unpaid → the live event is soft-deleted
 */
@Injectable()
export class BookingCalendarService {
  async sync(tx: DbOrTx, bookingId: number, actorId: string, reason: CalendarSyncReason): Promise<BookingActivityEntry[]> {
    const [booking] = await tx
      .select({
        id: bookings.id,
        bookingNumber: bookings.bookingNumber,
        tripTitle: bookings.tripTitle,
        status: bookings.status,
        paymentStatus: bookings.paymentStatus,
        travelStart: bookings.travelStart,
        travelEnd: bookings.travelEnd,
        assignedUserId: bookings.assignedUserId,
        notes: bookings.notes,
        clientName: clients.name,
      })
      .from(bookings)
      .innerJoin(clients, eq(clients.id, bookings.clientId))
      .where(eq(bookings.id, bookingId))
      .limit(1);
    if (!booking) return [];

    const [event] = await tx.select().from(calendarEvents).where(eq(calendarEvents.bookingId, bookingId)).limit(1);
    const live = event && !event.deletedAt ? event : null;
    const now = new Date();
    const desired = {
      title: `${booking.bookingNumber} · ${booking.clientName} · ${booking.tripTitle}`.slice(0, 300),
      description: booking.notes ?? null,
      startsAt: startOfBusinessDay(booking.travelStart),
      endsAt: endOfBusinessDay(booking.travelEnd),
      assigneeId: booking.assignedUserId,
    };
    const meta = (extra: Record<string, unknown>) => ({ system: true, reason, ...extra });

    // Cancelled booking: cancel its live event, leave everything else alone.
    if (booking.status === 'cancelled') {
      if (!live || live.status === 'cancelled') return [];
      await tx
        .update(calendarEvents)
        .set({ status: 'cancelled', cancelReason: 'Booking cancelled', version: live.version + 1, updatedAt: now })
        .where(eq(calendarEvents.id, live.id));
      await tx.insert(calendarEventLog).values({
        eventId: live.id,
        actorId,
        action: 'cancelled',
        fromStatus: live.status,
        toStatus: 'cancelled',
        reason: 'Booking cancelled',
      });
      return [{ bookingId, actorId, action: 'calendar_updated', meta: meta({ eventId: live.id, change: 'cancelled' }) }];
    }

    const shouldShow = booking.paymentStatus === 'partially_paid' || booking.paymentStatus === 'paid';

    if (!shouldShow) {
      if (!live) return [];
      await tx
        .update(calendarEvents)
        .set({ deletedAt: now, deletedBy: actorId, version: live.version + 1, updatedAt: now })
        .where(eq(calendarEvents.id, live.id));
      await tx.insert(calendarEventLog).values({
        eventId: live.id,
        actorId,
        action: 'deleted',
        fromStatus: live.status,
        reason: 'Booking has no payments',
      });
      return [{ bookingId, actorId, action: 'calendar_removed', meta: meta({ eventId: live.id }) }];
    }

    if (!event) {
      const [created] = await tx
        .insert(calendarEvents)
        .values({
          type: 'booking',
          status: 'scheduled',
          bookingId,
          createdBy: actorId,
          ...desired,
        })
        .returning({ id: calendarEvents.id });
      await tx.insert(calendarEventLog).values({ eventId: created.id, actorId, action: 'created', toStatus: 'scheduled' });
      return [{ bookingId, actorId, action: 'calendar_added', meta: meta({ eventId: created.id }) }];
    }

    if (!live) {
      // Paid again after being removed: bring the same row back.
      await tx
        .update(calendarEvents)
        .set({
          ...desired,
          status: 'scheduled',
          cancelReason: null,
          deletedAt: null,
          deletedBy: null,
          version: event.version + 1,
          updatedAt: now,
        })
        .where(eq(calendarEvents.id, event.id));
      await tx.insert(calendarEventLog).values({ eventId: event.id, actorId, action: 'restored', toStatus: 'scheduled' });
      return [{ bookingId, actorId, action: 'calendar_added', meta: meta({ eventId: event.id, restored: true }) }];
    }

    const changed: string[] = [];
    if (live.title !== desired.title) changed.push('title');
    if ((live.description ?? null) !== desired.description) changed.push('description');
    if (live.startsAt.getTime() !== desired.startsAt.getTime()) changed.push('startsAt');
    if (live.endsAt.getTime() !== desired.endsAt.getTime()) changed.push('endsAt');
    if ((live.assigneeId ?? null) !== (desired.assigneeId ?? null)) changed.push('assignee');
    if (live.status !== 'scheduled') changed.push('status');
    if (!changed.length) return [];

    await tx
      .update(calendarEvents)
      .set({ ...desired, status: 'scheduled', cancelReason: null, version: live.version + 1, updatedAt: now })
      .where(eq(calendarEvents.id, live.id));
    await tx.insert(calendarEventLog).values({
      eventId: live.id,
      actorId,
      action: 'updated',
      fromStatus: live.status,
      toStatus: 'scheduled',
      meta: { fields: changed, source: 'booking' },
    });
    return [{ bookingId, actorId, action: 'calendar_updated', meta: meta({ eventId: live.id, fields: changed }) }];
  }
}
