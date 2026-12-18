import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { TabPayment } from '../entities/tab-payment.entity';
import { TabPaymentStatus } from '../entities/tab-payment-status.enum';

/** El código del QR que genera tabs-service: 24 bytes al azar en base64url. */
export const PAY_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;

/**
 * Lo que ve quien escanea el QR. Sin ids internos ni datos de la pasarela: el código del QR ya lo identifica.
 * `PENDING` con `failureReason` = el último intento se rechazó y se puede probar con otro medio de pago.
 */
export class TabPaymentDto {
  @ApiProperty({ enum: TabPaymentStatus })
  status: TabPaymentStatus;

  @ApiProperty({ example: 1100000, description: 'Lo que hay que pagar, en centavos (total − seña)' })
  amountCents: number;

  @ApiProperty({ example: 'ARS' })
  currency: string;

  @ApiPropertyOptional({ nullable: true, example: 'card_declined', description: 'Motivo del último rechazo' })
  failureReason: string | null;

  @ApiPropertyOptional({ nullable: true })
  paidAt: string | null;

  @ApiPropertyOptional({ nullable: true })
  refundedAt: string | null;
}

export function toTabPaymentDto(payment: TabPayment): TabPaymentDto {
  return {
    status: payment.status,
    amountCents: payment.amountCents,
    currency: payment.currency,
    failureReason: payment.failureReason,
    paidAt: payment.paidAt?.toISOString() ?? null,
    refundedAt: payment.refundedAt?.toISOString() ?? null,
  };
}
