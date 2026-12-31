import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthModule } from './auth/auth.module';
import { HealthController } from './health/health.controller';
import { NotificationsModule } from './notifications/notifications.module';
import { OwnerModule } from './owner/owner.module';
import { OwnerRequestsModule } from './owner-requests/owner-requests.module';
import { OverviewModule } from './overview/overview.module';
import { PaymentsModule } from './payments/payments.module';
import { ReservationsModule } from './reservations/reservations.module';
import { RestaurantsModule } from './restaurants/restaurants.module';
import { TabsModule } from './tabs/tabs.module';
import { UpstreamModule } from './upstream/upstream.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: ['.env', '../../.env'] }),
    UpstreamModule,
    AuthModule,
    RestaurantsModule,
    ReservationsModule,
    OverviewModule,
    OwnerModule,
    OwnerRequestsModule,
    NotificationsModule,
    TabsModule,
    PaymentsModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
