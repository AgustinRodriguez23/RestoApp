import { BadRequestException, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { verifyMercadoPagoSignature } from './mercadopago-signature';
import {
  ChargeInput,
  ChargeResult,
  GatewayUnavailableError,
  GatewayWebhookEvent,
  PaymentGateway,
  RefundInput,
  RefundResult,
  WebhookRequest,
} from './payment-gateway';

export interface MercadoPagoGatewayOptions {
  /** Credencial privada (Access Token). Con las credenciales de prueba no se mueve plata real. */
  accessToken: string;
  /** Clave secreta de los webhooks (panel de Mercado Pago → Webhooks). */
  webhookSecret: string;
  /** Credencial pública: la usa el navegador para tokenizar la tarjeta. No es un secreto. */
  publicKey: string;
  apiUrl?: string;
  timeoutMs?: number;
  /** Para tests: reemplaza a fetch. */
  fetchFn?: typeof fetch;
}

/** Lo que nos importa de una orden de Mercado Pago (respuesta de POST /v1/orders y de GET /v1/orders/:id). */
interface MpOrder {
  id: string;
  status: string;
  status_detail?: string;
  transactions?: { payments?: MpTransaction[]; refunds?: MpTransaction[] };
}

interface MpTransaction {
  id?: string;
  transaction_id?: string;
  status?: string;
  status_detail?: string;
}

interface MpResponse {
  status: number;
  data: Record<string, unknown> | null;
}

/** Ids de orden de Mercado Pago (ORD01...): solo eso se usa para armar una URL. */
const ORDER_ID = /^[A-Za-z0-9]{1,64}$/;

/**
 * Mercado Pago, Checkout API con la **API de Orders** (la recomendada; la de Pagos, /v1/payments, quedó como legacy):
 * el navegador tokeniza la tarjeta con el formulario de Mercado Pago (Card Payment Brick) y acá se crea una orden
 * con ese token, que se procesa en el momento (processing_mode automatic). Los datos de la tarjeta nunca pasan por
 * nuestro servidor. El id de cobro que guardamos es el de la orden (ORD01...).
 *
 * Decisiones:
 *  - **El importe sale de nuestra base**, nunca del navegador: lo que manda el formulario solo aporta el token y el
 *    medio de pago. Si no, cualquiera podría pagar una seña de $1.
 *  - **Clave de idempotencia = la del pago + el token**: si el pedido se corta y reintentamos con el mismo token,
 *    Mercado Pago devuelve la misma orden en vez de cobrar otra. Con un token nuevo (la persona corrigió la tarjeta
 *    después de un error que no cobró nada) es otra clave: Mercado Pago responde 409 si se repite una clave con
 *    otro cuerpo, y la seña quedaría trabada para siempre.
 *  - Estados intermedios (processing, action_required) quedan 'pending' y se resuelven por webhook.
 *  - El webhook firma solo el id de la orden: el resultado se le pregunta a Mercado Pago, no se lee del cuerpo.
 */
export class MercadoPagoGateway implements PaymentGateway {
  readonly name = 'mercadopago';
  private readonly logger = new Logger(MercadoPagoGateway.name);
  private readonly apiUrl: string;

  constructor(private readonly options: MercadoPagoGatewayOptions) {
    this.apiUrl = (options.apiUrl ?? 'https://api.mercadopago.com').replace(/\/$/, '');
  }

  /** Lo que necesita el navegador para mostrar el formulario de Mercado Pago. */
  get publicConfig(): Record<string, string> {
    return { publicKey: this.options.publicKey };
  }

  async createCharge(input: ChargeInput): Promise<ChargeResult> {
    const card = input.card;
    if (!card) {
      throw new BadRequestException(
        'Para pagar con Mercado Pago faltan los datos de la tarjeta (card.paymentMethodId, card.paymentTypeId, card.installments, card.payerEmail)',
      );
    }
    // Una cuenta de Mercado Pago de Argentina cobra en pesos: otra moneda es un error de configuración nuestro
    if (input.currency !== 'ARS') throw new Error(`Mercado Pago cobra en ARS y este pago es en ${input.currency}`);

    const amount = toAmount(input.amountCents);
    const { status, data } = await this.call(
      'POST',
      '/v1/orders',
      {
        type: 'online',
        processing_mode: 'automatic',
        total_amount: amount,
        external_reference: input.paymentId,
        ...(input.description && { description: input.description }),
        payer: { email: card.payerEmail, ...(card.payerIdentification && { identification: card.payerIdentification }) },
        transactions: {
          payments: [
            {
              amount,
              payment_method: { id: card.paymentMethodId, type: card.paymentTypeId, token: input.token, installments: card.installments },
            },
          ],
        },
      },
      `${input.idempotencyKey}-${createHash('sha256').update(input.token).digest('hex').slice(0, 16)}`,
    );

    if (status === 402) {
      // La orden se creó pero el cobro falló (tarjeta rechazada, sin fondos...): es un resultado, no un error nuestro
      const order = findOrder(data);
      // El motivo más concreto primero: el del cobro, el detalle del error y por último el genérico de la orden
      const reason = order?.transactions?.payments?.[0]?.status_detail || firstErrorDetail(data) || order?.status_detail || 'rejected';
      if (order) return { status: 'failed', chargeId: order.id, reason };
      // Sin la orden no hay id que guardar: se responde como rechazo sin cobro y la seña sigue pendiente
      this.logger.warn(`Mercado Pago rechazó el cobro ${input.paymentId} sin devolver la orden: ${describe(data)}`);
      throw new BadRequestException(`Mercado Pago rechazó el pago (${reason}). No se cobró nada.`);
    }
    if (status >= 400) {
      // Pedido inválido (token vencido o ya usado, datos que no cierran): no se cobró nada. Lo decimos tal cual.
      this.logger.warn(`Mercado Pago rechazó el pedido de cobro ${input.paymentId}: HTTP ${status} ${describe(data)}`);
      throw new BadRequestException(`Mercado Pago no aceptó el pago: ${describe(data)}. No se cobró nada.`);
    }
    return toChargeResult(asOrder(data));
  }

  async parseWebhook({ rawBody, headers, query }: WebhookRequest): Promise<GatewayWebhookEvent | null> {
    const dataId = first(query['data.id']);
    verifyMercadoPagoSignature(this.options.webhookSecret, {
      signature: first(headers['x-signature']),
      requestId: first(headers['x-request-id']),
      dataId,
    });

    const body = JSON.parse(rawBody.toString('utf8')) as { type?: string };
    // Otros temas (reclamos, contracargos...) y avisos sin un id de orden firmado: no cambian nada acá
    if (body.type !== 'order' || !dataId || !ORDER_ID.test(dataId)) return null;

    const { status, data } = await this.call('GET', `/v1/orders/${dataId}`);
    if (status === 404) {
      this.logger.warn(`Webhook de Mercado Pago por la orden ${dataId}, que Mercado Pago no conoce: se ignora`);
      return null;
    }
    if (status >= 400) throw new Error(`Mercado Pago respondió ${status} al consultar la orden ${dataId}`);

    const order = asOrder(data);
    const result = toChargeResult(order);
    // Todavía sin resultado (Mercado Pago vuelve a avisar cuando cambie), o un aviso posterior al cobro (devolución)
    if (result.status === 'pending') return null;
    return {
      // Un aviso por cada estado de la orden: si Mercado Pago repite el aviso, el resultado se aplica una sola vez
      eventId: `${order.id}:${order.status}`,
      type: result.status === 'succeeded' ? 'charge.succeeded' : 'charge.failed',
      chargeId: order.id,
      ...(result.status === 'failed' && { failureReason: result.reason }),
    };
  }

  /**
   * Devuelve el importe del cobro de la orden. La devolución se pide por transacción (la de la orden es una sola),
   * así que primero se consulta la orden para saber su id. Con la misma clave y el mismo cuerpo, reintentar devuelve
   * la misma devolución. Los errores no son del cliente: quien la pide es un consumidor de eventos, que reintenta
   * (y termina en la DLQ).
   */
  async refund(input: RefundInput): Promise<RefundResult> {
    if (!ORDER_ID.test(input.chargeId)) throw new Error(`El id de cobro ${input.chargeId} no es una orden de Mercado Pago`);

    const found = await this.call('GET', `/v1/orders/${input.chargeId}`);
    if (found.status >= 400) throw new Error(`Mercado Pago respondió ${found.status} al consultar la orden ${input.chargeId}`);
    const paymentId = asOrder(found.data).transactions?.payments?.[0]?.id;
    if (!paymentId) throw new Error(`La orden ${input.chargeId} de Mercado Pago no tiene un cobro para devolver`);

    const { status, data } = await this.call(
      'POST',
      `/v1/orders/${input.chargeId}/refund`,
      { transactions: [{ id: paymentId, amount: toAmount(input.amountCents) }] },
      input.idempotencyKey,
    );
    if (status >= 400) throw new Error(`Mercado Pago no aceptó la devolución de la orden ${input.chargeId}: HTTP ${status} ${describe(data)}`);

    const refunds = (data as MpOrder | null)?.transactions?.refunds ?? [];
    const refund = [...refunds].reverse().find((r) => r.transaction_id === paymentId) ?? refunds[refunds.length - 1];
    if (!refund?.id) throw new Error(`Mercado Pago no devolvió el id de la devolución de la orden ${input.chargeId}`);
    return { refundId: refund.id };
  }

  /**
   * Un pedido a la API. Lo que no sabemos si se hizo o es pasajero (sin respuesta, timeout, 5xx, 429) es
   * GatewayUnavailableError: no se cobró nada y se puede reintentar. Un 401/403 también, pero es nuestro: credenciales.
   */
  private async call(method: 'GET' | 'POST', path: string, body?: object, idempotencyKey?: string): Promise<MpResponse> {
    let response: Response;
    try {
      response = await (this.options.fetchFn ?? fetch)(`${this.apiUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.options.accessToken}`,
          ...(body && { 'content-type': 'application/json' }),
          ...(idempotencyKey && { 'x-idempotency-key': idempotencyKey }),
        },
        ...(body && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      });
    } catch (error) {
      throw new GatewayUnavailableError(`Mercado Pago no respondió: ${(error as Error).message}`);
    }

    const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (response.status === 401 || response.status === 403) {
      this.logger.error(`Mercado Pago rechazó nuestras credenciales (HTTP ${response.status}): revisá MP_ACCESS_TOKEN`);
      throw new GatewayUnavailableError(`Mercado Pago rechazó las credenciales (HTTP ${response.status})`);
    }
    if (response.status >= 500 || response.status === 429) {
      throw new GatewayUnavailableError(`Mercado Pago respondió ${response.status}`);
    }
    return { status: response.status, data };
  }
}

