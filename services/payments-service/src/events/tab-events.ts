/**
 * Contrato de eventos con tabs-service (duplicado a propósito, como el de reservas: ver tab-events.ts del otro
 * lado). Acá solo están los campos que usa payments; el evento trae más.
 *
 *  tabs ──tab.closed──────────────▶ payments  crea el cobro de lo que falta pagar
 *  tabs ──tab.cancelled───────────▶ payments  anula el cobro (o lo devuelve, si ya se cobró)
 *  payments ──tab-payment.succeeded─▶ tabs    marca la cuenta paga (y tabs avisa al dueño con tab.paid)
 */
export const TabEvents = {
  CLOSED: 'tab.closed',
  CANCELLED: 'tab.cancelled',
} as const;

export const TabPaymentEvents = {
  SUCCEEDED: 'tab-payment.succeeded',
} as const;

export interface TabClosedData {
  tabId: string;
  restaurantId: string;
  tableNumber: number;
  currency: string;
  /** Lo que se cobra: total − seña. Siempre > 0 (si la seña cubre todo, tabs no manda tab.closed sino tab.paid). */
  amountDueCents: number;
  /** El código del QR. Quien paga solo tiene esto. */
  payToken: string;
}

export interface TabCancelledData {
  tabId: string;
  /** Si estaba OPEN todavía no había cobro: no hay nada que hacer. */
  previousStatus: 'OPEN' | 'CLOSED';
}

export interface TabPaymentSucceededData {
  tabPaymentId: string;
  tabId: string;
  amountCents: number;
  currency: string;
}
