/**
 * Contrato con la pasarela de pagos. El resto del servicio solo conoce esta interfaz, así que sumar una pasarela
 * (Mercado Pago, Stripe...) es escribir un adaptador nuevo y habilitarlo en PAYMENT_PROVIDERS. Puede haber varias
 * a la vez: cada pago guarda con cuál se cobró, y la devolución y los webhooks van a esa (ver GatewayRegistry).
 *
 * Qué tiene que cumplir un adaptador real:
 *  - createCharge: cobrar. Puede resolver al instante (succeeded/failed) o quedar 'pending' y avisar después por webhook.
 *    Tiene que ser idempotente con `idempotencyKey` (reintentar no cobra dos veces).
 *  - parseWebhook: validar la firma del webhook con el secreto del proveedor y traducirlo a GatewayWebhookEvent
 *    (o null si el aviso no cambia nada para nosotros).
 *  - refund: devolver el dinero de un cobro; idempotente con `idempotencyKey`.
 */

/**
 * Lo que devuelve el formulario de tarjeta de una pasarela real además del token (Mercado Pago: medio de pago, tipo
 * de tarjeta, cuotas y email de quien paga). La simulada no lo usa.
 */
export interface CardDetails {
  paymentMethodId: string;
  /** credit_card, debit_card o prepaid_card: la API de Orders lo exige. */
  paymentTypeId: string;
  installments: number;
  payerEmail: string;
  payerIdentification?: { type: string; number: string };
}

export interface ChargeInput {
  paymentId: string;
  amountCents: number;
  currency: string;
  /** Medio de pago tokenizado en el navegador (nunca llegan los datos de la tarjeta a nuestro servidor). */
  token: string;
  /** Clave estable por pago: reintentar el mismo cobro no genera un segundo cargo. */
  idempotencyKey: string;
  card?: CardDetails;
  /** Lo que ve quien paga en el resumen de la pasarela. */
  description?: string;
}

export type ChargeResult =
  | { status: 'succeeded'; chargeId: string }
  | { status: 'failed'; chargeId: string; reason: string }
  | { status: 'pending'; chargeId: string };

export interface RefundInput {
  chargeId: string;
  amountCents: number;
  idempotencyKey: string;
}

export interface RefundResult {
  refundId: string;
}

export interface GatewayWebhookEvent {
  /** Id único del evento en la pasarela (para descartar repetidos). */
  eventId: string;
  type: 'charge.succeeded' | 'charge.failed';
  chargeId: string;
  failureReason?: string;
}

/** El pedido HTTP del webhook tal cual llegó: cada pasarela firma partes distintas (el cuerpo, la query, headers). */
export interface WebhookRequest {
  /** Los bytes exactos recibidos: re-serializar el JSON cambiaría la firma. */
  rawBody: Buffer;
  headers: Record<string, string | string[] | undefined>;
  query: Record<string, unknown>;
}

export interface PaymentGateway {
  readonly name: string;
  /** Lo que necesita el navegador para pagar con esta pasarela (Mercado Pago: la public key). Nunca un secreto. */
  readonly publicConfig?: Record<string, string>;
  createCharge(input: ChargeInput): Promise<ChargeResult>;
  /**
   * Verifica que el webhook sea auténtico y devuelve el evento, o null si el aviso no trae un resultado (por ejemplo,
   * "el pago sigue en proceso"). Lanza InvalidWebhookError si no es auténtico. Es asíncrono porque hay pasarelas
   * (Mercado Pago) que solo avisan "cambió el pago X" y el resultado hay que pedírselo.
   */
  parseWebhook(request: WebhookRequest): Promise<GatewayWebhookEvent | null>;
  refund(input: RefundInput): Promise<RefundResult>;
}

/** La pasarela no respondió o falló por un problema transitorio: el cobro NO se hizo y se puede reintentar. */
export class GatewayUnavailableError extends Error {}

/** El webhook no es auténtico (firma ausente, inválida o vencida). */
export class InvalidWebhookError extends Error {}
