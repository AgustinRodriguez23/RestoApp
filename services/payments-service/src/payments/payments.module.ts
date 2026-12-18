import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { GatewayModule } from '../gateway/gateway.module';
import { MessagingModule } from '../messaging/messaging.module';
import { SecurityModule } from '../security/security.module';
import { GatewayEvent } from './entities/gateway-event.entity';
import { IdempotencyKey } from './entities/idempotency-key.entity';
import { Payment } from './entities/payment.entity';
import { IdempotencyService } from './idempotency.service';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { ReservationEventsConsumer } from './reservation-events.consumer';
import { TabPayment } from '../tab-payments/entities/tab-payment.entity';
import { TabEventsConsumer } from '../tab-payments/tab-events.consumer';
import { TabPaymentsController } from '../tab-payments/tab-payments.controller';
import { TabPaymentsService } from '../tab-payments/tab-payments.service';
import { WebhooksController } from './webhooks.controller';
import { WebhooksService } from './webhooks.service';

/**
 * Las señas y el cobro de las cuentas (src/tab-payments) van en el mismo módulo porque comparten la pasarela, la
 * idempotencia y el endpoint de webhooks: separarlos en dos módulos los volvía dependientes uno del otro.
 */
@Module({
  imports: [
    SecurityModule,
    MessagingModule,
    GatewayModule,
    TypeOrmModule.forFeature([Payment, IdempotencyKey, GatewayEvent, TabPayment]),
  ],
  controllers: [PaymentsController, WebhooksController, TabPaymentsController],
  providers: [PaymentsService, IdempotencyService, WebhooksService, ReservationEventsConsumer, TabPaymentsService, TabEventsConsumer],
})
export class PaymentsModule {}
