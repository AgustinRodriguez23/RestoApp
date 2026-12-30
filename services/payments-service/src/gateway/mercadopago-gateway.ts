import { BadRequestException, Logger } from '@nestjs/common';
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
  /** URL pública de nuestro webhook. Sin ella, Mercado Pago avisa a la que esté configurada en su panel. */
  notificationUrl?: string;
  apiUrl?: string;
  timeoutMs?: number;
  /** Para tests: reemplaza a fetch. */
  fetchFn?: typeof fetch;
}

/** Lo que nos importa de un pago de Mercado Pago (GET /v1/payments/:id y la respuesta de POST /v1/payments). */
interface MpPayment {
  id: number | string;
  status: string;
  status_detail?: string;
}

interface MpResponse {
  status: number;
  data: Record<string, unknown> | null;
}

/**
 * Mercado Pago, Checkout API: el navegador tokeniza la tarjeta con el formulario de Mercado Pago (Card Payment Brick)
 * y acá se cobra con ese token. Los datos de la tarjeta nunca pasan por nuestro servidor.
 *
 * Decisiones:
 *  - **El importe sale de nuestra base**, nunca del navegador: lo que manda el formulario solo aporta el token y el
 *    medio de pago. Si no, cualquiera podría pagar una seña de $1.
 *  - **binary_mode**: Mercado Pago responde aprobado o rechazado en el momento, sin "pendiente". La mesa se retiene
 *    15 minutos y en el local la persona está esperando: un pago que puede quedar en revisión días no sirve.
 *    Igual se contempla 'pending' (→ webhook), por si Mercado Pago lo devuelve.
 *  - La clave de idempotencia que le pasamos es la del pago (`pay-<id>`): si el pedido se corta y no sabemos si
 *    cobró, reintentar devuelve el mismo pago en vez de cobrar otro.
 *  - El webhook no trae el resultado: solo "cambió el pago X". Verificamos la firma y le preguntamos a Mercado Pago.
 */
export class MercadoPagoGateway implements PaymentGateway {
  readonly name = 'mercadopago';
  private readonly logger = new Logger(MercadoPagoGateway.name);
  private readonly apiUrl: string;
  private readonly notificationUrl?: string;

  constructor(private readonly options: MercadoPagoGatewayOptions) {
    this.apiUrl = (options.apiUrl ?? 'https://api.mercadopago.com').replace(/\/$/, '');
    if (options.notificationUrl) {
      // source_news=webhooks: solo avisos con el formato nuevo (firmados), no los del formato viejo (IPN)
      const url = new URL(options.notificationUrl);
      if (!url.searchParams.has('source_news')) url.searchParams.set('source_news', 'webhooks');
      this.notificationUrl = url.toString();
    }
  }

  /** Lo que necesita el navegador para mostrar el formulario de Mercado Pago. */
  get publicConfig(): Record<string, string> {
    return { publicKey: this.options.publicKey };
  }

  async createCharge(input: ChargeInput): Promise<ChargeResult> {
    const card = input.card;
    if (!card) {
      throw new BadRequestException('Para pagar con Mercado Pago faltan los datos de la tarjeta (card.paymentMethodId, card.installments, card.payerEmail)');
    }
    // Una cuenta de Mercado Pago de Argentina cobra en pesos: otra moneda es un error de configuración nuestro
    if (input.currency !== 'ARS') throw new Error(`Mercado Pago cobra en ARS y este pago es en ${input.currency}`);

    const { status, data } = await this.call(
      'POST',
      '/v1/payments',
      {
        transaction_amount: input.amountCents / 100,
        token: input.token,
        installments: card.installments,
        payment_method_id: card.paymentMethodId,
        ...(card.issuerId && { issuer_id: card.issuerId }),
        payer: { email: card.payerEmail, ...(card.payerIdentification && { identification: card.payerIdentification }) },
        binary_mode: true,
        external_reference: input.paymentId,
        ...(input.description && { description: input.description }),
        ...(this.notificationUrl && { notification_url: this.notificationUrl }),
      },
      input.idempotencyKey,
    );

    if (status >= 400) {
      // Pedido inválido (token vencido o ya usado, datos que no cierran): no se cobró nada. Lo decimos tal cual.
      this.logger.warn(`Mercado Pago rechazó el pedido de cobro ${input.paymentId}: HTTP ${status} ${describe(data)}`);
      throw new BadRequestException(`Mercado Pago no aceptó el pago: ${describe(data)}. No se cobró nada.`);
    }
    return toChargeResult(asPayment(data));
  }

