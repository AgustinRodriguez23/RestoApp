import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { GatewayRegistry } from '../gateway/gateway-registry';
import { GatewayWebhookEvent, WebhookRequest } from '../gateway/payment-gateway';
import { GatewayEvent } from './entities/gateway-event.entity';
import { Payment } from './entities/payment.entity';
import { PaymentStatus } from './entities/payment-status.enum';
import { TabPaymentStatus } from '../tab-payments/entities/tab-payment-status.enum';
import { TabPaymentsService } from '../tab-payments/tab-payments.service';
import { PaymentsService } from './payments.service';

export type WebhookOutcome = 'applied' | 'duplicate' | 'already_settled' | 'ignored';

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly payments: PaymentsService,
    private readonly tabPayments: TabPaymentsService,
    private readonly gateways: GatewayRegistry,
  ) {}

  /**
   * Verifica el webhook con la pasarela que lo manda y aplica el resultado. Lanza InvalidWebhookError si no es
   * auténtico. Un aviso sin resultado ("el pago sigue en proceso") se responde 200 y no cambia nada.
   */
  async handle(provider: string, request: WebhookRequest): Promise<WebhookOutcome> {
    const gateway = this.gateways.forWebhook(provider);
    const event = await gateway.parseWebhook(request);
    if (!event) return 'ignored';
    return this.apply(gateway.name, event);
  }

  /**
   * En una sola transacción: registra el id del evento (para descartar repetidos) y aplica el resultado.
   * Si el cobro todavía no existe (el webhook llegó antes de que se confirmara el pedido de cobro) se responde
   * 404 y se revierte todo, incluido el registro del evento: la pasarela reintenta y esta vez lo encuentra.
   */
  private apply(provider: string, event: GatewayWebhookEvent): Promise<WebhookOutcome> {
    return this.dataSource.transaction(async (manager) => {
      const inserted = await manager
        .createQueryBuilder()
        .insert()
        .into(GatewayEvent)
        .values({ provider, eventId: event.eventId })
        .orIgnore()
        .returning('event_id')
        .execute();
      if (inserted.raw.length === 0) {
        this.logger.warn(`Webhook ${event.eventId} repetido: se ignora`);
        return 'duplicate';
      }

      const result = event.type === 'charge.succeeded' ? ({ ok: true } as const) : ({ ok: false, reason: event.failureReason ?? 'declined' } as const);

      // El cargo es de una seña o del cobro de una cuenta. El id del cargo es único dentro de cada pasarela
      // (no entre pasarelas): por eso se busca por las dos cosas
      const payment = await manager
        .getRepository(Payment)
        .findOne({ where: { provider, providerChargeId: event.chargeId }, lock: { mode: 'pessimistic_write' } });
      if (payment) {
        if (payment.status !== PaymentStatus.PROCESSING) return this.alreadySettled(event, `el pago ${payment.id}`, payment.status);
        await this.payments.settle(manager, payment, result);
        return 'applied';
      }

      const tabPayment = await this.tabPayments.lockByCharge(manager, provider, event.chargeId);
      if (!tabPayment) throw new NotFoundException(`No hay un pago para el cobro ${event.chargeId}`);
      if (tabPayment.status !== TabPaymentStatus.PROCESSING) {
        return this.alreadySettled(event, `el cobro de la cuenta ${tabPayment.tabId}`, tabPayment.status);
      }
      await this.tabPayments.settle(manager, tabPayment, result);
      return 'applied';
    });
  }

  /** Ya se resolvió por otro camino (o el webhook es viejo): el resultado ya está registrado. */
  private alreadySettled(event: GatewayWebhookEvent, what: string, status: string): WebhookOutcome {
    this.logger.warn(`Webhook ${event.eventId} para ${what}, que ya está ${status}: se ignora`);
    return 'already_settled';
  }
}
