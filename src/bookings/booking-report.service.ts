import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { DRIZZLE, DrizzleDb } from '../database.module';
import { BOOKINGS_TIMEZONE, parsePlainDate } from './booking-dates';
import { BookingReportQuery } from './dto/booking-report.dto';

const MAX_RANGE_DAYS = 3 * 366;
const EXPORT_LIMIT = 20_000;

type Money = string;
type Row = Record<string, unknown>;

/** Postgres numeric sums come back as strings; keep them exact, 2 decimals. */
const money = (value: unknown): Money => Number(value ?? 0).toFixed(2);
const int = (value: unknown) => Number(value ?? 0);

/**
 * Overall booking report for superadmin / superuser (Reports → Bookings).
 *
 * The period applies to the booking date (created, in the business timezone)
 * or to the travel start date, as chosen. "Booked" and "outstanding" leave
 * cancelled bookings out; money already received on cancelled bookings is
 * reported on its own line, because it may have to be refunded.
 * "Received in the period" is cash basis: payments whose paid date falls in the
 * period, whatever the booking's own date.
 */
@Injectable()
export class BookingReportService {
  constructor(@Inject(DRIZZLE) private readonly db: DrizzleDb) {}

  private range(query: BookingReportQuery) {
    parsePlainDate(query.from, 'from');
    parsePlainDate(query.to, 'to');
    if (query.to < query.from) throw new BadRequestException('The end date must be on or after the start date.');
    const days = (Date.parse(query.to) - Date.parse(query.from)) / 86_400_000;
    if (days > MAX_RANGE_DAYS) throw new BadRequestException('Pick a period of at most 3 years.');
    return { from: query.from, to: query.to, basis: query.basis ?? 'booked' };
  }

  /** The booking's date for the chosen basis, as a plain date. */
  private basisDate(basis: string): SQL {
    return basis === 'travel'
      ? sql`b.travel_start`
      : sql`(b.created_at AT TIME ZONE ${BOOKINGS_TIMEZONE})::date`;
  }

  /** Filters other than the period (shared by the booking and payment queries). */
  private filters(query: BookingReportQuery): SQL {
    const parts: SQL[] = [sql`TRUE`];
    if (query.tripType) parts.push(sql`b.trip_type = ${query.tripType}`);
    if (query.assignedUserId === 'none') parts.push(sql`b.assigned_user_id IS NULL`);
    else if (query.assignedUserId) parts.push(sql`b.assigned_user_id = ${query.assignedUserId}::uuid`);
    return sql.join(parts, sql` AND `);
  }

  private async rows(query: SQL): Promise<Row[]> {
    const result = await this.db.execute<Row>(query);
    return result.rows;
  }

