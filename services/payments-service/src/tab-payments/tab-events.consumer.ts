import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EntityManager } from 'typeorm';
import { TabCancelledData, TabClosedData, TabEvents } from '../events/tab-events';
import { EventConsumers } from '../messaging/event-consumers.service';
import { EventEnvelope, PoisonMessageError } from '../messaging/event-envelope';
import { TabPaymentsService } from './tab-payments.service';

export const TAB_CONSUMER = 'payments-service.tabs';

/**
 * Reacciona a las cuentas de tabs-service. Cola propia (no la de reservas): cada origen tiene sus reintentos y su
 * DLQ, y un evento roto de un lado no frena al otro. Cada handler corre en la transacción de EventConsumers.
 */
@Injectable()
export class TabEventsConsumer implements OnModuleInit {
  readonly queueName: string;

  constructor(
    private readonly consumers: EventConsumers,
    private readonly tabPayments: TabPaymentsService,
    private readonly config: ConfigService,
  ) {
    this.queueName = `${config.get<string>('RABBITMQ_QUEUE_PREFIX') ?? ''}${TAB_CONSUMER}`;
  }

  onModuleInit(): Promise<void> {
    return this.consumers.register({
      name: this.queueName,
      bindings: [TabEvents.CLOSED, TabEvents.CANCELLED],
      handler: (envelope, manager) => this.handle(envelope, manager),
      maxAttempts: 5,
      retryDelayMs: Number(this.config.get<string>('RABBITMQ_RETRY_DELAY_MS') ?? 5000),
    });
  }

  handle(envelope: EventEnvelope, manager: EntityManager): Promise<void> {
    switch (envelope.type) {
      case TabEvents.CLOSED:
        return this.tabPayments.createForTab(manager, envelope.data as TabClosedData);
      case TabEvents.CANCELLED:
        return this.tabPayments.cancelForTab(manager, envelope.data as TabCancelledData);
      default:
        throw new PoisonMessageError(`tipo de evento no soportado: ${envelope.type}`);
    }
  }
}