/** La API de Orders recibe los importes como texto con dos decimales: 1234550 centavos → "12345.50". */
function toAmount(cents: number): string {
  return (cents / 100).toFixed(2);
}

/**
 * processed → cobrado. failed / canceled → rechazado (con el motivo del cobro). El resto (created, processing,
 * action_required, y refunded o charged_back, que llegan después del cobro) no es un resultado nuevo.
 */
function toChargeResult(order: MpOrder): ChargeResult {
  if (order.status === 'processed') return { status: 'succeeded', chargeId: order.id };
  if (order.status === 'failed' || order.status === 'canceled') {
    return { status: 'failed', chargeId: order.id, reason: failureReason(order) || order.status };
  }
  return { status: 'pending', chargeId: order.id };
}

/** El motivo está en el cobro (rejected_by_issuer, insufficient_amount...); el de la orden es más genérico. */
function failureReason(order: MpOrder): string | undefined {
  return order.transactions?.payments?.[0]?.status_detail || order.status_detail;
}

function isOrder(value: unknown): value is MpOrder {
  const order = value as MpOrder | null;
  return typeof order === 'object' && order !== null && typeof order.id === 'string' && typeof order.status === 'string';
}

function asOrder(data: Record<string, unknown> | null): MpOrder {
  if (!isOrder(data)) throw new Error('Mercado Pago respondió una orden sin id o sin estado');
  return data;
}

/** En un 402 la orden puede venir en el cuerpo o dentro de `data` (la documentación no muestra el ejemplo). */
function findOrder(data: Record<string, unknown> | null): MpOrder | undefined {
  if (isOrder(data)) return data;
  return isOrder(data?.data) ? data.data : undefined;
}

function firstErrorDetail(data: Record<string, unknown> | null): string | undefined {
  const error = Array.isArray(data?.errors) ? (data.errors[0] as { details?: unknown; message?: unknown } | undefined) : undefined;
  const detail = Array.isArray(error?.details) ? error.details[0] : undefined;
  return typeof detail === 'string' ? detail : undefined;
}

/** El motivo legible de un error de la API (message, y el primer error con su detalle si vienen). */
function describe(data: Record<string, unknown> | null): string {
  if (!data) return 'sin detalle';
  const error = Array.isArray(data.errors) ? (data.errors[0] as { message?: unknown } | undefined) : undefined;
  return [data.message, error?.message, firstErrorDetail(data)].filter((part) => typeof part === 'string' && part).join(' - ') || 'sin detalle';
}

function first(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}