  async report(query: BookingReportQuery) {
    const { from, to, basis } = this.range(query);
    const day = this.basisDate(basis);
    const scoped = sql`
      WITH scoped AS (
        SELECT b.*, COALESCE(p.paid, 0) AS paid
        FROM bookings b
        LEFT JOIN (SELECT booking_id, SUM(amount) AS paid FROM booking_payments GROUP BY booking_id) p
          ON p.booking_id = b.id
        WHERE ${day} BETWEEN ${from}::date AND ${to}::date AND ${this.filters(query)}
      )`;
    const live = sql`status <> 'cancelled'`;

    const [[totals], byStatus, byPayment, byMonth, byStaff, byTrip, [cash]] = await Promise.all([
      this.rows(sql`${scoped}
        SELECT
          count(*) AS bookings,
          count(*) FILTER (WHERE ${live}) AS live_bookings,
          COALESCE(SUM(total_amount) FILTER (WHERE ${live}), 0) AS booked,
          COALESCE(SUM(paid) FILTER (WHERE ${live}), 0) AS received,
          COALESCE(SUM(GREATEST(total_amount - paid, 0)) FILTER (WHERE ${live}), 0) AS outstanding,
          count(*) FILTER (WHERE status = 'cancelled') AS cancelled,
          COALESCE(SUM(total_amount) FILTER (WHERE status = 'cancelled'), 0) AS cancelled_value,
          COALESCE(SUM(paid) FILTER (WHERE status = 'cancelled'), 0) AS paid_on_cancelled,
          COALESCE(SUM(members) FILTER (WHERE ${live}), 0) AS travellers,
          COALESCE(SUM(nights) FILTER (WHERE ${live}), 0) AS nights
        FROM scoped`),
      this.rows(sql`${scoped}
        SELECT status AS key, count(*) AS bookings, COALESCE(SUM(total_amount), 0) AS value, COALESCE(SUM(paid), 0) AS received
        FROM scoped GROUP BY status`),
      this.rows(sql`${scoped}
        SELECT payment_status AS key, count(*) AS bookings, COALESCE(SUM(total_amount), 0) AS value,
               COALESCE(SUM(paid), 0) AS received, COALESCE(SUM(GREATEST(total_amount - paid, 0)), 0) AS outstanding
        FROM scoped WHERE ${live} GROUP BY payment_status`),
      this.rows(sql`${scoped}
        SELECT to_char(date_trunc('month', ${basis === 'travel' ? sql`travel_start` : sql`(created_at AT TIME ZONE ${BOOKINGS_TIMEZONE})`}), 'YYYY-MM') AS month,
               count(*) FILTER (WHERE ${live}) AS bookings,
               count(*) FILTER (WHERE status = 'cancelled') AS cancelled,
               COALESCE(SUM(total_amount) FILTER (WHERE ${live}), 0) AS booked,
               COALESCE(SUM(paid) FILTER (WHERE ${live}), 0) AS received
        FROM scoped GROUP BY 1 ORDER BY 1`),
      this.rows(sql`${scoped}
        SELECT s.assigned_user_id AS user_id, u.username,
               count(*) FILTER (WHERE s.${live}) AS bookings,
               count(*) FILTER (WHERE s.status = 'confirmed') AS confirmed,
               count(*) FILTER (WHERE s.status = 'cancelled') AS cancelled,
               COALESCE(SUM(s.total_amount) FILTER (WHERE s.${live}), 0) AS booked,
               COALESCE(SUM(s.paid) FILTER (WHERE s.${live}), 0) AS received,
               COALESCE(SUM(GREATEST(s.total_amount - s.paid, 0)) FILTER (WHERE s.${live}), 0) AS outstanding
        FROM scoped s LEFT JOIN users u ON u.id = s.assigned_user_id
        GROUP BY s.assigned_user_id, u.username
        ORDER BY booked DESC, bookings DESC`),
      this.rows(sql`${scoped}
        SELECT trip_type, trip_title, count(*) AS bookings,
               COALESCE(SUM(members), 0) AS travellers,
               COALESCE(SUM(total_amount), 0) AS booked,
               COALESCE(SUM(paid), 0) AS received
        FROM scoped WHERE ${live}
        GROUP BY trip_type, trip_title
        ORDER BY booked DESC, bookings DESC
        LIMIT 15`),
      this.rows(sql`
        SELECT count(*) AS payments, COALESCE(SUM(bp.amount), 0) AS amount
        FROM booking_payments bp JOIN bookings b ON b.id = bp.booking_id
        WHERE bp.paid_at BETWEEN ${from}::date AND ${to}::date AND ${this.filters(query)}`),
    ]);

    return {
      period: { from, to, basis },
      totals: {
        bookings: int(totals.bookings),
        liveBookings: int(totals.live_bookings),
        booked: money(totals.booked),
        received: money(totals.received),
        outstanding: money(totals.outstanding),
        cancelled: int(totals.cancelled),
        cancelledValue: money(totals.cancelled_value),
        paidOnCancelled: money(totals.paid_on_cancelled),
        travellers: int(totals.travellers),
        nights: int(totals.nights),
        receivedInPeriod: money(cash.amount),
        paymentsInPeriod: int(cash.payments),
      },
      byStatus: byStatus.map((r) => ({
        status: r.key as string,
        bookings: int(r.bookings),
        value: money(r.value),
        received: money(r.received),
      })),
      byPaymentStatus: byPayment.map((r) => ({
        paymentStatus: r.key as string,
        bookings: int(r.bookings),
        value: money(r.value),
        received: money(r.received),
        outstanding: money(r.outstanding),
      })),
      byMonth: byMonth.map((r) => ({
        month: r.month as string,
        bookings: int(r.bookings),
        cancelled: int(r.cancelled),
        booked: money(r.booked),
        received: money(r.received),
      })),
      byStaff: byStaff.map((r) => ({
        user: r.user_id ? { id: r.user_id as string, username: (r.username as string | null) ?? 'Deleted user' } : null,
        bookings: int(r.bookings),
        confirmed: int(r.confirmed),
        cancelled: int(r.cancelled),
        booked: money(r.booked),
        received: money(r.received),
        outstanding: money(r.outstanding),
      })),
      topTrips: byTrip.map((r) => ({
        tripType: r.trip_type as string,
        tripTitle: r.trip_title as string,
        bookings: int(r.bookings),
        travellers: int(r.travellers),
        booked: money(r.booked),
        received: money(r.received),
      })),
    };
  }

