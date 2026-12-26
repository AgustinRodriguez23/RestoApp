/**
 * Tipos de eventos de la saga de la seña. Es el contrato entre reservations-service y payments-service:
 * el `type` es la routing key en RabbitMQ.
 *
 *  reservations ──reservation.created──────────▶ payments   (crea el cobro pendiente)
 *  payments     ──payment.succeeded────────────▶ reservations (PENDING_PAYMENT → CONFIRMED)
 *  payments     ──payment.failed───────────────▶ reservations (PENDING_PAYMENT → CANCELLED, libera la mesa)
 *  reservations ──reservation.expired──────────▶ payments   (anula el cobro pendiente)
 *  reservations ──reservation.cancelled────────▶ payments   (anula el cobro o devuelve la seña si refundable)
 *  reservations ──reservation.refund_requested─▶ payments   (pagó tarde: la reserva ya no existe, se devuelve)
 *  payments     ──payment.refunded─────────────▶ notifications (aviso "Te devolvimos la seña")
 *  tabs         ──tab.paid─────────────────────▶ reservations (la cuenta de la mesa se pagó: CONFIRMED → COMPLETED)
 */
export const ReservationEvents = {
  CREATED: 'reservation.created',
  CONFIRMED: 'reservation.confirmed',
  CANCELLED: 'reservation.cancelled',
  EXPIRED: 'reservation.expired',
  REFUND_REQUESTED: 'reservation.refund_requested',
} as const;

export const PaymentEvents = {
  SUCCEEDED: 'payment.succeeded',
  FAILED: 'payment.failed',
  REFUNDED: 'payment.refunded',
} as const;

/** Lo publica tabs-service (contrato duplicado a propósito, como el resto). */
export const TabEvents = {
  PAID: 'tab.paid',
} as const;

export interface ReservationCreatedData {
  reservationId: string;
  customerId: string;
  restaurantId: string;
  amountCents: number;
  currency: string;
  expiresAt: string;
}

/**
 * Datos para mostrarle algo a una persona (notificaciones): así quien consume el evento no tiene que llamar a otro servicio.
 * Se suman a los eventos de forma aditiva: los consumidores existentes (payments) los ignoran.
 * `restaurantName` es null en reservas anteriores a que se guardara el nombre.
 */
export interface ReservationDetails {
  restaurantName: string | null;
  startsAt: string;
  partySize: number;
  /** Zona horaria en la que hay que mostrar `startsAt`. */
  timeZone: string;
  /** El dueño del restaurante, para avisarle a él también. null en reservas anteriores a que se guardara. */
  ownerId: string | null;
  /** Quién reservó, para el aviso al dueño. null en reservas anteriores a que se guardara. */
  customerName: string | null;
}

export function reservationDetails(
  reservation: { restaurantName: string | null; startsAt: Date; partySize: number; ownerId: string | null; customerName: string | null },
  timeZone: string,
): ReservationDetails {
  return {
    restaurantName: reservation.restaurantName,
    startsAt: reservation.startsAt.toISOString(),
    partySize: reservation.partySize,
    timeZone,
    ownerId: reservation.ownerId,
    customerName: reservation.customerName,
  };
}

export interface ReservationConfirmedData extends ReservationDetails {
  reservationId: string;
  customerId: string;
  restaurantId: string;
}

export interface ReservationCancelledData extends ReservationDetails {
  reservationId: string;
  customerId: string;
  restaurantId: string;
  reason: 'CANCELLED_BY_CUSTOMER' | 'CANCELLED_BY_OWNER' | 'PAYMENT_FAILED';
  /** En qué estado estaba: al dueño solo le importa si se cae una reserva CONFIRMED (una mesa con la que contaba). */
  previousStatus: 'PENDING_PAYMENT' | 'CONFIRMED';
  refundable: boolean;
  /** 0 = la reserva no tenía seña: payments-service no tiene nada que anular ni devolver. */
  depositCents: number;
}

export interface ReservationExpiredData extends ReservationDetails {
  reservationId: string;
  customerId: string;
  restaurantId: string;
}

export interface RefundRequestedData {
  reservationId: string;
  paymentId: string;
  reason: string;
}

export interface PaymentSucceededData {
  paymentId: string;
  reservationId: string;
  amountCents: number;
}

export interface PaymentFailedData {
  paymentId: string;
  reservationId: string;
  reason: string;
}

/** Solo lo que usa reservations; el evento trae más (totales, mesa, restaurante). */
export interface TabPaidData {
  tabId: string;
  /** null si la cuenta se abrió sin reserva. Falta en los eventos anteriores a que tabs-service lo mandara. */
  reservationId?: string | null;
}
