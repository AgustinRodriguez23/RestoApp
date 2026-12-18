import { Column, CreateDateColumn, Entity, Index, OneToMany, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { TabItem } from './tab-item.entity';
import { TabStatus } from './tab-status.enum';

/**
 * La cuenta de una mesa. Las dos reglas de unicidad las garantiza PostgreSQL con índices únicos parciales, no un
 * "¿ya hay una?" en el código (que falla si dos personas abren la misma mesa a la vez):
 * - una sola cuenta activa (OPEN o CLOSED) por mesa;
 * - una sola cuenta (no anulada) por reserva.
 */
@Entity('tabs')
@Index('tabs_one_active_per_table', ['restaurantId', 'tableNumber'], { unique: true, where: `"status" IN ('OPEN', 'CLOSED')` })
@Index('tabs_one_per_reservation', ['reservationId'], { unique: true, where: `"status" <> 'CANCELLED' AND "reservation_id" IS NOT NULL` })
@Index(['restaurantId', 'openedAt'])
export class Tab {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'restaurant_id', type: 'varchar', length: 24 })
  restaurantId: string;

  /** Copia del nombre al abrirla: lo muestra la página del QR sin consultar a restaurants-service. */
  @Column({ name: 'restaurant_name', type: 'varchar', length: 100 })
  restaurantName: string;

  /** Copia del dueño al abrirla: autoriza cada operación sin consultar a restaurants-service. */
  @Column({ name: 'owner_id', type: 'varchar' })
  ownerId: string;

  @Column({ name: 'table_number', type: 'int' })
  tableNumber: number;

  /** La reserva de la que salió, o null si es una mesa sin reserva. */
  @Column({ name: 'reservation_id', type: 'uuid', nullable: true })
  reservationId: string | null;

  /** Quién reservó (copia), para el panel. Null en una mesa sin reserva. */
  @Column({ name: 'customer_name', type: 'varchar', length: 100, nullable: true })
  customerName: string | null;

  /** La seña ya pagada que se descuenta al cerrar (0 sin reserva o si la reserva no tenía seña). */
  @Column({ name: 'deposit_cents', type: 'int', default: 0 })
  depositCents: number;

  @Column({ type: 'varchar', length: 3 })
  currency: string;

  @Column({ type: 'enum', enum: TabStatus, default: TabStatus.OPEN })
  status: TabStatus;

  /** Suma de los platos, fijada al cerrar. Null mientras está abierta (se calcula de los ítems). */
  @Column({ name: 'total_cents', type: 'int', nullable: true })
  totalCents: number | null;

  /** Lo que falta pagar al cerrar: total − seña, nunca menos de 0. */
  @Column({ name: 'amount_due_cents', type: 'int', nullable: true })
  amountDueCents: number | null;

  /**
   * El código del QR, generado al cerrar. Es lo único que necesita quien paga (no hace falta cuenta): por eso es
   * largo y al azar, imposible de adivinar. Único: identifica la cuenta en la ruta pública.
   */
  @Column({ name: 'pay_token', type: 'varchar', length: 64, nullable: true, unique: true })
  payToken: string | null;

  @CreateDateColumn({ name: 'opened_at', type: 'timestamptz' })
  openedAt: Date;

  @Column({ name: 'closed_at', type: 'timestamptz', nullable: true })
  closedAt: Date | null;

  @Column({ name: 'paid_at', type: 'timestamptz', nullable: true })
  paidAt: Date | null;

  @Column({ name: 'cancelled_at', type: 'timestamptz', nullable: true })
  cancelledAt: Date | null;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;

  @OneToMany(() => TabItem, (item) => item.tab)
  items?: TabItem[];
}
