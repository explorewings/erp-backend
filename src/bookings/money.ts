import { BadRequestException } from '@nestjs/common';
import type { BookingPaymentStatus } from '../schema';

/**
 * Money helpers. Amounts travel as decimal strings ("25000.00") and are
 * compared as whole paise, so no float rounding ever decides a status.
 * numeric(12,2) tops out below 1e12 paise, well inside Number's safe range.
 */

export const MONEY_PATTERN = /^\d{1,10}(\.\d{1,2})?$/;

export function toPaise(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  const text = typeof value === 'number' ? value.toFixed(2) : value.trim();
  if (!MONEY_PATTERN.test(text)) throw new BadRequestException(`Invalid amount: ${text}`);
  const [whole, fraction = ''] = text.split('.');
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
}

export function fromPaise(paise: number): string {
  const whole = Math.floor(paise / 100);
  const fraction = String(paise % 100).padStart(2, '0');
  return `${whole}.${fraction}`;
}

/** Normalises any accepted money input to the 2-decimal string the DB returns. */
export function normaliseMoney(value: string | number): string {
  return fromPaise(toPaise(value));
}

/**
 * docs/booking-plan.md §3.1: nothing paid is unpaid; anything short of the
 * total is partially paid; reaching (or passing) the total is paid.
 */
export function paymentStatusFor(paidPaise: number, totalPaise: number): BookingPaymentStatus {
  if (paidPaise <= 0) return 'unpaid';
  if (paidPaise < totalPaise) return 'partially_paid';
  return 'paid';
}

/** "₹25,000.00" for messages and history text. */
export function formatInr(value: string | number): string {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(toPaise(value) / 100);
}
