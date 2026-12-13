import type { AuthUser } from '../auth/auth.service';
import { isSuperRole } from '../crm/crm-access';

/**
 * Who may do what inside Bookings (docs/booking-plan.md §11, B15).
 * Settings grants only `menu:bookings`; everything below is role + ownership,
 * the same pattern as calendar.policy.ts and crm-access.ts.
 */

export type BookingActor = Pick<AuthUser, 'id' | 'role'> & { username?: string };

type BookingFacts = {
  status: string;
  createdBy: string | null;
  assignedUserId: string | null;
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
const isAdmin = (user: BookingActor) => user.role === 'admin';

/** Creator, assignee, admin, superadmin and superuser work on a booking. */
export function canWorkOn(user: BookingActor, booking: BookingFacts): boolean {
  return (
    isSuper(user) ||
    isAdmin(user) ||
    (booking.createdBy !== null && booking.createdBy === user.id) ||
    (booking.assignedUserId !== null && booking.assignedUserId === user.id)
  );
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
    canDelete:
      booking.status === 'pending' &&
      paymentCount === 0 &&
      (isSuper(user) || isAdmin(user) || (booking.createdBy !== null && booking.createdBy === user.id)),
  };
}