  /**
   * Everyone the report can be filtered by: every user, whatever their role,
   * menu access or status, so bookings of staff who lost access or left can
   * still be looked at. Active users first, then by name.
   */
  async staffOptions() {
    const rows = await this.rows(sql`
      SELECT u.id, u.username, u.role, u.status,
             (SELECT count(*) FROM bookings b WHERE b.assigned_user_id = u.id) AS bookings
      FROM users u
      ORDER BY (u.status = 'active') DESC, lower(u.username)`);
    return rows.map((r) => ({
      id: r.id as string,
      username: r.username as string,
      role: r.role as string,
      active: r.status === 'active',
      bookings: int(r.bookings),
    }));
  }

  /** Every booking in the report's period, one CSV row each. */
  async exportCsv(query: BookingReportQuery): Promise<{ filename: string; csv: string }> {
    const { from, to, basis } = this.range(query);
    const rows = await this.rows(sql`
      SELECT b.booking_number, to_char(b.created_at AT TIME ZONE ${BOOKINGS_TIMEZONE}, 'YYYY-MM-DD') AS booked_on,
             c.name AS client, c.phone_number AS phone, c.email,
             b.trip_type, b.trip_title, b.travel_start, b.travel_end, b.nights, b.members,
             b.status, b.payment_status, b.total_amount,
             COALESCE(p.paid, 0) AS paid,
             CASE WHEN b.status = 'cancelled' THEN 0 ELSE GREATEST(b.total_amount - COALESCE(p.paid, 0), 0) END AS balance,
             u.username AS assigned_to, cr.username AS created_by, b.cancel_reason
      FROM bookings b
      JOIN clients c ON c.id = b.client_id
      LEFT JOIN users u ON u.id = b.assigned_user_id
      LEFT JOIN users cr ON cr.id = b.created_by
      LEFT JOIN (SELECT booking_id, SUM(amount) AS paid FROM booking_payments GROUP BY booking_id) p ON p.booking_id = b.id
      WHERE ${this.basisDate(basis)} BETWEEN ${from}::date AND ${to}::date AND ${this.filters(query)}
      ORDER BY b.created_at, b.id
      LIMIT ${EXPORT_LIMIT}`);

    const header = [
      'Booking number', 'Booked on', 'Client', 'Phone', 'Email', 'Trip type', 'Trip', 'Travel start', 'Travel end',
      'Nights', 'Members', 'Status', 'Payment status', 'Total', 'Paid', 'Balance', 'Assigned to', 'Created by',
      'Cancel reason',
    ];
    const keys = [
      'booking_number', 'booked_on', 'client', 'phone', 'email', 'trip_type', 'trip_title', 'travel_start',
      'travel_end', 'nights', 'members', 'status', 'payment_status', 'total_amount', 'paid', 'balance',
      'assigned_to', 'created_by', 'cancel_reason',
    ];
    const moneyKeys = new Set(['total_amount', 'paid', 'balance']);
    const cell = (value: unknown) => {
      let text = value === null || value === undefined ? '' : String(value);
      // Spreadsheet formula injection: a leading = + - @ is read as a formula.
      if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
      return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const lines = [header.map(cell).join(',')];
    for (const row of rows) {
      lines.push(keys.map((key) => (moneyKeys.has(key) ? money(row[key]) : cell(row[key]))).join(','));
    }
    return { filename: `bookings-${basis}-${from}-to-${to}.csv`, csv: `﻿${lines.join('\r\n')}\r\n` };
  }
}
