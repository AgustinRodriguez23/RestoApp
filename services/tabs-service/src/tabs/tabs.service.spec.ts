import { BadRequestException, ConflictException, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, QueryFailedError } from 'typeorm';
import { ReservationsClient } from '../clients/reservations.client';
import { RestaurantsClient } from '../clients/restaurants.client';
import { OutboxService } from '../messaging/outbox.service';
import { JwtPayload } from '../security/jwt-payload';
import { Role } from '../security/role.enum';
import { TabItem } from './entities/tab-item.entity';
import { TabStatus } from './entities/tab-status.enum';
import { Tab } from './entities/tab.entity';
import { TabsService } from './tabs.service';

const RID = '64b7f0c2a1b2c3d4e5f60718';
const TAB_ID = '3f2b1c5e-8a41-4c0e-9d3a-7a1f2b6c9d10';
const RES_ID = '9a1b2c3d-1111-4222-8333-444455556666';
const DISH = '64b7f0c2a1b2c3d4e5f60719';

const owner: JwtPayload = { sub: 'owner-1', email: 'o@example.com', role: Role.RESTAURANT_OWNER };
const otherOwner: JwtPayload = { sub: 'owner-2', email: 'o2@example.com', role: Role.RESTAURANT_OWNER };
const customer: JwtPayload = { sub: 'owner-1', email: 'c@example.com', role: Role.CUSTOMER };

const restaurant = { id: RID, ownerId: 'owner-1', name: 'La Parrilla', tables: [{ number: 1, capacity: 2 }, { number: 4, capacity: 4 }] };
const menu = [
  { id: DISH, name: 'Bife de chorizo', priceCents: 2_000_000, available: true, variants: [{ name: 'Con papas', priceDeltaCents: 300_000 }] },
  { id: '64b7f0c2a1b2c3d4e5f60720', name: 'Flan', priceCents: 500_000, available: false, variants: [] },
];

const tab = (overrides: Partial<Tab> = {}): Tab =>
  ({
    id: TAB_ID,
    restaurantId: RID,
    restaurantName: 'La Parrilla',
    ownerId: 'owner-1',
    tableNumber: 4,
    reservationId: null,
    customerName: null,
    depositCents: 0,
    currency: 'ARS',
    status: TabStatus.OPEN,
    totalCents: null,
    amountDueCents: null,
    payToken: null,
    openedAt: new Date(),
    closedAt: null,
    paidAt: null,
    cancelledAt: null,
    updatedAt: new Date(),
    ...overrides,
  }) as Tab;

const item = (unitPriceCents: number, quantity: number): TabItem =>
  ({ id: `item-${unitPriceCents}`, tabId: TAB_ID, menuItemId: DISH, name: 'Plato', variantName: null, unitPriceCents, quantity, createdAt: new Date() }) as TabItem;

const uniqueViolation = (constraint: string) =>
  new QueryFailedError('INSERT', [], Object.assign(new Error('duplicate key'), { code: '23505', constraint }));

