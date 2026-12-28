import { BadRequestException, ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { DRIZZLE, DrizzleDb } from '../database.module';
import { bookingPayments, bookings } from '../schema';
import { StorageService } from '../storage/storage.service';
import { bookingAccess, bookingPermissions, canAccess, isSuper, type BookingActor } from './booking-access';
import type { BookingActivityEntry } from './booking-activity';
import { parsePlainDate, todayInBusinessZone } from './booking-dates';
import { BookingsService } from './bookings.service';
import { CreatePaymentDto } from './dto/booking-actions.dto';
import { fromPaise, normaliseMoney, paymentStatusFor, toPaise } from './money';

export type UploadedReceipt = { buffer: Buffer; originalname: string; mimetype: string; size: number };

export const RECEIPT_MAX_BYTES = 10 * 1024 * 1024;
const RECEIPT_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};
const EARLIEST_PAYMENT = '2020-01-01';

/**
 * Payments and receipts (docs/booking-plan.md §3.2, §7.2). Payments are
 * append-only; each one recomputes payment status and syncs the calendar
 * event inside the booking's row lock.
 */
@Injectable()
export class BookingPaymentsService {
  private readonly logger = new Logger(BookingPaymentsService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDb,
    private readonly bookingsService: BookingsService,
    private readonly storage: StorageService,
  ) {}

  async add(user: BookingActor, bookingId: number, dto: CreatePaymentDto, file?: UploadedReceipt) {
    const amount = normaliseMoney(dto.amount);
    if (toPaise(amount) <= 0) throw new BadRequestException('The amount must be more than zero.');
    parsePlainDate(dto.paidAt, 'Payment date');
    if (dto.paidAt > todayInBusinessZone()) throw new BadRequestException('The payment date cannot be in the future.');
    if (dto.paidAt < EARLIEST_PAYMENT) throw new BadRequestException('The payment date cannot be before 2020.');
    if (!dto.invoiceId && !file) throw new BadRequestException('Enter an invoice id or upload a receipt.');
    if (file) this.assertReceipt(file);

    // Fail fast before uploading anything.
    const [booking] = await this.db
      .select({
        bookingNumber: bookings.bookingNumber,
        status: bookings.status,
        createdBy: bookings.createdBy,
        assignedUserId: bookings.assignedUserId,
        crmDealId: bookings.crmDealId,
      })
      .from(bookings)
      .where(eq(bookings.id, bookingId))
      .limit(1);
    if (!booking || !canAccess(user, booking)) throw new NotFoundException(`Booking ${bookingId} not found.`);
    if (booking.status === 'cancelled') throw new BadRequestException('Cancelled bookings cannot take payments.');
    if (!bookingPermissions(user, booking, 0).canRecordPayment) {
      throw new ForbiddenException('Only the booking’s owner can record payments.');
    }

    let receiptKey: string | null = null;
    if (file) {
      receiptKey = `bookings/${booking.bookingNumber}/receipts/${randomUUID()}.${RECEIPT_TYPES[file.mimetype]}`;
      await this.storage.upload(receiptKey, file.buffer, file.mimetype);
    }

    try {
      await this.db.transaction(async (tx) => {
        const row = await this.bookingsService.lock(tx, bookingId);
        if (row.status === 'cancelled') throw new BadRequestException('Cancelled bookings cannot take payments.');
        if (!bookingPermissions(user, row, 0).canRecordPayment) {
          throw new ForbiddenException('Only the booking’s owner can record payments.');
        }

        const [payment] = await tx
          .insert(bookingPayments)
          .values({
            bookingId,
            amount,
            invoiceId: dto.invoiceId ?? null,
            receiptKey,
            receiptName: file ? this.safeName(file.originalname) : null,
            receiptContentType: file?.mimetype ?? null,
            receiptSize: file?.size ?? null,
            note: dto.note ?? null,
            paidAt: dto.paidAt,
            recordedBy: user.id,
            recordedByName: sql`(SELECT username FROM users WHERE id = ${user.id}::uuid)`,
          })
          .returning({ id: bookingPayments.id });

        const entries: BookingActivityEntry[] = [
          {
            bookingId,
            actorId: user.id,
            action: 'payment_added',
            meta: {
              paymentId: payment.id,
              amount,
              paidAt: dto.paidAt,
              invoiceId: dto.invoiceId ?? null,
              receiptName: file ? this.safeName(file.originalname) : null,
              note: dto.note ?? null,
            },
          },
        ];
        await this.recompute(tx, row, user.id, entries, 'payment_added');
      });
    } catch (error) {
      if (receiptKey) await this.deleteObject(receiptKey);
      throw error;
    }
    return this.bookingsService.findOne(user, bookingId);
  }

