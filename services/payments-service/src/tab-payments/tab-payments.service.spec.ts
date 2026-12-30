import { ConflictException, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { GatewayRegistry } from '../gateway/gateway-registry';
import { PoisonMessageError } from '../messaging/event-envelope';
import { OutboxService } from '../messaging/outbox.service';
import { IdempotencyService } from '../payments/idempotency.service';
import { TabPayment } from './entities/tab-payment.entity';
import { TabPaymentStatus } from './entities/tab-payment-status.enum';
import { assertTabTransition, canTransitionTab } from './tab-payment-state';
import { TabPaymentsService } from './tab-payments.service';

const { PENDING, PROCESSING, SUCCEEDED, CANCELLED, REFUNDED } = TabPaymentStatus;

const tabPayment = (overrides: Partial<TabPayment> = {}): TabPayment =>
  ({
    id: 'tp-1',
    tabId: 'tab-1',
    payToken: 'x'.repeat(32),
    amountCents: 1100000,
    currency: 'ARS',
    status: PENDING,
    attempts: 1,
    provider: 'simulated',
    providerChargeId: 'ch_1',
    providerRefundId: null,
    failureReason: null,
    cancelRequestedAt: null,
    paidAt: null,
    cancelledAt: null,
    refundedAt: null,
    ...overrides,
  }) as TabPayment;

describe('máquina de estados del cobro de una cuenta', () => {
  it('un rechazo por webhook vuelve a PENDING (se puede reintentar), cosa que la seña no permite', () => {
    expect(canTransitionTab(PROCESSING, PENDING)).toBe(true);
  });

  it('solo lo cobrado se devuelve, y lo anulado o devuelto ya no cambia', () => {
    expect(canTransitionTab(SUCCEEDED, REFUNDED)).toBe(true);
    expect(canTransitionTab(PENDING, REFUNDED)).toBe(false);
    for (const to of Object.values(TabPaymentStatus)) {
      expect(canTransitionTab(CANCELLED, to)).toBe(false);
      expect(canTransitionTab(REFUNDED, to)).toBe(false);
    }
  });

  it('una transición inválida es un 409', () => {
    expect(() => assertTabTransition(SUCCEEDED, PENDING)).toThrow(ConflictException);
  });
});

describe('TabPaymentsService (reglas, con mocks)', () => {
  let service: TabPaymentsService;
  let gateway: { name: string; refund: jest.Mock; createCharge: jest.Mock };
  let outbox: { enqueue: jest.Mock };
  let save: jest.Mock;
  let findOne: jest.Mock;
  const manager = () => ({ getRepository: () => ({ save, findOne }) }) as never;

  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterAll(() => jest.restoreAllMocks());

  beforeEach(async () => {
    gateway = { name: 'simulated', refund: jest.fn().mockResolvedValue({ refundId: 're_1' }), createCharge: jest.fn() };
    outbox = { enqueue: jest.fn().mockResolvedValue(undefined) };
    save = jest.fn(async (p: TabPayment) => p);
    findOne = jest.fn();
    const moduleRef = await Test.createTestingModule({
      providers: [
        TabPaymentsService,
        { provide: getRepositoryToken(TabPayment), useValue: {} },
        { provide: GatewayRegistry, useValue: new GatewayRegistry([gateway] as never) },
        { provide: OutboxService, useValue: outbox },
        { provide: IdempotencyService, useValue: {} },
      ],
    }).compile();
    service = moduleRef.get(TabPaymentsService);
  });

  describe('settle', () => {
    it('aprobado: SUCCEEDED, borra el motivo del rechazo anterior y avisa a tabs-service', async () => {
      const p = tabPayment({ failureReason: 'card_declined' });
      const m = manager();

      await service.settle(m, p, { ok: true });

      expect(p).toMatchObject({ status: SUCCEEDED, failureReason: null });
      expect(p.paidAt).toBeInstanceOf(Date);
      expect(outbox.enqueue).toHaveBeenCalledWith(m, 'tab-payment.succeeded', { tabPaymentId: 'tp-1', tabId: 'tab-1', amountCents: 1100000, currency: 'ARS' });
    });

    it('rechazado: vuelve a PENDING con el motivo y no avisa a nadie', async () => {
      const p = tabPayment({ status: PROCESSING });

      await service.settle(manager(), p, { ok: false, reason: 'insufficient_funds' });

      expect(p).toMatchObject({ status: PENDING, failureReason: 'insufficient_funds' });
      expect(outbox.enqueue).not.toHaveBeenCalled();
    });

    it('aprobado con la cuenta anulada mientras se cobraba: se devuelve y tabs-service no se entera de un pago', async () => {
      const p = tabPayment({ status: PROCESSING, cancelRequestedAt: new Date() });

      await service.settle(manager(), p, { ok: true });

      expect(p.status).toBe(REFUNDED);
      expect(gateway.refund).toHaveBeenCalledWith({ chargeId: 'ch_1', amountCents: 1100000, idempotencyKey: 'tab-refund-tp-1' });
      expect(outbox.enqueue).not.toHaveBeenCalled();
    });

    it('rechazado con la cuenta anulada: queda CANCELLED', async () => {
      const p = tabPayment({ status: PROCESSING, cancelRequestedAt: new Date() });

      await service.settle(manager(), p, { ok: false, reason: 'card_declined' });

      expect(p.status).toBe(CANCELLED);
      expect(p.cancelledAt).toBeInstanceOf(Date);
    });
  });

  describe('cancelForTab', () => {
    const cancelled = { tabId: 'tab-1', previousStatus: 'CLOSED' as const };

    it('una cuenta que estaba abierta no tenía cobro: no busca nada', async () => {
      await service.cancelForTab(manager(), { tabId: 'tab-1', previousStatus: 'OPEN' });
      expect(findOne).not.toHaveBeenCalled();
    });

    it('si el cobro todavía no existe (llegó antes que tab.closed) lanza un error común, para que se reintente', async () => {
      findOne.mockResolvedValue(null);
      const error = await service.cancelForTab(manager(), cancelled).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(PoisonMessageError);
    });

    it('PENDING → CANCELLED', async () => {
      const p = tabPayment();
      findOne.mockResolvedValue(p);
      await service.cancelForTab(manager(), cancelled);
      expect(p.status).toBe(CANCELLED);
    });

    it('PROCESSING: no lo toca, solo anota el pedido (y uno repetido no cambia la fecha)', async () => {
      const first = new Date('2026-12-17T20:00:00Z');
      const p = tabPayment({ status: PROCESSING, cancelRequestedAt: first });
      findOne.mockResolvedValue(p);
      await service.cancelForTab(manager(), cancelled);
      expect(p).toMatchObject({ status: PROCESSING, cancelRequestedAt: first });
    });

    it('SUCCEEDED → se devuelve', async () => {
      const p = tabPayment({ status: SUCCEEDED });
      findOne.mockResolvedValue(p);
      await service.cancelForTab(manager(), cancelled);
      expect(p.status).toBe(REFUNDED);
    });

    it('ya devuelto: no devuelve de nuevo', async () => {
      findOne.mockResolvedValue(tabPayment({ status: REFUNDED }));
      await service.cancelForTab(manager(), cancelled);
      expect(gateway.refund).not.toHaveBeenCalled();
    });
  });

  describe('createForTab', () => {
    it.each([
      ['sin importe', { amountDueCents: 0 }],
      ['importe con decimales', { amountDueCents: 10.5 }],
      ['sin código del QR', { payToken: '' }],
    ])('un evento %s va a la DLQ (PoisonMessageError)', async (_label, overrides) => {
      const data = { tabId: 'tab-1', restaurantId: 'r', tableNumber: 1, currency: 'ARS', amountDueCents: 1000, payToken: 'x'.repeat(32), ...overrides };
      await expect(service.createForTab(manager(), data)).rejects.toBeInstanceOf(PoisonMessageError);
    });
  });
});
