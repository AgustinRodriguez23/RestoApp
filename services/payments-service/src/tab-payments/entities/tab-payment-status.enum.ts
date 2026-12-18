/**
 * Estados del cobro de la cuenta de una mesa (el que se paga con el QR).
 *
 *   PENDING ──pay──▶ SUCCEEDED ──cuenta anulada──▶ REFUNDED
 *      │  ▲   └────▶ PROCESSING ──webhook──▶ SUCCEEDED | PENDING (rechazado)
 *      │  └─rechazado
 *      └──cuenta anulada──▶ CANCELLED
 *
 * A diferencia de la seña, un rechazo NO es final: la persona en la mesa prueba con otra tarjeta. Por eso no hay
 * FAILED: el cobro vuelve a PENDING y el motivo queda en `failureReason`.
 */
export enum TabPaymentStatus {
  PENDING = 'PENDING', // creado al cerrar la cuenta; esperando que alguien escanee el QR y pague
  PROCESSING = 'PROCESSING', // la pasarela lo recibió pero todavía no resolvió (llega por webhook)
  SUCCEEDED = 'SUCCEEDED', // cobrado
  CANCELLED = 'CANCELLED', // la cuenta se anuló antes de que se pagara
  REFUNDED = 'REFUNDED', // se cobró, pero la cuenta se había anulado: se devolvió
}
