import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { clients } from './clients';
import { crmDeals } from './crm';
import { tourPackages } from './packages';
import { resorts } from './resorts';
import { users } from './users';

/* Bookings v1 — mirrors migration 0029_create_bookings.sql (docs/booking-plan.md §3). */

export const bookingTripTypes = ['resort', 'package'] as const;
export type BookingTripType = (typeof bookingTripTypes)[number];

export const bookingStatuses = ['pending', 'confirmed', 'cancelled'] as const;
export type BookingStatus = (typeof bookingStatuses)[number];

export const bookingPaymentStatuses = ['unpaid', 'partially_paid', 'paid'] as const;
export type BookingPaymentStatus = (typeof bookingPaymentStatuses)[number];

export const bookings = pgTable(
  'bookings',
  {
    id: serial('id').primaryKey(),
    bookingNumber: text('booking_number').notNull(),
    tripType: text('trip_type').notNull().$type<BookingTripType>(),
    /** Catalogue label at booking time, so the booking reads after the row is deleted. */
    tripTitle: text('trip_title').notNull(),
    resortId: integer('resort_id').references(() => resorts.id, { onDelete: 'set null' }),
    packageId: integer('package_id').references(() => tourPackages.id, { onDelete: 'set null' }),
    clientId: integer('client_id')
      .notNull()
      .references(() => clients.id, { onDelete: 'restrict' }),
    assignedUserId: uuid('assigned_user_id').references(() => users.id, { onDelete: 'set null' }),
    /** CRM deal the booking was created from (optional; cleared if the deal is deleted). */
    crmDealId: integer('crm_deal_id').references(() => crmDeals.id, { onDelete: 'set null' }),
    status: text('status').notNull().default('pending').$type<BookingStatus>(),
    paymentStatus: text('payment_status').notNull().default('unpaid').$type<BookingPaymentStatus>(),
    travelStart: date('travel_start').notNull(),
    travelEnd: date('travel_end').notNull(),
    nights: integer('nights').notNull().default(1),
    members: integer('members').notNull().default(1),
    /** Resort per-night price snapshot; NULL for packages. Decimal string. */
    unitPrice: numeric('unit_price', { precision: 12, scale: 2 }),
    totalAmount: numeric('total_amount', { precision: 12, scale: 2 }).notNull().default('0'),
    /** True once a user typed a total, so date changes stop recalculating it. */
    totalOverridden: boolean('total_overridden').notNull().default(false),
    notes: text('notes'),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    cancelledBy: uuid('cancelled_by').references(() => users.id, { onDelete: 'set null' }),
    cancelReason: text('cancel_reason'),
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    numberUnique: uniqueIndex('bookings_number_unique').on(table.bookingNumber),
    tripTypeValid: check('bookings_trip_type_valid', sql`${table.tripType} IN ('resort', 'package')`),
    statusValid: check('bookings_status_valid', sql`${table.status} IN ('pending', 'confirmed', 'cancelled')`),
    paymentStatusValid: check(
      'bookings_payment_status_valid',
      sql`${table.paymentStatus} IN ('unpaid', 'partially_paid', 'paid')`,
    ),
    datesOrdered: check('bookings_dates_ordered', sql`${table.travelEnd} >= ${table.travelStart}`),
    clientIdx: index('bookings_client_idx').on(table.clientId),
    statusIdx: index('bookings_status_idx').on(table.status),
    paymentStatusIdx: index('bookings_payment_status_idx').on(table.paymentStatus),
    assignedIdx: index('bookings_assigned_user_idx').on(table.assignedUserId),
    travelIdx: index('bookings_travel_idx').on(table.travelStart, table.travelEnd),
    createdAtIdx: index('bookings_created_at_idx').on(table.createdAt),
  }),
);

export const bookingPayments = pgTable(
  'booking_payments',
  {
    id: serial('id').primaryKey(),
    bookingId: integer('booking_id')
      .notNull()
      .references(() => bookings.id, { onDelete: 'cascade' }),
    amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
    invoiceId: text('invoice_id'),
    receiptKey: text('receipt_key'),
    receiptName: text('receipt_name'),
    receiptContentType: text('receipt_content_type'),
    receiptSize: integer('receipt_size'),
    note: text('note'),
    paidAt: date('paid_at').notNull(),
    recordedBy: uuid('recorded_by').references(() => users.id, { onDelete: 'set null' }),
    recordedByName: text('recorded_by_name'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    bookingIdx: index('booking_payments_booking_idx').on(table.bookingId, table.paidAt),
  }),
);

export const BOOKING_ACTIVITY_ACTIONS = [
  'created',
  'updated',
  'client_changed',
  'trip_changed',
  'status_changed',
  'payment_status_changed',
  'assigned',
  'payment_added',
  'payment_removed',
  'remark_added',
  'calendar_added',
  'calendar_removed',
  'calendar_updated',
] as const;
export type BookingActivityAction = (typeof BOOKING_ACTIVITY_ACTIONS)[number];

/** Every change to a booking; written through bookings/booking-activity.ts. */
export const bookingActivityLog = pgTable(
  'booking_activity_log',
  {
    id: serial('id').primaryKey(),
    bookingId: integer('booking_id')
      .notNull()
      .references(() => bookings.id, { onDelete: 'cascade' }),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    /** Username at write time, so deleted users still show. */
    actorName: text('actor_name'),
    action: text('action').$type<BookingActivityAction>().notNull(),
    meta: jsonb('meta').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    bookingIdx: index('booking_activity_log_booking_idx').on(
      table.bookingId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
  }),
);

export type BookingRow = typeof bookings.$inferSelect;
export type NewBookingRow = typeof bookings.$inferInsert;
export type BookingPaymentRow = typeof bookingPayments.$inferSelect;
export type NewBookingPaymentRow = typeof bookingPayments.$inferInsert;
export type BookingActivityRow = typeof bookingActivityLog.$inferSelect;
