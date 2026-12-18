/**
 * Estados de una cuenta.
 *
 *   OPEN ──cerrar──▶ CLOSED ──pago aprobado──▶ PAID
 *     │                 │
 *     └──anular──▶ CANCELLED ◀──anular──┘
 *
 * OPEN: se van cargando platos. CLOSED: el total quedó fijo y se puede pagar con el QR. Si la seña cubre todo, al
 * cerrarla pasa directo a PAID. OPEN y CLOSED ocupan la mesa: no se puede abrir otra cuenta en ella.
 */
export enum TabStatus {
  OPEN = 'OPEN',
  CLOSED = 'CLOSED',
  PAID = 'PAID',
  CANCELLED = 'CANCELLED',
}

/** Estados en los que la cuenta ocupa la mesa (y cuentan para "una cuenta activa por mesa"). */
export const ACTIVE_STATUSES = [TabStatus.OPEN, TabStatus.CLOSED] as const;
