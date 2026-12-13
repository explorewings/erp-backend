import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { AccessModule } from '../access/access.module';
import { RolesGuard } from '../auth/guards/roles.guard';
import { ClientsModule } from '../clients/clients.module';
import { CrmModule } from '../crm/crm.module';
import { StorageModule } from '../storage/storage.module';
import { BookingCalendarService } from './booking-calendar.service';
import { BookingPaymentsService } from './booking-payments.service';
import { BookingReportService } from './booking-report.service';
import { BookingsController } from './bookings.controller';
import { BookingsService } from './bookings.service';

@Module({
  controllers: [BookingsController],
  providers: [RolesGuard, BookingsService, BookingPaymentsService, BookingCalendarService, BookingReportService],
  imports: [
    AccessModule,
    ClientsModule,
    CrmModule,
    StorageModule,
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('JWT_SECRET') ?? 'dev-insecure-secret-change-me',
      }),
    }),
  ],
})
export class BookingsModule {}
