import { BadRequestException } from '@nestjs/common';
import { REPORTS_TIMEZONE, zonedNow } from '../reports/report-time';

/** Bookings use the same business timezone as Reports (IST unless configured). */
export const BOOKINGS_TIMEZONE = REPORTS_TIMEZONE;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

/** `YYYY-MM-DD` → UTC midnight, rejecting impossible dates such as 2026-02-31. */
export function parsePlainDate(value: string, label: string): Date {
  if (!DATE_PATTERN.test(value)) throw new BadRequestException(`${label} must use the YYYY-MM-DD format.`);
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new BadRequestException(`${label} is not a real date.`);
  }
  return date;
}

/** Nights between two plain dates, at least 1 (a same-day trip counts as one). */
export function nightsBetween(start: string, end: string): number {
  const days = Math.round((parsePlainDate(end, 'Travel end').getTime() - parsePlainDate(start, 'Travel start').getTime()) / DAY_MS);
  return Math.max(1, days);
}

export function todayInBusinessZone(now = new Date()): string {
  return zonedNow(now).date;
}

export function businessYear(now = new Date()): string {
  return todayInBusinessZone(now).slice(0, 4);
}

/** UTC offset of the business timezone at a given instant, e.g. "+05:30". */
function offsetFor(date: Date): string {
  const part = new Intl.DateTimeFormat('en-US', { timeZone: BOOKINGS_TIMEZONE, timeZoneName: 'longOffset' })
    .formatToParts(date)
    .find((item) => item.type === 'timeZoneName')?.value;
  const match = part?.match(/GMT([+-]\d{2}:\d{2})/);
  return match ? match[1] : '+00:00';
}

/** Start of a plain date in the business timezone. */
export function startOfBusinessDay(value: string): Date {
  const probe = new Date(`${value}T12:00:00Z`);
  return new Date(`${value}T00:00:00${offsetFor(probe)}`);
}

/** Last second of a plain date in the business timezone. */
export function endOfBusinessDay(value: string): Date {
  const probe = new Date(`${value}T12:00:00Z`);
  return new Date(`${value}T23:59:59${offsetFor(probe)}`);
}
