/**
 * El cobro de la cuenta de una mesa (el QR) contra PostgreSQL y RabbitMQ REALES y la pasarela simulada, con sus
 * webhooks reales. Cómo correrlas y la conexión: igual que payments.int-spec.ts.
 */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as amqp from 'amqplib';
import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { configureApp } from '../app.setup';
import { GatewayRegistry } from '../gateway/gateway-registry';
import { PaymentGateway } from '../gateway/payment-gateway';
import { signWebhook, SIGNATURE_HEADER } from '../gateway/webhook-signature';
import { OutboxMessage } from '../messaging/entities/outbox-message.entity';
import { createEnvelope } from '../messaging/event-envelope';
import { deadLetterQueueOf, EVENTS_EXCHANGE, retryQueueOf } from '../messaging/topology';
import { ReservationEventsConsumer } from '../payments/reservation-events.consumer';
import { TabPayment } from './entities/tab-payment.entity';
import { TabPaymentStatus } from './entities/tab-payment-status.enum';
import { TabEventsConsumer } from './tab-events.consumer';

const RABBIT_URL = process.env.RABBITMQ_TEST_URL ?? 'amqp://guest:guest@localhost:5672';
const SCHEMA = `it_tabpay_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const PREFIX = `it.${Math.random().toString(36).slice(2, 8)}.`;
const SECRET = 'whsec_integration';
const PORT = 39000 + Math.floor(Math.random() * 1000);
const RESTAURANT = '64b7f0c2a1b2c3d4e5f60718';
const db = (name: string, fallback: string) => process.env[`TEST_DB_${name}`] ?? fallback;
const newToken = () => randomBytes(24).toString('base64url');

async function waitFor<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, ms = 8000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timeout esperando la condición');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('cobro de la cuenta con el QR (integración con PostgreSQL, RabbitMQ y pasarela simulada)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let gateway: PaymentGateway;
  let queues: string[];
  let tabQueue: string;
  let probe: amqp.ChannelModel;
  let channel: amqp.Channel;

  const http = () => request(app.getHttpServer());
  const pay = (payToken: string, token: string, key = randomUUID()) =>
    http().post(`/tab-payments/${payToken}/pay`).set('Idempotency-Key', key).send({ token });
  const find = (tabId: string) => ds.getRepository(TabPayment).findOneByOrFail({ tabId });
  const statusOf = async (tabId: string) => (await find(tabId)).status;
  const outboxOf = (type: string, tabId: string) =>
    ds
      .getRepository(OutboxMessage)
      .find({ where: { type } })
      .then((rows) => rows.filter((r) => (r.payload.data as { tabId?: string }).tabId === tabId));
  const send = (type: string, data: object) =>
    channel.publish(EVENTS_EXCHANGE, type, Buffer.from(JSON.stringify(createEnvelope(type, data))), { persistent: true });

  const closedEvent = (overrides: object = {}) => ({
    tabId: randomUUID(),
    restaurantId: RESTAURANT,
    restaurantName: 'La Parrilla',
    ownerId: 'owner-1',
    tableNumber: 4,
    currency: 'ARS',
    totalCents: 1500000,
    depositCents: 400000,
    amountDueCents: 1100000,
    payToken: newToken(),
    ...overrides,
  });

  const seed = (overrides: Partial<TabPayment> = {}) =>
    ds.getRepository(TabPayment).save(
      ds.getRepository(TabPayment).create({
        tabId: randomUUID(),
        payToken: newToken(),
        restaurantId: RESTAURANT,
        tableNumber: 4,
        amountCents: 1100000,
        currency: 'ARS',
        status: TabPaymentStatus.PENDING,
        ...overrides,
      }),
    );

  const hook = (chargeId: string, type: 'charge.succeeded' | 'charge.failed') => {
    const body = JSON.stringify({ eventId: `evt_${randomUUID()}`, type, chargeId, failureReason: type === 'charge.failed' ? 'card_declined' : undefined });
    return http().post('/webhooks/gateway').set('Content-Type', 'application/json').set(SIGNATURE_HEADER, signWebhook(SECRET, body)).send(body);
  };

  /** Un evento cualquiera que se procesa después del anterior: señal de que el anterior ya se procesó (misma cola). */
  const drain = async () => {
    const marker = closedEvent();
    send('tab.closed', marker);
    await waitFor(() => ds.getRepository(TabPayment).findOneBy({ tabId: marker.tabId }));
  };

  beforeAll(async () => {
    Object.assign(process.env, {
      JWT_SECRET: 'integration-secret',
      DB_HOST: db('HOST', 'localhost'),
      DB_PORT: db('PORT', '5435'),
      DB_USER: db('USER', 'payments'),
      DB_PASSWORD: db('PASSWORD', 'payments_password'),
      DB_NAME: db('NAME', 'payments_db'),
      DB_SCHEMA: SCHEMA,
      NODE_ENV: 'test',
      PORT: String(PORT),
      PAYMENT_PROVIDERS: 'simulated',
      GATEWAY_WEBHOOK_SECRET: SECRET,
      SIMULATED_WEBHOOK_DELAY_MS: '150',
      RABBITMQ_URL: RABBIT_URL,
      RABBITMQ_RETRY_MS: '100',
      RABBITMQ_RETRY_DELAY_MS: '100',
      RABBITMQ_QUEUE_PREFIX: PREFIX,
      OUTBOX_POLL_MS: '600000', // el relay no publica: así se inspeccionan las filas del outbox
    });

    const admin = await new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      username: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
    }).initialize();
    await admin.query(`CREATE SCHEMA "${SCHEMA}"`);
    await admin.destroy();

    const { AppModule } = await import('../app.module');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ rawBody: true });
    configureApp(app);
    await app.listen(PORT);
    ds = moduleRef.get(DataSource);
    gateway = moduleRef.get(GatewayRegistry).get('simulated');
    tabQueue = moduleRef.get(TabEventsConsumer).queueName;
    queues = [tabQueue, moduleRef.get(ReservationEventsConsumer).queueName];

    probe = await amqp.connect(RABBIT_URL);
    channel = await probe.createChannel();
    await channel.assertExchange(EVENTS_EXCHANGE, 'topic', { durable: true });
    await waitFor(async () => {
      const ch = await probe.createChannel();
      ch.on('error', () => undefined);
      try {
        await ch.checkQueue(tabQueue);
        return true;
      } catch {
        return false;
      } finally {
        await ch.close().catch(() => undefined);
      }
    });
  });

  afterAll(async () => {
    if (ds?.isInitialized) await ds.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await app?.close();
    if (probe) {
      const cleaner = await probe.createChannel();
      cleaner.on('error', () => undefined);
      for (const q of queues.flatMap((name) => [name, retryQueueOf(name), deadLetterQueueOf(name)])) {
        await cleaner.deleteQueue(q).catch(() => undefined);
      }
      await probe.close();
    }
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
    await ds.query(
      `TRUNCATE "${SCHEMA}"."tab_payments", "${SCHEMA}"."outbox_messages", "${SCHEMA}"."processed_messages", "${SCHEMA}"."idempotency_keys", "${SCHEMA}"."gateway_events"`,
    );
  });

  describe('tab.closed → cobro pendiente', () => {
    it('crea el cobro PENDING por lo que falta pagar, y quien escanea el QR lo ve', async () => {
      const event = closedEvent();

      send('tab.closed', event);

      const payment = await waitFor(() => ds.getRepository(TabPayment).findOneBy({ tabId: event.tabId }));
      expect(payment).toMatchObject({ status: 'PENDING', amountCents: 1100000, payToken: event.payToken, tableNumber: 4 });
      const res = await http().get(`/tab-payments/${event.payToken}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'PENDING', amountCents: 1100000, currency: 'ARS', failureReason: null, paidAt: null, refundedAt: null });
    });

    it('el mismo evento dos veces (o dos eventos de la misma cuenta) crea UN cobro', async () => {
      const event = closedEvent();
      const envelope = JSON.stringify(createEnvelope('tab.closed', event));

      channel.publish(EVENTS_EXCHANGE, 'tab.closed', Buffer.from(envelope));
      channel.publish(EVENTS_EXCHANGE, 'tab.closed', Buffer.from(envelope));
      send('tab.closed', event);
      await drain();

      expect(await ds.getRepository(TabPayment).countBy({ tabId: event.tabId })).toBe(1);
    });

    it('un tab.closed sin importe a cobrar va a la DLQ (reintentar no lo arregla)', async () => {
      send('tab.closed', closedEvent({ amountDueCents: 0 }));

      const dead = await waitFor(async () => (await channel.get(deadLetterQueueOf(tabQueue), { noAck: true })) || undefined);
      expect(String(dead.properties.headers?.['x-error'])).toContain('importe');
    });

    it('un código inventado o mal formado da 404', async () => {
      expect((await http().get(`/tab-payments/${newToken()}`)).status).toBe(404);
      expect((await http().get('/tab-payments/no-es-un-codigo')).status).toBe(404);
      expect((await pay('no-es-un-codigo', 'tok_approved')).status).toBe(404);
    });
  });

  describe('POST /tab-payments/:payToken/pay (sin cuenta de usuario)', () => {
    it('tok_approved: cobra, queda SUCCEEDED y deja tab-payment.succeeded para tabs-service', async () => {
      const p = await seed();

      const res = await pay(p.payToken, 'tok_approved');

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: 'SUCCEEDED', amountCents: 1100000 });
      expect((await outboxOf('tab-payment.succeeded', p.tabId))[0].payload.data).toEqual({
        tabPaymentId: p.id,
        tabId: p.tabId,
        amountCents: 1100000,
        currency: 'ARS',
      });
      const again = await pay(p.payToken, 'tok_approved');
      expect(again.status).toBe(409);
      expect(again.body.message).toContain('ya está paga');
    });

    it('un rechazo NO es final: queda PENDING con el motivo y se puede pagar con otra tarjeta', async () => {
      const p = await seed();
      const charge = jest.spyOn(gateway, 'createCharge');

      const declined = await pay(p.payToken, 'tok_declined');
      expect(declined.status).toBe(200);
      expect(declined.body).toMatchObject({ status: 'PENDING', failureReason: 'card_declined' });

      const approved = await pay(p.payToken, 'tok_approved');
      expect(approved.body).toMatchObject({ status: 'SUCCEEDED', failureReason: null });
      // Cada intento con su clave: con la misma, la pasarela habría repetido el rechazo
      expect(charge.mock.calls.map(([input]) => input.idempotencyKey)).toEqual([`tab-pay-${p.id}-1`, `tab-pay-${p.id}-2`]);
      expect(await outboxOf('tab-payment.succeeded', p.tabId)).toHaveLength(1);
    });

    it('la misma Idempotency-Key repetida devuelve la misma respuesta y cobra UNA vez', async () => {
      const p = await seed();
      const charge = jest.spyOn(gateway, 'createCharge');
      const key = randomUUID();

      const first = await pay(p.payToken, 'tok_approved', key);
      const second = await pay(p.payToken, 'tok_approved', key);

      expect(second.status).toBe(first.status);
      expect(second.body).toEqual(first.body);
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(charge).toHaveBeenCalledTimes(1);
    });

    it('la clave se separa por cuenta: la misma cadena en otra mesa no recibe la respuesta ajena', async () => {
      const a = await seed();
      const b = await seed({ amountCents: 500000 });
      const key = randomUUID();

      await pay(a.payToken, 'tok_approved', key);
      const res = await pay(b.payToken, 'tok_approved', key);

      expect(res.headers['idempotent-replayed']).toBeUndefined();
      expect(res.body).toMatchObject({ status: 'SUCCEEDED', amountCents: 500000 });
    });

    it('10 personas de la mesa pagan a la vez (claves distintas): se cobra UNA vez y el resto recibe 409', async () => {
      const p = await seed();
      const charge = jest.spyOn(gateway, 'createCharge');

      const responses = await Promise.all(Array.from({ length: 10 }, () => pay(p.payToken, 'tok_approved')));

      expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
      expect(responses.filter((r) => r.status === 409)).toHaveLength(9);
      expect(charge).toHaveBeenCalledTimes(1);
      expect(await outboxOf('tab-payment.succeeded', p.tabId)).toHaveLength(1);
    });

    it('tok_error (pasarela caída): 502, no cobra y sigue PENDING sin contar el intento', async () => {
      const p = await seed();

      expect((await pay(p.payToken, 'tok_error')).status).toBe(502);
      expect(await find(p.tabId)).toMatchObject({ status: 'PENDING', attempts: 0 });
      expect((await pay(p.payToken, 'tok_approved')).body.status).toBe('SUCCEEDED');
    });
  });

  describe('webhooks (pasarela asíncrona)', () => {
    it('tok_slow: 202 PROCESSING, mientras tanto nadie más puede pagar, y el webhook real lo deja SUCCEEDED', async () => {
      const p = await seed();

      const res = await pay(p.payToken, 'tok_slow');
      expect(res.status).toBe(202);
      expect(res.body.status).toBe('PROCESSING');
      const meanwhile = await pay(p.payToken, 'tok_approved');
      expect(meanwhile.status).toBe(409);
      expect(meanwhile.body.message).toContain('en curso');

      await waitFor(async () => (await statusOf(p.tabId)) === 'SUCCEEDED');
      expect(await outboxOf('tab-payment.succeeded', p.tabId)).toHaveLength(1);
    });

    it('tok_slow_declined: el webhook de rechazo lo devuelve a PENDING, listo para otro intento', async () => {
      const p = await seed();

      await pay(p.payToken, 'tok_slow_declined');

      await waitFor(async () => (await find(p.tabId)).failureReason === 'card_declined');
      expect(await statusOf(p.tabId)).toBe('PENDING');
      expect((await pay(p.payToken, 'tok_approved')).body.status).toBe('SUCCEEDED');
    });
  });

  describe('tab.cancelled (el dueño anula la cuenta)', () => {
    const cancelled = (p: TabPayment, previousStatus = 'CLOSED') => ({
      tabId: p.tabId,
      restaurantId: RESTAURANT,
      restaurantName: 'La Parrilla',
      ownerId: 'owner-1',
      tableNumber: 4,
      currency: 'ARS',
      previousStatus,
    });

    it('con el cobro pendiente lo anula: el QR deja de servir (404)', async () => {
      const p = await seed();

      send('tab.cancelled', cancelled(p));

      await waitFor(async () => (await statusOf(p.tabId)) === 'CANCELLED');
      expect((await http().get(`/tab-payments/${p.payToken}`)).status).toBe(404);
      expect((await pay(p.payToken, 'tok_approved')).status).toBe(404);
    });

    it('si alguien pagó justo antes, se devuelve (con una clave estable por cobro)', async () => {
      const p = await seed();
      await pay(p.payToken, 'tok_approved');
      const refund = jest.spyOn(gateway, 'refund');

      send('tab.cancelled', cancelled(p));

      await waitFor(async () => (await statusOf(p.tabId)) === 'REFUNDED');
      expect(refund).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 1100000, idempotencyKey: `tab-refund-${p.id}` }));
      expect((await http().get(`/tab-payments/${p.payToken}`)).body).toMatchObject({ status: 'REFUNDED', refundedAt: expect.any(String) });
    });

    it('con un cobro en curso no lo corta: si después se aprueba, se devuelve sin avisarle a tabs que se pagó', async () => {
      const p = await seed({ status: TabPaymentStatus.PROCESSING, provider: 'simulated', providerChargeId: 'ch_tab_ok', attempts: 1 });

      send('tab.cancelled', cancelled(p));
      await waitFor(async () => (await find(p.tabId)).cancelRequestedAt);
      expect(await statusOf(p.tabId)).toBe('PROCESSING');

      expect((await hook('ch_tab_ok', 'charge.succeeded')).body).toEqual({ received: true, result: 'applied' });
      expect(await statusOf(p.tabId)).toBe('REFUNDED');
      expect(await outboxOf('tab-payment.succeeded', p.tabId)).toHaveLength(0);
    });

    it('con un cobro en curso que después se rechaza, queda CANCELLED (no vuelve a PENDING)', async () => {
      const p = await seed({ status: TabPaymentStatus.PROCESSING, provider: 'simulated', providerChargeId: 'ch_tab_ko', attempts: 1 });

      send('tab.cancelled', cancelled(p));
      await waitFor(async () => (await find(p.tabId)).cancelRequestedAt);
      await hook('ch_tab_ko', 'charge.failed');

      expect(await statusOf(p.tabId)).toBe('CANCELLED');
    });

    it('una cuenta anulada estando abierta no tenía cobro: se ignora, sin errores ni reintentos', async () => {
      send('tab.cancelled', { ...cancelled(await seed()), tabId: randomUUID(), previousStatus: 'OPEN' });
      await drain();

      expect(await channel.get(deadLetterQueueOf(tabQueue), { noAck: true })).toBe(false);
      expect(await channel.get(retryQueueOf(tabQueue), { noAck: true })).toBe(false);
    });

    it('si la anulación llega antes que tab.closed (desorden), se reintenta y se aplica', async () => {
      const event = closedEvent();
      send('tab.cancelled', { ...event, previousStatus: 'CLOSED' }); // llega ANTES

      await new Promise((r) => setTimeout(r, 250)); // al menos un reintento fallido
      send('tab.closed', event);

      await waitFor(async () => (await ds.getRepository(TabPayment).findOneBy({ tabId: event.tabId }))?.status === 'CANCELLED');
    });
  });
});
