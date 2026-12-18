import { ConflictException } from '@nestjs/common';
import { TabPaymentStatus } from './entities/tab-payment-status.enum';

const { PENDING, PROCESSING, SUCCEEDED, CANCELLED, REFUNDED } = TabPaymentStatus;

/**
 * Máquina de estados del cobro de una cuenta (ver el diagrama en tab-payment-status.enum.ts).
 * PROCESSING → PENDING es un rechazo que llegó por webhook; PROCESSING → CANCELLED, un rechazo de una cuenta que
 * se anuló mientras se cobraba.
 */
const TRANSITIONS: Record<TabPaymentStatus, readonly TabPaymentStatus[]> = {
  [PENDING]: [PROCESSING, SUCCEEDED, CANCELLED],
  [PROCESSING]: [SUCCEEDED, PENDING, CANCELLED],
  [SUCCEEDED]: [REFUNDED],
  [CANCELLED]: [],
  [REFUNDED]: [],
};

export function canTransitionTab(from: TabPaymentStatus, to: TabPaymentStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTabTransition(from: TabPaymentStatus, to: TabPaymentStatus): void {
  if (!canTransitionTab(from, to)) {
    throw new ConflictException(`No se puede pasar el cobro de una cuenta de ${from} a ${to}`);
  }
}