describe('TabsService', () => {
  let service: TabsService;
  let tabs: Record<string, jest.Mock>;
  let items: Record<string, jest.Mock>;
  let manager: Record<string, jest.Mock>;
  let restaurants: { getRestaurant: jest.Mock; getMenuItems: jest.Mock };
  let reservations: { getReservation: jest.Mock };
  let outbox: { enqueue: jest.Mock };

  beforeAll(() => jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined));
  afterAll(() => jest.restoreAllMocks());

  beforeEach(async () => {
    tabs = {
      create: jest.fn((data: Partial<Tab>) => ({ ...tab(), ...data })),
      save: jest.fn(async (entity: Tab) => entity),
      findOneBy: jest.fn().mockResolvedValue(tab()),
      find: jest.fn().mockResolvedValue([]),
    };
    items = { find: jest.fn().mockResolvedValue([]) };
    // Una "transacción" de mentira: el manager trae la cuenta bloqueada y registra lo que se escribe
    manager = {
      findOne: jest.fn().mockResolvedValue(tab()),
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      insert: jest.fn(),
      update: jest.fn(),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    restaurants = { getRestaurant: jest.fn().mockResolvedValue(restaurant), getMenuItems: jest.fn().mockResolvedValue(menu) };
    reservations = { getReservation: jest.fn() };
    outbox = { enqueue: jest.fn() };

    const moduleRef = await Test.createTestingModule({
      providers: [
        TabsService,
        { provide: getRepositoryToken(Tab), useValue: tabs },
        { provide: getRepositoryToken(TabItem), useValue: items },
        { provide: DataSource, useValue: { transaction: jest.fn(async (fn: (m: unknown) => unknown) => fn(manager)) } },
        { provide: OutboxService, useValue: outbox },
        { provide: RestaurantsClient, useValue: restaurants },
        { provide: ReservationsClient, useValue: reservations },
        { provide: ConfigService, useValue: { get: () => undefined } },
      ],
    }).compile();
    service = moduleRef.get(TabsService);
  });

  describe('abrir', () => {
    it('una mesa sin reserva: sin seña ni cliente, con el nombre y el dueño copiados del restaurante', async () => {
      const view = await service.open(owner, { restaurantId: RID, tableNumber: 4 }, 'Bearer t');
      expect(tabs.create).toHaveBeenCalledWith(
        expect.objectContaining({ restaurantId: RID, restaurantName: 'La Parrilla', ownerId: 'owner-1', tableNumber: 4, reservationId: null, depositCents: 0, currency: 'ARS' }),
      );
      expect(view).toMatchObject({ status: TabStatus.OPEN, totalCents: 0, amountDueCents: 0, payToken: null });
    });

    it('desde una reserva confirmada: la mesa, la seña y el cliente salen de la reserva (con el token del dueño)', async () => {
      reservations.getReservation.mockResolvedValue({ id: RES_ID, restaurantId: RID, tableNumber: 1, status: 'CONFIRMED', depositCents: 800_000, customerName: 'Ana Pérez' });
      await service.open(owner, { restaurantId: RID, reservationId: RES_ID }, 'Bearer t');
      expect(reservations.getReservation).toHaveBeenCalledWith(RES_ID, 'Bearer t');
      expect(tabs.create).toHaveBeenCalledWith(expect.objectContaining({ tableNumber: 1, reservationId: RES_ID, depositCents: 800_000, customerName: 'Ana Pérez' }));
    });

    it.each([
      ['ni reserva ni mesa', { restaurantId: RID }],
      ['las dos', { restaurantId: RID, tableNumber: 4, reservationId: RES_ID }],
    ])('con %s da 400', async (_label, dto) => {
      await expect(service.open(owner, dto, 'Bearer t')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('una mesa que el restaurante no tiene da 400', async () => {
      await expect(service.open(owner, { restaurantId: RID, tableNumber: 9 }, 'Bearer t')).rejects.toThrow('no tiene una mesa 9');
    });

    it.each([
      ['otro dueño', otherOwner],
      ['un cliente', customer],
    ])('%s recibe 404 (no se revela que el restaurante existe)', async (_label, user) => {
      await expect(service.open(user, { restaurantId: RID, tableNumber: 4 }, 'Bearer t')).rejects.toBeInstanceOf(NotFoundException);
      expect(tabs.save).not.toHaveBeenCalled();
    });

    it('una reserva de otro restaurante da 404', async () => {
      reservations.getReservation.mockResolvedValue({ id: RES_ID, restaurantId: '64b7f0c2a1b2c3d4e5f60799', tableNumber: 1, status: 'CONFIRMED', depositCents: 0, customerName: null });
      await expect(service.open(owner, { restaurantId: RID, reservationId: RES_ID }, 'Bearer t')).rejects.toBeInstanceOf(NotFoundException);
    });

    it.each(['PENDING_PAYMENT', 'CANCELLED', 'EXPIRED', 'NO_SHOW'])('una reserva %s no se puede abrir (409)', async (status) => {
      reservations.getReservation.mockResolvedValue({ id: RES_ID, restaurantId: RID, tableNumber: 1, status, depositCents: 0, customerName: null });
      await expect(service.open(owner, { restaurantId: RID, reservationId: RES_ID }, 'Bearer t')).rejects.toBeInstanceOf(ConflictException);
    });

    it.each([
      ['tabs_one_active_per_table', 'La mesa 4 ya tiene una cuenta abierta'],
      ['tabs_one_per_reservation', 'Esa reserva ya tiene su cuenta'],
    ])('si PostgreSQL rechaza por %s, responde 409 con un mensaje claro', async (constraint, message) => {
      tabs.save.mockRejectedValue(uniqueViolation(constraint));
      await expect(service.open(owner, { restaurantId: RID, tableNumber: 4 }, 'Bearer t')).rejects.toThrow(message);
    });
  });

  describe('agregar platos', () => {
    it('copia nombre, variante y precio (plato + variante) en ese momento', async () => {
      await service.addItem(owner, TAB_ID, { menuItemId: DISH, variantName: 'Con papas', quantity: 2 });
      expect(manager.insert).toHaveBeenCalledWith(TabItem, {
        tabId: TAB_ID,
        menuItemId: DISH,
        name: 'Bife de chorizo',
        variantName: 'Con papas',
        unitPriceCents: 2_300_000,
        quantity: 2,
      });
      expect(manager.findOne).toHaveBeenCalledWith(Tab, expect.objectContaining({ lock: { mode: 'pessimistic_write' } }));
    });

    it('un plato que no está en la carta da 404; uno pausado, 409; una variante inexistente, 400', async () => {
      await expect(service.addItem(owner, TAB_ID, { menuItemId: '64b7f0c2a1b2c3d4e5f60799', quantity: 1 })).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.addItem(owner, TAB_ID, { menuItemId: '64b7f0c2a1b2c3d4e5f60720', quantity: 1 })).rejects.toThrow('está pausado');
      await expect(service.addItem(owner, TAB_ID, { menuItemId: DISH, variantName: 'Vegano', quantity: 1 })).rejects.toBeInstanceOf(BadRequestException);
      expect(manager.insert).not.toHaveBeenCalled();
    });

    it('si otro pedido la cerró mientras tanto (se ve recién con la fila bloqueada), 409 y no se agrega', async () => {
      manager.findOne.mockResolvedValue(tab({ status: TabStatus.CLOSED }));
      await expect(service.addItem(owner, TAB_ID, { menuItemId: DISH, quantity: 1 })).rejects.toBeInstanceOf(ConflictException);
      expect(manager.insert).not.toHaveBeenCalled();
    });

    it('la cuenta de otro dueño da 404', async () => {
      await expect(service.addItem(otherOwner, TAB_ID, { menuItemId: DISH, quantity: 1 })).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('cerrar', () => {
    it('fija el total, descuenta la seña, genera el código del QR y publica tab.closed', async () => {
      manager.findOne.mockResolvedValue(tab({ depositCents: 800_000 }));
      manager.find.mockResolvedValue([item(2_000_000, 1), item(450_000, 2)]); // 29.000

      await service.close(owner, TAB_ID);

      const [, , changes] = manager.update.mock.calls[0];
      expect(changes).toMatchObject({ status: TabStatus.CLOSED, totalCents: 2_900_000, amountDueCents: 2_100_000, paidAt: null });
      expect(changes.payToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
      // El mismo código va en el evento: payments-service busca el cobro por él
      expect(outbox.enqueue).toHaveBeenCalledWith(
        manager,
        'tab.closed',
        expect.objectContaining({ tabId: TAB_ID, ownerId: 'owner-1', totalCents: 2_900_000, depositCents: 800_000, amountDueCents: 2_100_000, payToken: changes.payToken }),
      );
    });

    it('si la seña cubre todo, queda paga en el acto (tab.paid) y no se cobra nada', async () => {
      manager.findOne.mockResolvedValue(tab({ depositCents: 800_000 }));
      manager.find.mockResolvedValue([item(500_000, 1)]);

      await service.close(owner, TAB_ID);

      expect(manager.update.mock.calls[0][2]).toMatchObject({ status: TabStatus.PAID, totalCents: 500_000, amountDueCents: 0, paidAt: expect.any(Date) });
      expect(outbox.enqueue).toHaveBeenCalledWith(manager, 'tab.paid', expect.objectContaining({ amountPaidCents: 0, reservationId: null }));
    });

    it('vacía no se cierra (400); ya cerrada, 409', async () => {
      await expect(service.close(owner, TAB_ID)).rejects.toThrow('La cuenta está vacía');
      manager.findOne.mockResolvedValue(tab({ status: TabStatus.CLOSED }));
      await expect(service.close(owner, TAB_ID)).rejects.toBeInstanceOf(ConflictException);
      expect(outbox.enqueue).not.toHaveBeenCalled();
    });
  });

  describe('pagada (tab-payment.succeeded)', () => {
    const paid = { tabPaymentId: 'tp-1', tabId: TAB_ID, amountCents: 2_100_000, currency: 'ARS' };
    const markPaid = () => service.markPaid(manager as never, paid);

    it('una cuenta CLOSED queda PAID y publica tab.paid con lo cobrado y la reserva', async () => {
      manager.findOne.mockResolvedValue(
        tab({ status: TabStatus.CLOSED, reservationId: RES_ID, totalCents: 2_900_000, depositCents: 800_000, amountDueCents: 2_100_000 }),
      );

      await markPaid();

      expect(manager.update).toHaveBeenCalledWith(Tab, { id: TAB_ID }, { status: TabStatus.PAID, paidAt: expect.any(Date) });
      expect(outbox.enqueue).toHaveBeenCalledWith(manager, 'tab.paid', expect.objectContaining({ tableNumber: 4, reservationId: RES_ID, totalCents: 2_900_000, depositCents: 800_000, amountPaidCents: 2_100_000 }));
    });

    it.each([TabStatus.PAID, TabStatus.CANCELLED])('una cuenta %s no cambia ni publica nada', async (status) => {
      manager.findOne.mockResolvedValue(tab({ status }));
      await markPaid();
      expect(manager.update).not.toHaveBeenCalled();
      expect(outbox.enqueue).not.toHaveBeenCalled();
    });

    it('una cuenta que no existe, o abierta, va a la DLQ: reintentar no lo arregla', async () => {
      manager.findOne.mockResolvedValue(null);
      await expect(markPaid()).rejects.toThrow('no existe');
      manager.findOne.mockResolvedValue(tab({ status: TabStatus.OPEN }));
      await expect(markPaid()).rejects.toThrow('no puede tener un pago');
    });
  });

  describe('anular', () => {
    it.each([TabStatus.OPEN, TabStatus.CLOSED])('una cuenta %s se anula y publica tab.cancelled con el estado previo', async (status) => {
      manager.findOne.mockResolvedValue(tab({ status }));
      await service.cancel(owner, TAB_ID);
      expect(manager.update).toHaveBeenCalledWith(Tab, { id: TAB_ID }, expect.objectContaining({ status: TabStatus.CANCELLED }));
      expect(outbox.enqueue).toHaveBeenCalledWith(manager, 'tab.cancelled', expect.objectContaining({ previousStatus: status }));
    });

    it.each([TabStatus.PAID, TabStatus.CANCELLED])('una cuenta %s no se anula (409)', async (status) => {
      manager.findOne.mockResolvedValue(tab({ status }));
      await expect(service.cancel(owner, TAB_ID)).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('la página del QR', () => {
    it('muestra el detalle y los totales, sin datos del dueño, del cliente ni de la reserva', async () => {
      tabs.findOneBy.mockResolvedValue(
        tab({ status: TabStatus.CLOSED, customerName: 'Ana Pérez', reservationId: RES_ID, depositCents: 800_000, totalCents: 2_900_000, amountDueCents: 2_100_000, payToken: 'x'.repeat(32) }),
      );
      items.find.mockResolvedValue([item(2_000_000, 1)]);

      const view = await service.getPublic('x'.repeat(32));

      expect(view).toEqual({
        restaurantName: 'La Parrilla',
        tableNumber: 4,
        status: TabStatus.CLOSED,
        currency: 'ARS',
        items: [{ name: 'Plato', variantName: null, unitPriceCents: 2_000_000, quantity: 1 }],
        totalCents: 2_900_000,
        depositCents: 800_000,
        amountDueCents: 2_100_000,
      });
    });

    it('una cuenta anulada o un código que no existe dan 404', async () => {
      tabs.findOneBy.mockResolvedValueOnce(tab({ status: TabStatus.CANCELLED })).mockResolvedValueOnce(null);
      await expect(service.getPublic('x'.repeat(32))).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.getPublic('y'.repeat(32))).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
