/**
 * Eventos de las cuentas. El `type` es la routing key en RabbitMQ.
 *
 *  tabs ──tab.closed──────────────▶ payments      crea el cobro de lo que falta pagar
 *  payments ──tab-payment.succeeded─▶ tabs        la cuenta queda paga
 *  tabs ──tab.paid────────────────▶ notifications aviso al dueño: "la mesa 4 pagó"
 *                                 ▶ reservations  si era de una reserva, la marca como "asistió"
 *  tabs ──tab.cancelled───────────▶ payments      anula el cobro (o lo devuelve, si alguien pagó justo antes)
 */
export const TabEvents = {
  CLOSED: 'tab.closed',
  PAID: 'tab.paid',
  CANCELLED: 'tab.cancelled',
} as const;

interface TabEventBase {
  tabId: string;
  restaurantId: string;
  restaurantName: string;
  ownerId: string;
  tableNumber: number;
  currency: string;
  /** La reserva con la que se abrió, o null si fue sin reserva. Agregado después: un consumidor puede recibirlo vacío. */
  reservationId: string | null;
}

/** Se cerró con algo por pagar: payments-service crea el cobro por `amountDueCents`. */
export interface TabClosedData extends TabEventBase {
  totalCents: number;
  depositCents: number;
  amountDueCents: number;
  /** El código del QR: es lo único que tiene quien paga, así que payments-service busca el cobro por él. */
  payToken: string;
}

/** Quedó paga: por el QR o porque la seña cubría todo (`amountPaidCents` 0). */
export interface TabPaidData extends TabEventBase {
  totalCents: number;
  depositCents: number;
  amountPaidCents: number;
}

export interface TabCancelledData extends TabEventBase {
  /** En qué estado estaba: si estaba CLOSED puede haber un cobro pendiente que anular. */
  previousStatus: 'OPEN' | 'CLOSED';
}

/** Lo publica payments-service cuando se cobró la cuenta (contrato duplicado a propósito, como el resto). */
export const TabPaymentEvents = {
  SUCCEEDED: 'tab-payment.succeeded',
} as const;

export interface TabPaymentSucceededData {
  tabPaymentId: string;
  tabId: string;
  amountCents: number;
  currency: string;
}
