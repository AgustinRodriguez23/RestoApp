import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EntityManager } from 'typeorm';
import { EventConsumers } from '../messaging/event-consumers.service';
import { EventEnvelope, PoisonMessageError } from '../messaging/event-envelope';
import { TabPaymentEvents, TabPaymentSucceededData } from './tab-events';
import { TabsService } from './tabs.service';

export const PAYMENTS_CONSUMER = 'tabs-service.payments';

/** Escucha los cobros de payments-service. Cada handler corre en la transacción de EventConsumers (idempotente). */
@Injectable()
export class PaymentEventsConsumer implements OnModuleInit {
  readonly queueName: string;

  constructor(
    private readonly consumers: EventConsumers,
    private readonly tabs: TabsService,
    private readonly config: ConfigService,
  ) {
    this.queueName = `${config.get<string>('RABBITMQ_QUEUE_PREFIX') ?? ''}${PAYMENTS_CONSUMER}`;
  }

  onModuleInit(): Promise<void> {
    return this.consumers.register({
      name: this.queueName,
      bindings: [TabPaymentEvents.SUCCEEDED],
      handler: (envelope, manager) => this.handle(envelope, manager),
      maxAttempts: 5,
      retryDelayMs: Number(this.config.get<string>('RABBITMQ_RETRY_DELAY_MS') ?? 5000),
    });
  }

  handle(envelope: EventEnvelope, manager: EntityManager): Promise<void> {
    if (envelope.type !== TabPaymentEvents.SUCCEEDED) throw new PoisonMessageError(`tipo de evento no soportado: ${envelope.type}`);
    return this.tabs.markPaid(manager, envelope.data as TabPaymentSucceededData);
  }
}
