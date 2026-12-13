import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { bookingTripTypes, type BookingTripType } from '../../schema';
import { MONEY_PATTERN } from '../money';
import { BookingClientDto } from './booking-client.dto';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const trimOrUndefined = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() || undefined : value;

export class CreateBookingDto {
  @ValidateNested()
  @Type(() => BookingClientDto)
  client!: BookingClientDto;

  @IsIn(bookingTripTypes)
  tripType!: BookingTripType;

  @IsOptional()
  @IsInt()
  @Min(1)
  resortId?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  packageId?: number;

  @Matches(DATE, { message: 'travelStart must use the YYYY-MM-DD format.' })
  travelStart!: string;

  @Matches(DATE, { message: 'travelEnd must use the YYYY-MM-DD format.' })
  travelEnd!: string;

  /** Resort: overrides price × nights. Package: defaults to the package price. */
  @IsOptional()
  @IsString()
  @Matches(MONEY_PATTERN, { message: 'totalAmount must be a number with at most 2 decimals.' })
  totalAmount?: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  members!: number;

  @Transform(trimOrUndefined)
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  notes?: string;

  /** Superadmin / superuser only. */
  @IsOptional()
  @IsUUID()
  assignedUserId?: string;

  /** The CRM deal this booking is created from; the client must be the deal's client. */
  @IsOptional()
  @IsInt()
  @Min(1)
  crmDealId?: number;

  /** Create directly as Confirmed. */
  @IsOptional()
  @IsBoolean()
  confirm?: boolean;
}
