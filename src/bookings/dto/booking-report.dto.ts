import { IsIn, IsOptional, Matches, ValidateIf, IsUUID } from 'class-validator';
import { bookingTripTypes } from '../../schema';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Reports → Bookings (superadmin / superuser). */
export class BookingReportQuery {
  @Matches(DATE, { message: 'from must use the YYYY-MM-DD format.' })
  from!: string;

  @Matches(DATE, { message: 'to must use the YYYY-MM-DD format.' })
  to!: string;

  /** booked = the day the booking was made (default); travel = travel start date. */
  @IsOptional()
  @IsIn(['booked', 'travel'])
  basis?: 'booked' | 'travel';

  @IsOptional()
  @IsIn(bookingTripTypes)
  tripType?: string;

  /** A staff id, or `none` for unassigned bookings. */
  @IsOptional()
  @ValidateIf((query: BookingReportQuery) => query.assignedUserId !== 'none')
  @IsUUID()
  assignedUserId?: string;
}