  async parseWebhook({ rawBody, headers, query }: WebhookRequest): Promise<GatewayWebhookEvent | null> {
    const dataId = first(query['data.id']);
    verifyMercadoPagoSignature(this.options.webhookSecret, {
      signature: first(headers['x-signature']),
      requestId: first(headers['x-request-id']),
      dataId,
    });

    const body = JSON.parse(rawBody.toString('utf8')) as { type?: string };
    // Otros temas (reembolsos, contracargos...) y avisos sin un id de pago firmado: no cambian nada acá
    if (body.type !== 'payment' || !dataId || !/^\d+$/.test(dataId)) return null;

    const { status, data } = await this.call('GET', `/v1/payments/${dataId}`);
    if (status === 404) {
      this.logger.warn(`Webhook de Mercado Pago por el pago ${dataId}, que Mercado Pago no conoce: se ignora`);
      return null;
    }
    if (status >= 400) throw new Error(`Mercado Pago respondió ${status} al consultar el pago ${dataId}`);

    const payment = asPayment(data);
    const result = toChargeResult(payment);
    if (result.status === 'pending') return null; // todavía no hay resultado: Mercado Pago vuelve a avisar cuando cambie
    return {
      // Un aviso por cada estado del pago: si Mercado Pago repite el aviso, el resultado se aplica una sola vez
      eventId: `${result.chargeId}:${payment.status}`,
      type: result.status === 'succeeded' ? 'charge.succeeded' : 'charge.failed',
      chargeId: result.chargeId,
      ...(result.status === 'failed' && { failureReason: result.reason }),
    };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    const { status, data } = await this.call('POST', `/v1/payments/${encodeURIComponent(input.chargeId)}/refunds`, { amount: input.amountCents / 100 }, input.idempotencyKey);
    // No es un error del cliente: quien pidió la devolución es un consumidor de eventos, que reintenta (y termina en la DLQ)
    if (status >= 400) throw new Error(`Mercado Pago no aceptó la devolución del pago ${input.chargeId}: HTTP ${status} ${describe(data)}`);
    if (data?.id === undefined) throw new Error(`Mercado Pago no devolvió el id de la devolución del pago ${input.chargeId}`);
    return { refundId: String(data.id) };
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

function toChargeResult(payment: MpPayment): ChargeResult {
  const chargeId = String(payment.id);
  if (payment.status === 'approved') return { status: 'succeeded', chargeId };
  if (payment.status === 'rejected' || payment.status === 'cancelled') {
    // status_detail es el motivo (cc_rejected_insufficient_amount, cc_rejected_bad_filled_security_code...)
    return { status: 'failed', chargeId, reason: payment.status_detail || payment.status };
  }
  return { status: 'pending', chargeId }; // pending, in_process, authorized
}

function asPayment(data: Record<string, unknown> | null): MpPayment {
  if (!data || (typeof data.id !== 'number' && typeof data.id !== 'string') || typeof data.status !== 'string') {
    throw new Error('Mercado Pago respondió un pago sin id o sin estado');
  }
  return data as unknown as MpPayment;
}

/** El motivo legible de un error de la API (message, y la primera causa si viene). */
function describe(data: Record<string, unknown> | null): string {
  if (!data) return 'sin detalle';
  const cause = Array.isArray(data.cause) ? (data.cause[0] as { description?: string } | undefined)?.description : undefined;
  return [data.message, cause].filter((part) => typeof part === 'string' && part).join(' - ') || 'sin detalle';
}

function first(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}
