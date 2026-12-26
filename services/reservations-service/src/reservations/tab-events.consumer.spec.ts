import { ConfigService } from '@nestjs/config';
import { EntityManager } from 'typeorm';
import { EventConsumers } from '../messaging/event-consumers.service';
import { createEnvelope, PoisonMessageError } from '../messaging/event-envelope';
import { ReservationStatus } from './entities/reservation-status.enum';
import { TabEventsConsumer } from './tab-events.consumer';

const RES_ID = '3f2b1c5e-8a41-4c0e-9d3a-7a1f2b6c9d10';

describe('TabEventsConsumer (tab.paid → la reserva queda como "asistió")', () => {
  let repo: { findOneBy: jest.Mock; update: jest.Mock };
  let manager: EntityManager;
  let consumer: TabEventsConsumer;

  const paid = (reservationId?: string | null) => createEnvelope('tab.paid', { tabId: 'tab-1', tableNumber: 4, reservationId });

  beforeEach(() => {
    repo = { findOneBy: jest.fn(), update: jest.fn().mockResolvedValue({ affected: 1 }) };
    manager = { getRepository: () => repo } as unknown as EntityManager;
    consumer = new TabEventsConsumer({} as EventConsumers, new ConfigService({}));
  });

  it('una reserva CONFIRMED pasa a COMPLETED, con un UPDATE condicional', async () => {
    repo.findOneBy.mockResolvedValue({ id: RES_ID, status: ReservationStatus.CONFIRMED });

    await consumer.handle(paid(RES_ID), manager);

    expect(repo.update).toHaveBeenCalledWith({ id: RES_ID, status: ReservationStatus.CONFIRMED }, { status: ReservationStatus.COMPLETED });
  });

  it.each([null, undefined])('sin reserva (%s: cuenta sin reservar o evento viejo) no toca nada', async (reservationId) => {
    await consumer.handle(paid(reservationId), manager);

    expect(repo.findOneBy).not.toHaveBeenCalled();
  });

  it.each([ReservationStatus.COMPLETED, ReservationStatus.NO_SHOW, ReservationStatus.CANCELLED])(
    'una reserva %s se deja como está (ya marcada, repetido, o lo decidió el dueño)',
    async (status) => {
      repo.findOneBy.mockResolvedValue({ id: RES_ID, status });

      await consumer.handle(paid(RES_ID), manager);

      expect(repo.update).not.toHaveBeenCalled();
    },
  );

  it('si cambió de estado en el medio, lanza para reintentar', async () => {
    repo.findOneBy.mockResolvedValue({ id: RES_ID, status: ReservationStatus.CONFIRMED });
    repo.update.mockResolvedValue({ affected: 0 });

    await expect(consumer.handle(paid(RES_ID), manager)).rejects.toThrow('se reintenta');
  });

  it('una reserva que no existe, u otro tipo de evento, va a la DLQ', async () => {
    repo.findOneBy.mockResolvedValue(null);
    await expect(consumer.handle(paid(RES_ID), manager)).rejects.toBeInstanceOf(PoisonMessageError);
    await expect(consumer.handle(createEnvelope('tab.closed', {}), manager)).rejects.toBeInstanceOf(PoisonMessageError);
  });
});
