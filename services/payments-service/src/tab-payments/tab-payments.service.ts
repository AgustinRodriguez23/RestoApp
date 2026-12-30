import { BadGatewayException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { TabCancelledData, TabClosedData, TabPaymentEvents, TabPaymentSucceededData } from '../events/tab-events';
import { GatewayRegistry } from '../gateway/gateway-registry';
import { GatewayUnavailableError } from '../gateway/payment-gateway';
import { OutboxService } from '../messaging/outbox.service';
import { PoisonMessageError } from '../messaging/event-envelope';
import { PayDto } from '../payments/dto/pay.dto';
import { IdempotencyService } from '../payments/idempotency.service';
import { TabPaymentDto, toTabPaymentDto } from './dto/tab-payment.dto';
import { TabPayment } from './entities/tab-payment.entity';
import { TabPaymentStatus } from './entities/tab-payment-status.enum';
import { assertTabTransition } from './tab-payment-state';

const { PENDING, PROCESSING, SUCCEEDED, CANCELLED, REFUNDED } = TabPaymentStatus;

/** Motivo de la devolución cuando se cobró una cuenta que se había anulado. */
export const TAB_CANCELLED_REASON = 'TAB_CANCELLED';

const NOT_FOUND = 'No hay nada para pagar con este código';

@Injectable()
export class TabPaymentsService {
  private readonly logger = new Logger(TabPaymentsService.name);

  constructor(
    @InjectRepository(TabPayment) private readonly repo: Repository<TabPayment>,
    private readonly gateways: GatewayRegistry,
    private readonly outbox: OutboxService,
    private readonly idempotency: IdempotencyService,
  ) {}

  // ---------------------------------------------------------------- API pública (quien escanea el QR)

  /** El estado del cobro. Una cuenta anulada antes de pagarse, para quien escanea, no existe (igual que en tabs-service). */
  async findByToken(payToken: string): Promise<TabPaymentDto> {
    const payment = await this.repo.findOneBy({ payToken });
    if (!payment || payment.status === CANCELLED) throw new NotFoundException(NOT_FOUND);
    return toTabPaymentDto(payment);
  }

  /**
   * Cobra la cuenta. Igual que la seña: Idempotency-Key obligatorio y todo bajo el lock de la fila, así que dos
   * personas de la mesa que escanean y pagan a la vez no cobran dos veces (el segundo recibe 409).
   *
   * No hay usuario: la idempotencia se separa por el código del QR (`tab:<código>`) en vez de por el `sub` del token.
   */
  pay(payToken: string, dto: PayDto, idempotencyKey: string) {
    return this.idempotency.run<TabPaymentDto>(`tab:${payToken}`, idempotencyKey, { payToken, ...dto }, async (manager) => {
      const repo = manager.getRepository(TabPayment);
      const payment = await repo.findOne({ where: { payToken }, lock: { mode: 'pessimistic_write' } });
      if (!payment || payment.status === CANCELLED) throw new NotFoundException(NOT_FOUND);
      if (payment.status === SUCCEEDED) throw new ConflictException('Esta cuenta ya está paga');
      if (payment.status === PROCESSING) throw new ConflictException('Ya hay un pago en curso para esta cuenta: esperá el resultado');
      if (payment.status !== PENDING) throw new ConflictException(`Esta cuenta no se puede pagar: está ${payment.status}`);

      // Cada intento con su clave: la pasarela repite la respuesta de una clave ya usada, y acá un rechazo no es final
      payment.attempts += 1;
      const gateway = this.gateways.forCharge(dto.provider);
      let charge;
      try {
        charge = await gateway.createCharge({
          paymentId: payment.id,
          amountCents: payment.amountCents,
          currency: payment.currency,
          token: dto.token,
          card: dto.card,
          description: `Cuenta de la mesa ${payment.tableNumber}`,
          idempotencyKey: `tab-pay-${payment.id}-${payment.attempts}`,
        });
      } catch (error) {
        if (error instanceof GatewayUnavailableError) {
          this.logger.warn(`La pasarela no respondió para el cobro de la cuenta ${payment.tabId}: ${error.message}`);
          // Se revierte todo (también el intento sumado): la misma clave se puede reintentar
          throw new BadGatewayException('La pasarela de pagos no respondió. No se cobró nada: probá de nuevo.');
        }
        throw error;
      }

      payment.provider = gateway.name;
      payment.providerChargeId = charge.chargeId;

      if (charge.status === 'pending') {
        assertTabTransition(payment.status, PROCESSING);
        payment.status = PROCESSING;
        await repo.save(payment);
        this.logger.log(`Cobro de la cuenta ${payment.tabId} en proceso: la pasarela avisará el resultado por webhook`);
        return { status: 202, body: toTabPaymentDto(payment) };
      }

      await this.settle(manager, payment, charge.status === 'succeeded' ? { ok: true } : { ok: false, reason: charge.reason });
      return { status: 200, body: toTabPaymentDto(payment) };
    });
  }

  // ---------------------------------------------------------------- usado por webhooks y consumidores

  /**
   * Registra el resultado de un intento. Aprobado: SUCCEEDED y tab-payment.succeeded para tabs-service (o, si la
   * cuenta se anuló mientras se cobraba, se devuelve en el acto). Rechazado: vuelve a PENDING para reintentar (o
   * CANCELLED si la cuenta se anuló). El `payment` tiene que estar bloqueado por quien llama.
   */
  async settle(manager: EntityManager, payment: TabPayment, result: { ok: true } | { ok: false; reason: string }): Promise<void> {
    const repo = manager.getRepository(TabPayment);
    if (result.ok) {
      assertTabTransition(payment.status, SUCCEEDED);
      payment.status = SUCCEEDED;
      payment.paidAt = new Date();
      payment.failureReason = null;
      await repo.save(payment);
      if (payment.cancelRequestedAt) {
        this.logger.log(`Se cobró la cuenta ${payment.tabId}, que se había anulado mientras tanto: se devuelve`);
        return this.refund(manager, payment, TAB_CANCELLED_REASON);
      }
      await this.outbox.enqueue(manager, TabPaymentEvents.SUCCEEDED, {
        tabPaymentId: payment.id,
        tabId: payment.tabId,
        amountCents: payment.amountCents,
        currency: payment.currency,
      } satisfies TabPaymentSucceededData);
      this.logger.log(`Cobro de la cuenta ${payment.tabId} aprobado (${payment.amountCents} ${payment.currency})`);
      return;
    }

    const next = payment.cancelRequestedAt ? CANCELLED : PENDING;
    if (payment.status !== next) assertTabTransition(payment.status, next);
    payment.status = next;
    payment.failureReason = result.reason.slice(0, 200);
    if (next === CANCELLED) payment.cancelledAt = new Date();
    await repo.save(payment);
    this.logger.log(`Intento ${payment.attempts} de cobro de la cuenta ${payment.tabId} rechazado (${result.reason}); queda ${next}`);
  }

  /** Crea el cobro pendiente al cerrarse la cuenta. Idempotente: la cuenta es única. */
  async createForTab(manager: EntityManager, data: TabClosedData): Promise<void> {
    if (!data?.tabId || !data.payToken || !Number.isInteger(data.amountDueCents) || data.amountDueCents <= 0 || !data.currency) {
      throw new PoisonMessageError('tab.closed sin tabId, payToken, currency o con un importe inválido');
    }
    const inserted = await manager
      .createQueryBuilder()
      .insert()
      .into(TabPayment)
      .values({
        tabId: data.tabId,
        payToken: data.payToken,
        restaurantId: data.restaurantId,
        tableNumber: data.tableNumber,
        amountCents: data.amountDueCents,
        currency: data.currency,
        status: PENDING,
      })
      .orIgnore()
      .returning('id')
      .execute();
    if (inserted.raw.length > 0) {
      this.logger.log(`Cobro ${inserted.raw[0].id} creado para la cuenta ${data.tabId} (${data.amountDueCents} ${data.currency})`);
    }
  }

  /**
   * La cuenta se anuló. Lo que haya que hacer depende de en qué va el cobro:
   * - PENDING: se anula (el QR deja de servir);
   * - PROCESSING: no se puede cortar; se anota y lo resuelve el resultado (ver settle);
   * - SUCCEEDED: alguien pagó justo antes de que el dueño anulara: se devuelve.
   */
  async cancelForTab(manager: EntityManager, data: TabCancelledData): Promise<void> {
    if (data.previousStatus !== 'CLOSED') return; // estaba abierta: todavía no había cobro

    const payment = await this.lockByTab(manager, data.tabId);
    // Puede llegar antes que tab.closed (los reintentos reordenan): error común, se reintenta con demora
    if (!payment) throw new Error(`todavía no existe el cobro de la cuenta ${data.tabId}`);

    switch (payment.status) {
      case PENDING:
        payment.status = CANCELLED;
        payment.cancelledAt = new Date();
        await manager.getRepository(TabPayment).save(payment);
        this.logger.log(`Cobro de la cuenta ${data.tabId} anulado`);
        return;
      case PROCESSING:
        payment.cancelRequestedAt ??= new Date();
        await manager.getRepository(TabPayment).save(payment);
        this.logger.log(`La cuenta ${data.tabId} se anuló con un cobro en curso: se resuelve cuando llegue el resultado`);
        return;
      case SUCCEEDED:
        return this.refund(manager, payment, TAB_CANCELLED_REASON);
      default:
        this.logger.log(`La cuenta ${data.tabId} se anuló con el cobro ${payment.status}: sin acción`);
    }
  }

  /**
   * Devuelve el dinero. Idempotente (si ya estaba devuelto no hace nada) y con una clave estable por cobro con la
   * pasarela, así que el reintento tras un fallo no devuelve dos veces. El `payment` tiene que estar bloqueado.
   */
  async refund(manager: EntityManager, payment: TabPayment, reason: string): Promise<void> {
    if (payment.status === REFUNDED) return;
    assertTabTransition(payment.status, REFUNDED);
    if (!payment.providerChargeId) throw new Error(`El cobro ${payment.id} no tiene cargo en la pasarela para devolver`);

    // Con la pasarela que cobró el último intento (el que se aprobó)
    const { refundId } = await this.gateways.get(payment.provider ?? '').refund({
      chargeId: payment.providerChargeId,
      amountCents: payment.amountCents,
      idempotencyKey: `tab-refund-${payment.id}`,
    });
    payment.status = REFUNDED;
    payment.providerRefundId = refundId;
    payment.refundedAt = new Date();
    await manager.getRepository(TabPayment).save(payment);
    this.logger.log(`Cobro de la cuenta ${payment.tabId} devuelto (${reason})`);
  }

  lockByTab(manager: EntityManager, tabId: string): Promise<TabPayment | null> {
    return manager.getRepository(TabPayment).findOne({ where: { tabId }, lock: { mode: 'pessimistic_write' } });
  }

  lockByCharge(manager: EntityManager, provider: string, providerChargeId: string): Promise<TabPayment | null> {
    return manager.getRepository(TabPayment).findOne({ where: { provider, providerChargeId }, lock: { mode: 'pessimistic_write' } });
  }
}
