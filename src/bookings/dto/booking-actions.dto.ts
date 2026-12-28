import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { bookingPaymentStatuses, bookingStatuses, bookingTripTypes } from '../../schema';
import { MONEY_PATTERN } from '../money';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const trimOrUndefined = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() || undefined : value;
const asArray = ({ value }: { value: unknown }) =>
  value === undefined ? undefined : Array.isArray(value) ? value : String(value).split(',').filter(Boolean);

export class VersionDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  version!: number;
}

export class BookingStatusDto extends VersionDto {
  @IsIn(['confirm', 'cancel'])
  action!: 'confirm' | 'cancel';

  @Transform(trim)
  @ValidateIf((dto: BookingStatusDto) => dto.action === 'cancel')
  @IsString()
  @MinLength(1, { message: 'Give a reason for cancelling.' })
  @MaxLength(1000)
  reason?: string;
}

export class AssignBookingDto extends VersionDto {
  /** null unassigns. */
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  assignedUserId!: string | null;
}

/** multipart/form-data fields; every value arrives as text. */
export class CreatePaymentDto {
  @Transform(trim)
  @Matches(MONEY_PATTERN, { message: 'Amount must be a number with at most 2 decimals.' })
  amount!: string;

  @Matches(DATE, { message: 'paidAt must use the YYYY-MM-DD format.' })
  paidAt!: string;

  @Transform(trimOrUndefined)
  @IsOptional()
  @IsString()
  @MaxLength(200)
  invoiceId?: string;

  @Transform(trimOrUndefined)
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class BookingHistoryQuery {
  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @IsIn(['all', 'payments', 'updates'])
  filter?: 'all' | 'payments' | 'updates';
}

export class AddBookingRemarkDto {
  @Transform(trim)
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  remark!: string;
}

export class ListBookingsQuery {
  @Transform(trimOrUndefined)
  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  @Transform(asArray)
  @IsOptional()
  @IsArray()
  @IsIn(bookingStatuses, { each: true })
  status?: string[];

  @Transform(asArray)
  @IsOptional()
  @IsArray()
  @IsIn(bookingPaymentStatuses, { each: true })
  paymentStatus?: string[];

  @IsOptional()
  @IsIn(bookingTripTypes)
  tripType?: string;

  @IsOptional()
  @IsUUID()
  assignedUserId?: string;

  /** Bookings created from this CRM deal. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  crmDealId?: number;

  @IsOptional()
  @Matches(DATE)
  travelFrom?: string;

  @IsOptional()
  @Matches(DATE)
  travelTo?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsIn(['created_at', 'travel_start', 'booking_number'])
  sort?: 'created_at' | 'travel_start' | 'booking_number';
}

export class LookupQuery {
  @Transform(trimOrUndefined)
  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  limit?: number;
}

export class BookingDealsLookupQuery extends LookupQuery {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  pipelineId!: number;
}

/** New-client check in the booking form: phone and/or email. */
export class BookingClientContactQuery {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  pipelineId!: number;

  @Transform(trimOrUndefined)
  @IsOptional()
  @IsString()
  @MinLength(7)
  @MaxLength(40)
  phoneNumber?: string;

  @Transform(trimOrUndefined)
  @IsOptional()
  @IsString()
  @MaxLength(320)
  email?: string;
}
