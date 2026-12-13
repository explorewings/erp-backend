import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { bookingTripTypes, type BookingTripType } from '../../schema';
import { MONEY_PATTERN } from '../money';
import { BookingClientDto } from './booking-client.dto';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const trimOrNull = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() || null : value);

/** Every field optional; only the ones sent are changed (docs/booking-plan.md §5). */
export class UpdateBookingDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  version!: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => BookingClientDto)
  client?: BookingClientDto;

  @IsOptional()
  @IsIn(bookingTripTypes)
  tripType?: BookingTripType;

  @IsOptional()
  @IsInt()
  @Min(1)
  resortId?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  packageId?: number;

  @IsOptional()
  @Matches(DATE, { message: 'travelStart must use the YYYY-MM-DD format.' })
  travelStart?: string;

  @IsOptional()
  @Matches(DATE, { message: 'travelEnd must use the YYYY-MM-DD format.' })
  travelEnd?: string;

  /** A value sets a manual total; `null` goes back to the calculated total. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @Matches(MONEY_PATTERN, { message: 'totalAmount must be a number with at most 2 decimals.' })
  totalAmount?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  members?: number;

  /** Empty string or null clears the notes. */
  @IsOptional()
  @Transform(trimOrNull)
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(4000)
  notes?: string | null;
}
