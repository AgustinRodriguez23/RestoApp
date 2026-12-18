import { ConfigService } from '@nestjs/config';
import { EventConsumers } from '../messaging/event-consumers.service';
import { EventEnvelope, PoisonMessageError } from '../messaging/event-envelope';
import { NotificationEventsConsumer } from './notification-events.consumer';
import { NotificationsService } from './notifications.service';

const envelope = (type: string, data: Record<string, unknown>): EventEnvelope => ({
  id: 'evt-1',
  type,
  occurredAt: '2026-10-20T12:00:00.000Z',
  correlationId: 'corr-1',
  data,
});
const data = { reservationId: 'res-1', customerId: 'cust-1', restaurantId: 'rest-1', restaurantName: 'La Parrilla' };

describe('NotificationEventsConsumer', () => {
  const notifications = { createFromEvent: jest.fn() };
  const consumers = { register: jest.fn() };
  const config = (values: Record<string, string> = {}) => ({ get: (key: string) => values[key] }) as unknown as ConfigService;
  const build = (values?: Record<string, string>) =>
    new NotificationEventsConsumer(
      consumers as unknown as EventConsumers,
      notifications as unknown as NotificationsService,
      config(values),
    );

  beforeEach(() => jest.resetAllMocks());

  it('un evento nuevo crea la notificación con el id del evento como clave de idempotencia', async () => {
    notifications.createFromEvent.mockResolvedValue('created');
    await expect(build().handle(envelope('reservation.confirmed', data))).resolves.toBe('processed');
    expect(notifications.createFromEvent).toHaveBeenCalledWith(
      'evt-1',
      expect.objectContaining({ userId: 'cust-1', type: 'RESERVATION_CONFIRMED' }),
    );
  });

  describe('un evento que avisa a dos personas (cliente y dueño)', () => {
    const withOwner = { ...data, ownerId: 'owner-1', customerName: 'Ana Pérez' };

    it('guarda los dos, cada uno con su clave', async () => {
      notifications.createFromEvent.mockResolvedValue('created');
      await expect(build().handle(envelope('reservation.confirmed', withOwner))).resolves.toBe('processed');
      expect(notifications.createFromEvent.mock.calls.map(([key, draft]) => [key, draft.userId])).toEqual([
        ['evt-1', 'cust-1'],
        ['evt-1:owner', 'owner-1'],
      ]);
    });

    it('reintentado después de guardar solo el primero: completa el que faltaba y cuenta como procesado', async () => {
      notifications.createFromEvent.mockResolvedValueOnce('duplicate').mockResolvedValueOnce('created');
      await expect(build().handle(envelope('reservation.confirmed', withOwner))).resolves.toBe('processed');
    });

    it('si los dos ya estaban, es un duplicado', async () => {
      notifications.createFromEvent.mockResolvedValue('duplicate');
      await expect(build().handle(envelope('reservation.confirmed', withOwner))).resolves.toBe('duplicate');
    });

    it('si falla el segundo, el error se propaga para que el mensaje se reintente', async () => {
      notifications.createFromEvent.mockResolvedValueOnce('created').mockRejectedValueOnce(new Error('mongo caído'));
      await expect(build().handle(envelope('reservation.confirmed', withOwner))).rejects.toThrow('mongo caído');
    });
  });

  it('el aviso de una solicitud aprobada se guarda sin reserva ni restaurante', async () => {
    notifications.createFromEvent.mockResolvedValue('created');
    await build().handle(envelope('owner-request.approved', { requestId: 'req-1', userId: 'user-1', restaurantName: 'La Esquina' }));
    const draft = notifications.createFromEvent.mock.calls[0][1];
    expect(draft).toMatchObject({ userId: 'user-1', type: 'OWNER_REQUEST_APPROVED' });
    expect(draft).not.toHaveProperty('reservationId');
  });

  it('un evento ya procesado se informa como duplicado', async () => {
    notifications.createFromEvent.mockResolvedValue('duplicate');
    await expect(build().handle(envelope('reservation.confirmed', data))).resolves.toBe('duplicate');
  });

  it('si no hay nada que avisar (canceló el propio cliente), no toca la base y se da por procesado', async () => {
    await expect(build().handle(envelope('reservation.cancelled', { ...data, reason: 'CANCELLED_BY_CUSTOMER' }))).resolves.toBe('processed');
    expect(notifications.createFromEvent).not.toHaveBeenCalled();
  });

  it('un evento irrecuperable propaga el PoisonMessageError (va a la DLQ) sin escribir', async () => {
    await expect(build().handle(envelope('reservation.confirmed', { reservationId: 'res-1' }))).rejects.toBeInstanceOf(PoisonMessageError);
    expect(notifications.createFromEvent).not.toHaveBeenCalled();
  });

  it('un fallo de la base se propaga: el mensaje se reintenta', async () => {
    notifications.createFromEvent.mockRejectedValue(new Error('mongo caído'));
    await expect(build().handle(envelope('reservation.confirmed', data))).rejects.toThrow('mongo caído');
  });

  describe('registro del consumidor', () => {
    it('escucha confirmada, cancelada, vencida y la seña devuelta, y NINGÚN otro evento (por ejemplo, no reservation.created)', async () => {
      await build().onModuleInit();
      const def = consumers.register.mock.calls[0][0];
      expect(def.bindings.sort()).toEqual(['payment.refunded', 'reservation.cancelled', 'reservation.confirmed', 'reservation.expired']);
      expect(def.maxAttempts).toBe(5);
    });

    it('el nombre de la cola lleva el prefijo del entorno (aísla entornos que comparten broker)', () => {
      expect(build({ RABBITMQ_QUEUE_PREFIX: 'e2e.' }).queueName).toBe('e2e.notifications-service.reservations');
      expect(build().queueName).toBe('notifications-service.reservations');
      expect(build({ RABBITMQ_QUEUE_PREFIX: 'e2e.' }).ownerRequestsQueueName).toBe('e2e.notifications-service.owner-requests');
    });

    it('los eventos de las solicitudes para ser dueño van a una cola aparte, con su propia DLQ', async () => {
      await build().onModuleInit();
      const def = consumers.register.mock.calls[1][0];
      expect(def.name).toBe('notifications-service.owner-requests');
      expect(def.bindings.sort()).toEqual(['owner-request.approved', 'owner-request.rejected']);
    });

    it('los de las cuentas de las mesas, también', async () => {
      await build({ RABBITMQ_QUEUE_PREFIX: 'e2e.' }).onModuleInit();
      const def = consumers.register.mock.calls[2][0];
      expect(def.name).toBe('e2e.notifications-service.tabs');
      expect(def.bindings).toEqual(['tab.paid']);
    });

    it('la demora de reintento sale de RABBITMQ_RETRY_DELAY_MS', async () => {
      await build({ RABBITMQ_RETRY_DELAY_MS: '250' }).onModuleInit();
      expect(consumers.register.mock.calls[0][0].retryDelayMs).toBe(250);
    });
  });
});
