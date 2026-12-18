import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ReservationsClient } from '../clients/reservations.client';
import { RestaurantsClient } from '../clients/restaurants.client';
import { MessagingModule } from '../messaging/messaging.module';
import { SecurityModule } from '../security/security.module';
import { TabItem } from './entities/tab-item.entity';
import { PaymentEventsConsumer } from './payment-events.consumer';
import { Tab } from './entities/tab.entity';
import { PublicTabsController, TabsController } from './tabs.controller';
import { TabsService } from './tabs.service';

@Module({
  imports: [SecurityModule, MessagingModule, TypeOrmModule.forFeature([Tab, TabItem])],
  // El público va primero: "tabs/public/:token" no tiene que caer en "tabs/:id"
  controllers: [PublicTabsController, TabsController],
  providers: [TabsService, RestaurantsClient, ReservationsClient, PaymentEventsConsumer],
})
export class TabsModule {}
