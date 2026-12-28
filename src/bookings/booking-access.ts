import { and, eq, isNull, or, type SQL } from 'drizzle-orm';
import type { AuthUser } from '../auth/auth.service';
import { isSuperRole } from '../crm/crm-access';
import { bookings } from '../schema';

/**
 * Who may do what inside Bookings (docs/bookings-module.md › Access).
 * Settings grants only `menu:bookings`; everything below is role + ownership.
 *
 * A booking made from a CRM deal belongs to the deal's owner: its assignee
 * follows the deal (booking-deal-owner.ts). Superadmin/superuser see every
 * booking; everyone else, admins included, only bookings assigned to them, plus
 * unassigned bookings they created that never had a deal.
 */

export type BookingActor = Pick<AuthUser, 'id' | 'role'> & { username?: string };

type BookingFacts = {
  status: string;
  createdBy: string | null;
  assignedUserId: string | null;
  crmDealId: number | null;
};

export type BookingPermissions = {
  canEdit: boolean;
  canConfirm: boolean;
  canCancel: boolean;
  canAssign: boolean;
  canRecordPayment: boolean;
  canRemovePayment: boolean;
  canDelete: boolean;
};

export const isSuper = (user: BookingActor) => isSuperRole(user.role);
/** WHERE condition for the bookings someone may see; undefined (no filter) for super roles. */
export function bookingAccess(user: BookingActor): SQL | undefined {
  if (isSuper(user)) return undefined;
  return or(
    eq(bookings.assignedUserId, user.id),
    and(isNull(bookings.assignedUserId), isNull(bookings.crmDealId), eq(bookings.createdBy, user.id)),
  );
}

/** The same rule as bookingAccess, for a row already loaded. */
export function canAccess(user: BookingActor, booking: BookingFacts): boolean {
  if (isSuper(user)) return true;
  if (booking.assignedUserId !== null) return booking.assignedUserId === user.id;
  return booking.crmDealId === null && booking.createdBy !== null && booking.createdBy === user.id;
}

/** Whoever may see a booking works on it; the status rules are in bookingPermissions. */
export function canWorkOn(user: BookingActor, booking: BookingFacts): boolean {
  return canAccess(user, booking);
}

export function bookingPermissions(
  user: BookingActor,
  booking: BookingFacts,
  paymentCount: number,
): BookingPermissions {
  const open = booking.status !== 'cancelled';
  const works = open && canWorkOn(user, booking);
  return {
    canEdit: works,
    canConfirm: works && booking.status === 'pending',
    canCancel: works,
    canAssign: open && isSuper(user),
    canRecordPayment: works,
    canRemovePayment: open && isSuper(user),
    canDelete: booking.status === 'pending' && paymentCount === 0 && canWorkOn(user, booking),
  };
}