  async remove(user: BookingActor, bookingId: number, paymentId: number) {
    if (!isSuper(user)) throw new ForbiddenException('Only a superadmin can remove payments.');
    let receiptKey: string | null = null;
    await this.db.transaction(async (tx) => {
      const row = await this.bookingsService.lock(tx, bookingId);
      if (row.status === 'cancelled') throw new BadRequestException('Payments on a cancelled booking cannot be removed.');
      const [payment] = await tx
        .delete(bookingPayments)
        .where(and(eq(bookingPayments.id, paymentId), eq(bookingPayments.bookingId, bookingId)))
        .returning();
      if (!payment) throw new NotFoundException('Payment not found on this booking.');
      receiptKey = payment.receiptKey;

      const entries: BookingActivityEntry[] = [
        {
          bookingId,
          actorId: user.id,
          action: 'payment_removed',
          meta: {
            paymentId: payment.id,
            amount: payment.amount,
            paidAt: payment.paidAt,
            invoiceId: payment.invoiceId,
            receiptName: payment.receiptName,
            recordedByName: payment.recordedByName,
          },
        },
      ];
      await this.recompute(tx, row, user.id, entries, 'payment_removed');
    });

    const details = await this.bookingsService.findOne(user, bookingId);
    if (receiptKey && !(await this.deleteObject(receiptKey))) {
      return { ...details, cleanupWarning: 'The payment was removed, but its receipt could not be deleted from storage.' };
    }
    return details;
  }

  async receiptUrl(user: BookingActor, paymentId: number): Promise<string> {
    // Only for a booking the caller may see; anything else looks missing.
    const [payment] = await this.db
      .select({ key: bookingPayments.receiptKey, name: bookingPayments.receiptName })
      .from(bookingPayments)
      .innerJoin(bookings, eq(bookings.id, bookingPayments.bookingId))
      .where(and(eq(bookingPayments.id, paymentId), bookingAccess(user)))
      .limit(1);
    if (!payment?.key) throw new NotFoundException('Receipt not found.');
    return this.storage.signDownloadUrl(payment.key, payment.name ?? 'receipt');
  }

  /** Payment status + calendar + History for a payment change, under the row lock. */
  private async recompute(
    tx: Parameters<Parameters<DrizzleDb['transaction']>[0]>[0],
    row: Awaited<ReturnType<BookingsService['lock']>>,
    actorId: string,
    entries: BookingActivityEntry[],
    cause: 'payment_added' | 'payment_removed',
  ) {
    const paidPaise = await this.bookingsService.paidPaise(tx, row.id);
    const paymentStatus = paymentStatusFor(paidPaise, toPaise(row.totalAmount));
    if (paymentStatus !== row.paymentStatus) {
      entries.push(this.bookingsService.paymentStatusEntry(row.id, actorId, row.paymentStatus, paymentStatus, cause));
    }
    const first = entries[0];
    if (first) first.meta = { ...first.meta, paidTotal: fromPaise(paidPaise), totalAmount: row.totalAmount };
    await this.bookingsService.write(tx, row, { paymentStatus });
    await this.bookingsService.finish(
      tx,
      row.id,
      actorId,
      entries,
      cause === 'payment_added' ? 'payment_recorded' : 'payment_removed',
    );
  }

  private assertReceipt(file: UploadedReceipt) {
    if (!RECEIPT_TYPES[file.mimetype]) {
      throw new BadRequestException('Receipts must be PNG, JPEG, WebP or PDF files.');
    }
    if (file.size > RECEIPT_MAX_BYTES) {
      throw new BadRequestException('Receipts can be at most 10 MB.');
    }
  }

  private safeName(name: string): string {
    return name.replace(/[\\/\r\n"]/g, '_').slice(0, 200) || 'receipt';
  }

  private async deleteObject(key: string): Promise<boolean> {
    try {
      await this.storage.delete(this.storage.getBucket(), key);
      return true;
    } catch (error) {
      this.logger.warn(`Could not delete receipt ${key}: ${(error as Error).message}`);
      return false;
    }
  }
}
