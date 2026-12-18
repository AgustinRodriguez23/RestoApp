import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { TabPaymentStatus } from './tab-payment-status.enum';

/**
 * El cobro de lo que falta pagar de una cuenta (total − seña). Lo crea el evento `tab.closed` de tabs-service.
 *
 * Es una tabla aparte de `payments` (la de las señas) a propósito: allá cada pago es de una reserva y de un cliente
 * con cuenta, y un rechazo cancela la reserva. Acá paga cualquiera con el QR, sin cuenta, y puede reintentar. Meter
 * los dos en una tabla obligaba a volver opcionales columnas que hoy son obligatorias y a llenar el código de "si es
 * de una reserva... si es de una mesa...". Lo que sí se comparte es la pasarela, la idempotencia y los webhooks.
 */
@Entity('tab_payments')
@Index(['providerChargeId'])
export class TabPayment {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Una cuenta tiene como mucho UN cobro: además de ser la regla, hace idempotente la creación. */
  @Index({ unique: true })
  @Column({ name: 'tab_id', type: 'uuid' })
  tabId: string;

  /** El código del QR (lo genera tabs-service). Es la llave para pagar: quien lo tiene, puede pagar. */
  @Index({ unique: true })
  @Column({ name: 'pay_token', type: 'varchar', length: 64 })
  payToken: string;

  @Column({ name: 'restaurant_id', type: 'varchar', length: 24 })
  restaurantId: string;

  @Column({ name: 'table_number', type: 'int' })
  tableNumber: number;

  /** Importe en centavos: lo que falta pagar después de descontar la seña. */
  @Column({ name: 'amount_cents', type: 'int' })
  amountCents: number;

  @Column({ type: 'varchar', length: 3 })
  currency: string;

  @Column({ type: 'enum', enum: TabPaymentStatus, default: TabPaymentStatus.PENDING })
  status: TabPaymentStatus;

  /** Intentos de cobro. Cada uno usa su propia clave con la pasarela: si no, el reintento con otra tarjeta recibiría el rechazo anterior. */
  @Column({ type: 'int', default: 0 })
  attempts: number;

  @Column({ type: 'varchar', length: 30, nullable: true })
  provider: string | null;

  /** Id del cobro del último intento en la pasarela: con él se asocian los webhooks y se hace la devolución. */
  @Column({ name: 'provider_charge_id', type: 'varchar', nullable: true })
  providerChargeId: string | null;

  @Column({ name: 'provider_refund_id', type: 'varchar', nullable: true })
  providerRefundId: string | null;

  /** Por qué se rechazó el último intento (se borra al aprobarse). */
  @Column({ name: 'failure_reason', type: 'varchar', length: 200, nullable: true })
  failureReason: string | null;

  /**
   * La cuenta se anuló mientras la pasarela estaba cobrando (PROCESSING). No se puede cortar un cobro en curso: se
   * anota acá, y cuando llega el resultado se devuelve (si se aprobó) o se anula (si se rechazó).
   */
  @Column({ name: 'cancel_requested_at', type: 'timestamptz', nullable: true })
  cancelRequestedAt: Date | null;

  @Column({ name: 'paid_at', type: 'timestamptz', nullable: true })
  paidAt: Date | null;

  @Column({ name: 'cancelled_at', type: 'timestamptz', nullable: true })
  cancelledAt: Date | null;

  @Column({ name: 'refunded_at', type: 'timestamptz', nullable: true })
  refundedAt: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
