import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { Tab } from './tab.entity';

/**
 * Un plato cargado en la cuenta. Nombre, variante y precio se COPIAN de la carta al agregarlo: si después el dueño
 * cambia el precio o borra el plato, la cuenta no cambia (igual que un ticket impreso).
 */
@Entity('tab_items')
@Index(['tabId'])
export class TabItem {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'tab_id', type: 'uuid' })
  tabId: string;

  @ManyToOne(() => Tab, (tab) => tab.items, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'tab_id' })
  tab?: Tab;

  /** El plato de la carta (de restaurants-service). Solo como referencia: lo que vale es la copia. */
  @Column({ name: 'menu_item_id', type: 'varchar', length: 24 })
  menuItemId: string;

  @Column({ type: 'varchar', length: 100 })
  name: string;

  @Column({ name: 'variant_name', type: 'varchar', length: 60, nullable: true })
  variantName: string | null;

  /** Precio de una unidad: el del plato más el de la variante, al momento de agregarlo. */
  @Column({ name: 'unit_price_cents', type: 'int' })
  unitPriceCents: number;

  @Column({ type: 'int' })
  quantity: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
