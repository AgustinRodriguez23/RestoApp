/**
 * Eventos de las cuentas. El `type` es la routing key en RabbitMQ.
 *
 *  tabs ──tab.closed────▶ payments      (crea el cobro de lo que falta pagar; ver PR del cobro)
 *  tabs ──tab.paid──────▶ notifications (aviso al dueño: "la mesa 4 pagó")
 *  tabs ──tab.cancelled─▶ payments      (anula el cobro pendiente, si había)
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
}

/** Se cerró con algo por pagar: payments-service crea el cobro por `amountDueCents`. */
export interface TabClosedData extends TabEventBase {
  totalCents: number;
  depositCents: number;
  amountDueCents: number;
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
