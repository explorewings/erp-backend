import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from './database.module';
import { AppController } from './app.controller';
import { UsersModule } from './users/users.module';
import { SettingsModule } from './settings/settings.module';
import { PackagesModule } from './packages/packages.module';
import { AccessModule } from './access/access.module';
import { AuthModule } from './auth/auth.module';
import { ResortsModule } from './resorts/resorts.module';
import { ClientsModule } from './clients/clients.module';
import { ClientImportsModule } from './client-imports/client-imports.module';
import { CrmModule } from './crm/crm.module';
import { CalendarModule } from './calendar/calendar.module';
import { NotificationsModule } from './notifications/notifications.module';
import { ReportsModule } from './reports/reports.module';
import { BookingsModule } from './bookings/bookings.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, cache: true }),
    DatabaseModule,
    UsersModule,
    SettingsModule,
    PackagesModule,
    AccessModule,
    AuthModule,
    ResortsModule,
    ClientsModule,
    ClientImportsModule,
    CrmModule,
    CalendarModule,
    NotificationsModule,
    ReportsModule,
    BookingsModule,
  ],
  controllers: [AppController],
})
export class AppModule {}
