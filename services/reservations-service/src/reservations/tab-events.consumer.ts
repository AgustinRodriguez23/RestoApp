import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EntityManager } from 'typeorm';
import { EventConsumers } from '../messaging/event-consumers.service';
import { EventEnvelope, PoisonMessageError } from '../messaging/event-envelope';
import { Reservation } from './entities/reservation.entity';
import { ReservationStatus } from './entities/reservation-status.enum';
import { TabEvents, TabPaidData } from './reservation-events';

export const TABS_CONSUMER = 'reservations-service.tabs';

/**
 * Cuando se paga la cuenta de una mesa abierta con una reserva, el cliente vino: la reserva pasa a COMPLETED
 * ("asistió") sin que el dueño tenga que marcarla a mano.
 *
 * Se marca al pagar y no al abrir la cuenta: si el dueño la abre con la reserva equivocada y la anula, no queda
 * nada mal marcado (COMPLETED no tiene vuelta atrás). Una cola propia y no la de los pagos: si algo falla con
 * las cuentas, sus reintentos no frenan la confirmación de las señas.
 */
@Injectable()
export class TabEventsConsumer implements OnModuleInit {
  private readonly logger = new Logger(TabEventsConsumer.name);

  /** Nombre de la cola. RABBITMQ_QUEUE_PREFIX permite aislar entornos que comparten broker (ej: tests). */
  readonly queueName: string;

  constructor(
    private readonly consumers: EventConsumers,
    private readonly config: ConfigService,
  ) {
    this.queueName = `${config.get<string>('RABBITMQ_QUEUE_PREFIX') ?? ''}${TABS_CONSUMER}`;
  }

  onModuleInit(): Promise<void> {
    return this.consumers.register({
      name: this.queueName,
      bindings: [TabEvents.PAID],
      handler: (envelope, manager) => this.handle(envelope, manager),
      maxAttempts: 5,
      retryDelayMs: Number(this.config.get<string>('RABBITMQ_RETRY_DELAY_MS') ?? 5000),
    });
  }

  async handle(envelope: EventEnvelope, manager: EntityManager): Promise<void> {
    if (envelope.type !== TabEvents.PAID) throw new PoisonMessageError(`tipo de evento no soportado: ${envelope.type}`);
    const data = envelope.data as TabPaidData;
    if (!data.reservationId) return; // cuenta sin reserva: no hay nada que marcar

    const repo = manager.getRepository(Reservation);
    const reservation = await repo.findOneBy({ id: data.reservationId });
    if (!reservation) throw new PoisonMessageError(`la reserva ${data.reservationId} no existe`);

    // Ya marcada (a mano, o es un evento repetido), o el dueño la marcó "no vino" o la canceló: se respeta lo que hay.
    // A diferencia de marcarla a mano, no se pide que haya empezado: si pagó la cuenta, estuvo.
    if (reservation.status !== ReservationStatus.CONFIRMED) {
      if (reservation.status !== ReservationStatus.COMPLETED) {
        this.logger.warn(`La cuenta ${data.tabId} se pagó pero la reserva ${reservation.id} está ${reservation.status}: no se cambia`);
      }
      return;
    }

    const result = await repo.update({ id: reservation.id, status: ReservationStatus.CONFIRMED }, { status: ReservationStatus.COMPLETED });
    if (!result.affected) throw new Error('la reserva cambió de estado mientras se marcaba; se reintenta');
    this.logger.log(`Reserva ${reservation.id} marcada como asistió: se pagó la cuenta ${data.tabId}`);
  }
}
