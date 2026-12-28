import { Transform } from 'class-transformer';
import { IsEmail, IsIn, IsInt, IsObject, IsOptional, IsString, MaxLength, Min } from 'class-validator';

const trimOrUndefined = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() || undefined : value;

/**
 * The booking's client: an existing `clients` row, or a new one created in the
 * same transaction as the booking (docs/booking-plan.md §8).
 */
export class BookingClientDto {
  @IsIn(['existing', 'new'])
  mode!: 'existing' | 'new';

  /** mode = existing */
  @IsOptional()
  @IsInt()
  @Min(1)
  clientId?: number;

  /** mode = new — same fields and limits as CreateClientDto. */
  @Transform(trimOrUndefined)
  @IsOptional()
  @IsString()
  @MaxLength(200)
  name?: string;

  @Transform(trimOrUndefined)
  @IsOptional()
  @IsEmail()
  @MaxLength(320)
  email?: string;

  @Transform(trimOrUndefined)
  @IsOptional()
  @IsString()
  @MaxLength(40)
  phoneNumber?: string;

  @IsOptional()
  @IsObject()
  customFields?: Record<string, string>;

  /**
   * mode = new: the existing client the form's contact check showed (null when
   * it showed none). Creating refuses if the contact now resolves differently.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  matchedClientId?: number | null;
}
