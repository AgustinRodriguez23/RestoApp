/**
 * La cuenta contra un PostgreSQL REAL. Lo que no se puede probar con mocks: las reglas que garantiza la base.
 * - una sola cuenta activa por mesa y una sola por reserva, aunque lleguen pedidos a la vez (índices únicos parciales);
 * - un plato y un cierre a la vez no dejan un plato afuera del total (la fila se bloquea);
 * - el evento sale en la misma transacción que el cambio (outbox).
 * restaurants-service y reservations-service se simulan: acá se prueba este servicio.
 *
 * Cómo correrlas:  npm run infra:up  y después  npm run test:integration
 */
import { Logger } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { ReservationsClient } from '../clients/reservations.client';
import { RestaurantsClient } from '../clients/restaurants.client';
import { typeOrmOptions } from '../database.config';
import { OutboxMessage } from '../messaging/entities/outbox-message.entity';
import { OutboxService } from '../messaging/outbox.service';
import { JwtPayload } from '../security/jwt-payload';
import { Role } from '../security/role.enum';
import { TabItem } from './entities/tab-item.entity';
import { TabStatus } from './entities/tab-status.enum';
import { Tab } from './entities/tab.entity';
import { TabsService } from './tabs.service';

const SCHEMA = `it_tabs_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const RID = '64b7f0c2a1b2c3d4e5f60718';
const DISH = '64b7f0c2a1b2c3d4e5f60719';
const owner: JwtPayload = { sub: 'owner-1', email: 'o@example.com', role: Role.RESTAURANT_OWNER };

const restaurant = { id: RID, ownerId: 'owner-1', name: 'La Parrilla', tables: [1, 2, 3, 4, 5].map((number) => ({ number, capacity: 4 })) };
const menu = [{ id: DISH, name: 'Bife de chorizo', priceCents: 2_000_000, available: true, variants: [] }];

describe('tabs-service: la cuenta (PostgreSQL real)', () => {
  let service: TabsService;
  let ds: DataSource;
  const reservations = { getReservation: jest.fn() };

  beforeAll(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const env = process.env;
    Object.assign(process.env, {
      DB_HOST: env.TEST_DB_HOST ?? 'localhost',
      DB_PORT: env.TEST_DB_PORT ?? '5436',
      DB_USER: env.TEST_DB_USER ?? 'tabs',
      DB_PASSWORD: env.TEST_DB_PASSWORD ?? 'tabs_password',
      DB_NAME: env.TEST_DB_NAME ?? 'tabs_db',
    });
    // El schema temporal se crea antes de conectar (las migraciones corren al iniciar)
    const admin = await new DataSource({ ...typeOrmOptions(new ConfigService()), migrations: [], migrationsRun: false } as never).initialize();
    await admin.query(`CREATE SCHEMA "${SCHEMA}"`);
    await admin.destroy();
    process.env.DB_SCHEMA = SCHEMA;

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        TypeOrmModule.forRootAsync({ inject: [ConfigService], useFactory: typeOrmOptions }),
        TypeOrmModule.forFeature([Tab, TabItem, OutboxMessage]),
      ],
      providers: [
        TabsService,
        OutboxService,
        { provide: RestaurantsClient, useValue: { getRestaurant: async () => restaurant, getMenuItems: async () => menu } },
        { provide: ReservationsClient, useValue: reservations },
      ],
    }).compile();
    service = moduleRef.get(TabsService);
    ds = moduleRef.get(DataSource);
  });

  afterAll(async () => {
    await ds?.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await ds?.destroy();
    jest.restoreAllMocks();
  });

  const openTable = (tableNumber: number) => service.open(owner, { restaurantId: RID, tableNumber }, 'Bearer t');
  const outboxOf = async (type: string, tabId: string) =>
    ((await ds.getRepository(OutboxMessage).findBy({ type })) as OutboxMessage[]).filter((m) => (m.payload as { data: { tabId: string } }).data.tabId === tabId);

  it('5 aperturas simultáneas de la misma mesa: exactamente una cuenta, el resto 409', async () => {
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => openTable(1)));

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected.map((r) => (r.reason as { getStatus?: () => number }).getStatus?.())).toEqual([409, 409, 409, 409]);
  });

  it('con la cuenta anulada la mesa se libera; mientras espera el pago (CLOSED) sigue ocupada', async () => {
    const first = await openTable(2);
    await service.addItem(owner, first.id, { menuItemId: DISH, quantity: 1 });
    await service.close(owner, first.id);
    await expect(openTable(2)).rejects.toThrow('ya tiene una cuenta abierta');

    await service.cancel(owner, first.id);
    await expect(openTable(2)).resolves.toMatchObject({ status: TabStatus.OPEN, tableNumber: 2 });
  });

  it('una reserva tiene una sola cuenta (aunque cambie de mesa), y anulada se puede volver a abrir', async () => {
    const reservationId = '9a1b2c3d-1111-4222-8333-444455556666';
    reservations.getReservation.mockResolvedValue({ id: reservationId, restaurantId: RID, tableNumber: 3, status: 'CONFIRMED', depositCents: 800_000, customerName: 'Ana' });
    const tab = await service.open(owner, { restaurantId: RID, reservationId }, 'Bearer t');
    expect(tab).toMatchObject({ tableNumber: 3, depositCents: 800_000, customerName: 'Ana' });

    reservations.getReservation.mockResolvedValue({ id: reservationId, restaurantId: RID, tableNumber: 5, status: 'CONFIRMED', depositCents: 800_000, customerName: 'Ana' });
    await expect(service.open(owner, { restaurantId: RID, reservationId }, 'Bearer t')).rejects.toThrow('Esa reserva ya tiene su cuenta');

    await service.cancel(owner, tab.id);
    await expect(service.open(owner, { restaurantId: RID, reservationId }, 'Bearer t')).resolves.toMatchObject({ tableNumber: 5 });
  });

  it('cerrar: total fijo, seña descontada, código del QR y tab.closed en el outbox (misma transacción)', async () => {
    const reservationId = '9a1b2c3d-2222-4222-8333-444455556666';
    reservations.getReservation.mockResolvedValue({ id: reservationId, restaurantId: RID, tableNumber: 4, status: 'COMPLETED', depositCents: 800_000, customerName: null });
    const tab = await service.open(owner, { restaurantId: RID, reservationId }, 'Bearer t');
    await service.addItem(owner, tab.id, { menuItemId: DISH, quantity: 2 });

    const closed = await service.close(owner, tab.id);

    expect(closed).toMatchObject({ status: TabStatus.CLOSED, totalCents: 4_000_000, depositCents: 800_000, amountDueCents: 3_200_000 });
    expect(closed.payToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const [event] = await outboxOf('tab.closed', tab.id);
    expect(event.payload).toMatchObject({ type: 'tab.closed', data: { tabId: tab.id, amountDueCents: 3_200_000, currency: 'ARS' } });
    // La página del QR la encuentra por el código
    await expect(service.getPublic(closed.payToken!)).resolves.toMatchObject({ restaurantName: 'La Parrilla', amountDueCents: 3_200_000 });
  });

  it('agregar un plato y cerrar a la vez: el plato entra antes del cierre (y suma) o no entra (409), nunca queda afuera del total', async () => {
    for (let round = 0; round < 5; round++) {
      await ds.query(`UPDATE tabs SET status = 'CANCELLED' WHERE table_number = 5 AND status IN ('OPEN', 'CLOSED')`);
      const tab = await openTable(5);
      await service.addItem(owner, tab.id, { menuItemId: DISH, quantity: 1 });

      const [added] = await Promise.allSettled([
        service.addItem(owner, tab.id, { menuItemId: DISH, quantity: 1 }),
        service.close(owner, tab.id),
      ]);

      const total = (await ds.query(`SELECT total_cents FROM tabs WHERE id = $1`, [tab.id]))[0].total_cents as number;
      const items = (await ds.query(`SELECT count(*)::int AS n FROM tab_items WHERE tab_id = $1`, [tab.id]))[0].n as number;
      expect(total).toBe(items * 2_000_000);
      expect(items).toBe(added.status === 'fulfilled' ? 2 : 1);
    }
  });

  describe('tab-payment.succeeded (payments-service cobró la cuenta)', () => {
    /** Una cuenta cerrada esperando el pago en la mesa 1 (libera lo que hubiera de pruebas anteriores). */
    const closedTab = async () => {
      await ds.query(`UPDATE tabs SET status = 'CANCELLED' WHERE table_number = 1 AND status IN ('OPEN', 'CLOSED')`);
      const tab = await openTable(1);
      await service.addItem(owner, tab.id, { menuItemId: DISH, quantity: 1 });
      return service.close(owner, tab.id);
    };
    const markPaid = (tabId: string) =>
      ds.transaction((manager) => service.markPaid(manager, { tabPaymentId: 'tp-1', tabId, amountCents: 2_000_000, currency: 'ARS' }));
    const statusOf = async (id: string) => (await ds.getRepository(Tab).findOneByOrFail({ id })).status;

    it('la cuenta queda paga, libera la mesa y sale tab.paid para el aviso al dueño; repetido, no hace nada', async () => {
      const tab = await closedTab();
      const [closedEvent] = await outboxOf('tab.closed', tab.id);
      // payments-service busca el cobro por el código del QR: tiene que viajar en el evento
      expect(closedEvent.payload).toMatchObject({ data: { payToken: tab.payToken } });

      await markPaid(tab.id);
      await markPaid(tab.id);

      expect(await statusOf(tab.id)).toBe(TabStatus.PAID);
      const paid = await outboxOf('tab.paid', tab.id);
      expect(paid).toHaveLength(1);
      expect(paid[0].payload).toMatchObject({ data: { ownerId: 'owner-1', tableNumber: 1, restaurantName: 'La Parrilla', amountPaidCents: 2_000_000 } });
      await expect(openTable(1)).resolves.toMatchObject({ status: TabStatus.OPEN });
    });

    it('si el dueño la anuló justo antes, sigue anulada y no sale tab.paid (payments-service devuelve el pago)', async () => {
      const tab = await closedTab();
      await service.cancel(owner, tab.id);

      await markPaid(tab.id);

      expect(await statusOf(tab.id)).toBe(TabStatus.CANCELLED);
      expect(await outboxOf('tab.paid', tab.id)).toHaveLength(0);
    });

    it('pago y anulación a la vez: gana uno solo (lock de la fila), nunca los dos', async () => {
      for (let round = 0; round < 5; round++) {
        const tab = await closedTab();

        const [, cancel] = await Promise.allSettled([markPaid(tab.id), service.cancel(owner, tab.id)]);

        const status = await statusOf(tab.id);
        const paidEvents = (await outboxOf('tab.paid', tab.id)).length;
        const cancelEvents = (await outboxOf('tab.cancelled', tab.id)).length;
        if (cancel.status === 'fulfilled') expect([status, paidEvents, cancelEvents]).toEqual([TabStatus.CANCELLED, 0, 1]);
        else expect([status, paidEvents, cancelEvents]).toEqual([TabStatus.PAID, 1, 0]);
      }
    });
  });
});
