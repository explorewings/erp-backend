import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { MenuAccess, MenuAccessGuard } from '../access/menu-access.guard';
import type { AuthUser } from '../auth/auth.service';
import { JwtGuard } from '../auth/guards/jwt.guard';
import { Roles, RolesGuard } from '../auth/guards/roles.guard';
import { BookingPaymentsService, RECEIPT_MAX_BYTES, type UploadedReceipt } from './booking-payments.service';
import { BookingsService } from './bookings.service';
import {
  AssignBookingDto,
  BookingStatusDto,
  CreatePaymentDto,
  ListBookingsQuery,
  LookupQuery,
  VersionDto,
} from './dto/booking-actions.dto';
import { BookingReportService } from './booking-report.service';
import { BookingReportQuery } from './dto/booking-report.dto';
import { CreateBookingDto } from './dto/create-booking.dto';
import { UpdateBookingDto } from './dto/update-booking.dto';

type AuthedRequest = { user: AuthUser };

/**
 * docs/booking-plan.md §7. Static paths (lookups, receipts) are declared
 * before `:id` so they are never parsed as a booking id.
 */
@Controller('bookings')
@UseGuards(JwtGuard, MenuAccessGuard, RolesGuard)
@MenuAccess('menu:bookings')
export class BookingsController {
  constructor(
    private readonly bookings: BookingsService,
    private readonly payments: BookingPaymentsService,
    private readonly reportService: BookingReportService,
  ) {}

  // ---------------------------------------------------------------- lookups

  @Get('lookups/resorts')
  lookupResorts(@Query() query: LookupQuery) {
    return this.bookings.lookupResorts(query);
  }

  @Get('lookups/packages')
  lookupPackages(@Query() query: LookupQuery) {
    return this.bookings.lookupPackages(query);
  }

  @Get('lookups/clients')
  lookupClients(@Query() query: LookupQuery) {
    return this.bookings.lookupClients(query);
  }

  @Get('lookups/staff')
  @Roles('superadmin', 'superuser')
  lookupStaff(@Query() query: LookupQuery) {
    return this.bookings.lookupStaff(query);
  }

  /** A short-lived signed download link for a payment's receipt. */
  /** Overall booking report (Reports → Bookings). */
  @Get('report')
  @Roles('superadmin', 'superuser')
  report(@Query() query: BookingReportQuery) {
    return this.reportService.report(query);
  }

  /** Every user, for the report's Staff filter (includes inactive and former staff). */
  @Get('report/staff')
  @Roles('superadmin', 'superuser')
  reportStaff() {
    return this.reportService.staffOptions();
  }

  /** The report's bookings as CSV: `{ filename, csv }`. */
  @Get('report/export')
  @Roles('superadmin', 'superuser')
  exportReport(@Query() query: BookingReportQuery) {
    return this.reportService.exportCsv(query);
  }

  @Get('receipts/:paymentId')
  async receipt(@Param('paymentId', ParseIntPipe) paymentId: number) {
    return { url: await this.payments.receiptUrl(paymentId) };
  }

  // --------------------------------------------------------------- bookings

  @Get()
  list(@Req() req: AuthedRequest, @Query() query: ListBookingsQuery) {
    return this.bookings.list(req.user, query);
  }

  @Post()
  @HttpCode(201)
  create(@Req() req: AuthedRequest, @Body() dto: CreateBookingDto) {
    return this.bookings.create(req.user, dto);
  }

  @Get(':id/history')
  history(@Param('id', ParseIntPipe) id: number, @Query('page') page?: string) {
    return this.bookings.history(id, Number(page) || 1);
  }

  @Get(':id')
  findOne(@Req() req: AuthedRequest, @Param('id', ParseIntPipe) id: number) {
    return this.bookings.findOne(req.user, id);
  }

  @Patch(':id')
  update(@Req() req: AuthedRequest, @Param('id', ParseIntPipe) id: number, @Body() dto: UpdateBookingDto) {
    return this.bookings.update(req.user, id, dto);
  }

  @Post(':id/status')
  @HttpCode(200)
  setStatus(@Req() req: AuthedRequest, @Param('id', ParseIntPipe) id: number, @Body() dto: BookingStatusDto) {
    return this.bookings.setStatus(req.user, id, dto);
  }

  @Post(':id/assign')
  @HttpCode(200)
  @Roles('superadmin', 'superuser')
  assign(@Req() req: AuthedRequest, @Param('id', ParseIntPipe) id: number, @Body() dto: AssignBookingDto) {
    return this.bookings.assign(req.user, id, dto);
  }

  @Delete(':id')
  remove(@Req() req: AuthedRequest, @Param('id', ParseIntPipe) id: number, @Body() dto: VersionDto) {
    return this.bookings.remove(req.user, id, dto.version);
  }

  // --------------------------------------------------------------- payments

  @Post(':id/payments')
  @HttpCode(201)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: RECEIPT_MAX_BYTES } }))
  addPayment(
    @Req() req: AuthedRequest,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreatePaymentDto,
    @UploadedFile() file?: UploadedReceipt,
  ) {
    return this.payments.add(req.user, id, dto, file);
  }

  @Delete(':id/payments/:paymentId')
  @Roles('superadmin', 'superuser')
  removePayment(
    @Req() req: AuthedRequest,
    @Param('id', ParseIntPipe) id: number,
    @Param('paymentId', ParseIntPipe) paymentId: number,
  ) {
    return this.payments.remove(req.user, id, paymentId);
  }
}
