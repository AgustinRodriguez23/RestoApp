import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomBytes } from 'node:crypto';
import { DataSource, EntityManager, In, QueryFailedError, Repository } from 'typeorm';
import { ReservationsClient } from '../clients/reservations.client';
import { RestaurantsClient } from '../clients/restaurants.client';
import { PoisonMessageError } from '../messaging/event-envelope';
import { OutboxService } from '../messaging/outbox.service';
import { JwtPayload } from '../security/jwt-payload';
import { Role } from '../security/role.enum';
import { AddTabItemDto, ListTabsQueryDto, OpenTabDto } from './dto/tabs.dto';
import { TabItem } from './entities/tab-item.entity';
import { ACTIVE_STATUSES, TabStatus } from './entities/tab-status.enum';
import { Tab } from './entities/tab.entity';
import { TabCancelledData, TabClosedData, TabEvents, TabPaidData, TabPaymentSucceededData } from './tab-events';

/** Una cuenta con sus platos y los totales, tal como la ve el dueño. */
export interface TabView {
  id: string;
  restaurantId: string;
  restaurantName: string;
  tableNumber: number;
  reservationId: string | null;
  customerName: string | null;
  status: TabStatus;
  currency: string;
  items: TabItem[];
  /** Suma de los platos (al cerrar queda fija). */
  totalCents: number;
  depositCents: number;
  /** Lo que falta pagar: total − seña, nunca menos de 0. */
  amountDueCents: number;
  /** El código del QR (solo desde que se cierra). */
  payToken: string | null;
  openedAt: Date;
  closedAt: Date | null;
  paidAt: Date | null;
  cancelledAt: Date | null;
}

/** Lo que ve quien escanea el QR: el detalle y el total. Nada del dueño ni del cliente. */
export interface PublicTabView {
  restaurantName: string;
  tableNumber: number;
  status: TabStatus;
  currency: string;
  items: { name: string; variantName: string | null; unitPriceCents: number; quantity: number }[];
  totalCents: number;
  depositCents: number;
  amountDueCents: number;
}

/** Una reserva cuya seña ya se pagó y la gente ya puede estar sentada. */
const OPENABLE_RESERVATION_STATUSES = ['CONFIRMED', 'COMPLETED'];
const MAX_ITEMS_PER_TAB = 100;

const isUniqueViolation = (error: unknown, constraint: string) =>
  error instanceof QueryFailedError &&
  (error.driverError as { code?: string; constraint?: string } | undefined)?.code === '23505' &&
  (error.driverError as { constraint?: string }).constraint === constraint;

@Injectable()
export class TabsService {
  private readonly logger = new Logger(TabsService.name);
  private readonly currency: string;

  constructor(
    @InjectRepository(Tab) private readonly tabs: Repository<Tab>,
    @InjectRepository(TabItem) private readonly items: Repository<TabItem>,
    private readonly dataSource: DataSource,
    private readonly outbox: OutboxService,
    private readonly restaurants: RestaurantsClient,
    private readonly reservations: ReservationsClient,
    config: ConfigService,
  ) {
    this.currency = config.get<string>('TAB_CURRENCY') || 'ARS';
  }

  /**
   * Abre la cuenta de una mesa. Desde una reserva, la mesa y la seña salen de ella (se le pregunta a
   * reservations-service con el token del dueño). Sin reserva, la mesa tiene que existir en el restaurante.
   */
  async open(user: JwtPayload, dto: OpenTabDto, authorization: string): Promise<TabView> {
    if ((dto.reservationId === undefined) === (dto.tableNumber === undefined)) {
      throw new BadRequestException('Indicá la reserva o la mesa (una de las dos)');
    }
    const restaurant = await this.ownedRestaurant(dto.restaurantId, user);

    let tableNumber: number;
    let depositCents = 0;
    let customerName: string | null = null;
    if (dto.reservationId) {
      const reservation = await this.reservations.getReservation(dto.reservationId, authorization);
      if (reservation.restaurantId !== restaurant.id) throw new NotFoundException('Reserva no encontrada');
      if (!OPENABLE_RESERVATION_STATUSES.includes(reservation.status)) {
        throw new ConflictException('Solo se puede abrir la cuenta de una reserva confirmada (con la seña paga)');
      }
      tableNumber = reservation.tableNumber;
      depositCents = reservation.depositCents;
      customerName = reservation.customerName;
    } else {
      tableNumber = dto.tableNumber!;
      if (!restaurant.tables.some((table) => table.number === tableNumber)) {
        throw new BadRequestException(`El restaurante no tiene una mesa ${tableNumber}`);
      }
    }

    try {
      const tab = await this.tabs.save(
        this.tabs.create({
          restaurantId: restaurant.id,
          restaurantName: (restaurant.name || 'Restaurante').slice(0, 100),
          ownerId: restaurant.ownerId,
          tableNumber,
          reservationId: dto.reservationId ?? null,
          customerName: customerName?.slice(0, 100) ?? null,
          depositCents,
          currency: this.currency,
        }),
      );
      return this.view(tab, []);
    } catch (error) {
      // Las reglas las decide PostgreSQL (índices únicos parciales): dos aperturas simultáneas no pasan las dos
      if (isUniqueViolation(error, 'tabs_one_active_per_table')) {
        throw new ConflictException(`La mesa ${tableNumber} ya tiene una cuenta abierta`);
      }
      if (isUniqueViolation(error, 'tabs_one_per_reservation')) {
        throw new ConflictException('Esa reserva ya tiene su cuenta');
      }
      throw error;
    }
  }

  /** Las cuentas de un restaurante del dueño. Sin filtro de estado: las activas (abiertas y esperando el pago). */
  async list(user: JwtPayload, query: ListTabsQueryDto): Promise<TabView[]> {
    await this.ownedRestaurant(query.restaurantId, user);
    const tabs = await this.tabs.find({
      where: { restaurantId: query.restaurantId, status: query.status ?? In([...ACTIVE_STATUSES]) },
      order: { openedAt: 'DESC' },
      take: query.limit ?? 50,
    });
    const items = tabs.length ? await this.items.find({ where: { tabId: In(tabs.map((t) => t.id)) }, order: { createdAt: 'ASC' } }) : [];
    return tabs.map((tab) => this.view(tab, items.filter((item) => item.tabId === tab.id)));
  }

  async get(user: JwtPayload, id: string): Promise<TabView> {
    const tab = await this.ownedTab(id, user);
    return this.view(tab, await this.itemsOf(id));
  }

  /** Agrega un plato copiando nombre, variante y precio de la carta en ese momento. */
  async addItem(user: JwtPayload, id: string, dto: AddTabItemDto): Promise<TabView> {
    const tab = await this.ownedTab(id, user);
    this.assertOpen(tab);

    const dish = (await this.restaurants.getMenuItems(tab.restaurantId)).find((item) => item.id === dto.menuItemId);
    if (!dish) throw new NotFoundException('Ese plato no está en la carta');
    if (!dish.available) throw new ConflictException(`"${dish.name}" está pausado en la carta`);
    const variant = dto.variantName === undefined ? undefined : dish.variants.find((v) => v.name === dto.variantName);
    if (dto.variantName !== undefined && !variant) throw new BadRequestException(`"${dish.name}" no tiene la variante "${dto.variantName}"`);

    await this.dataSource.transaction(async (manager) => {
      // Con la fila bloqueada: si otro pedido la cierra a la vez, uno espera al otro y no entra un plato en una cuenta cerrada
      const locked = await this.lock(manager, id);
      this.assertOpen(locked);
      if ((await manager.count(TabItem, { where: { tabId: id } })) >= MAX_ITEMS_PER_TAB) {
        throw new ConflictException(`Una cuenta puede tener hasta ${MAX_ITEMS_PER_TAB} renglones`);
      }
      await manager.insert(TabItem, {
        tabId: id,
        menuItemId: dish.id,
        name: dish.name.slice(0, 100),
        variantName: variant?.name ?? null,
        unitPriceCents: Math.max(0, dish.priceCents + (variant?.priceDeltaCents ?? 0)),
        quantity: dto.quantity,
      });
      await manager.update(Tab, { id }, { updatedAt: new Date() });
    });
    return this.get(user, id);
  }

  async removeItem(user: JwtPayload, id: string, itemId: string): Promise<TabView> {
    await this.ownedTab(id, user);
    await this.dataSource.transaction(async (manager) => {
      this.assertOpen(await this.lock(manager, id));
      const result = await manager.delete(TabItem, { id: itemId, tabId: id });
      if (!result.affected) throw new NotFoundException('Ese plato no está en la cuenta');
    });
    return this.get(user, id);
  }

  /**
   * Cierra la cuenta: el total queda fijo, se descuenta la seña y se genera el código del QR. Si la seña cubre todo,
   * queda paga en el acto. El evento (tab.closed o tab.paid) sale en la misma transacción (outbox).
   */
  async close(user: JwtPayload, id: string): Promise<TabView> {
    await this.ownedTab(id, user);
    await this.dataSource.transaction(async (manager) => {
      const tab = await this.lock(manager, id);
      this.assertOpen(tab);
      const items = await manager.find(TabItem, { where: { tabId: id } });
      if (items.length === 0) throw new BadRequestException('La cuenta está vacía: agregá algún plato antes de cerrarla');

      const totalCents = this.sum(items);
      const amountDueCents = Math.max(0, totalCents - tab.depositCents);
      const now = new Date();
      const coveredByDeposit = amountDueCents === 0;
      const payToken = randomBytes(24).toString('base64url');
      await manager.update(
        Tab,
        { id },
        {
          status: coveredByDeposit ? TabStatus.PAID : TabStatus.CLOSED,
          totalCents,
          amountDueCents,
          payToken,
          closedAt: now,
          paidAt: coveredByDeposit ? now : null,
        },
      );
      const base = this.eventBase(tab);
      if (coveredByDeposit) {
        await this.outbox.enqueue(manager, TabEvents.PAID, {
          ...base,
          totalCents,
          depositCents: tab.depositCents,
          amountPaidCents: 0,
        } satisfies TabPaidData);
      } else {
        await this.outbox.enqueue(manager, TabEvents.CLOSED, {
          ...base,
          totalCents,
          depositCents: tab.depositCents,
          amountDueCents,
          payToken,
        } satisfies TabClosedData);
      }
    });
    this.logger.log(`Cuenta ${id} cerrada`);
    return this.get(user, id);
  }

  /**
   * payments-service cobró la cuenta: queda paga y sale tab.paid (el aviso al dueño). Corre en la transacción del
   * consumidor, con la fila bloqueada: si el dueño la está anulando en ese momento, uno espera al otro.
   * - Ya PAID: el evento está repetido, no hace nada.
   * - CANCELLED: el dueño la anuló justo antes. payments-service también recibe la anulación y devuelve el pago,
   *   así que acá no se toca: la cuenta sigue anulada.
   */
  async markPaid(manager: EntityManager, data: TabPaymentSucceededData): Promise<void> {
    const tab = await manager.findOne(Tab, { where: { id: data.tabId }, lock: { mode: 'pessimistic_write' } });
    if (!tab) throw new PoisonMessageError(`la cuenta ${data.tabId} no existe`);
    if (tab.status === TabStatus.PAID) return;
    if (tab.status === TabStatus.CANCELLED) {
      this.logger.warn(`Se cobró la cuenta ${tab.id}, que ya estaba anulada: payments-service devuelve el pago`);
      return;
    }
    // Un cobro solo existe desde que la cuenta se cierra: una cuenta abierta con un pago es un error de datos
    if (tab.status !== TabStatus.CLOSED) throw new PoisonMessageError(`la cuenta ${tab.id} está ${tab.status}: no puede tener un pago`);
    if (data.amountCents !== tab.amountDueCents) {
      this.logger.warn(`La cuenta ${tab.id} se cobró por ${data.amountCents} y debía ${tab.amountDueCents}`);
    }

    await manager.update(Tab, { id: tab.id }, { status: TabStatus.PAID, paidAt: new Date() });
    await this.outbox.enqueue(manager, TabEvents.PAID, {
      ...this.eventBase(tab),
      totalCents: tab.totalCents ?? 0,
      depositCents: tab.depositCents,
      amountPaidCents: data.amountCents,
    } satisfies TabPaidData);
    this.logger.log(`Cuenta ${tab.id} paga (mesa ${tab.tableNumber})`);
  }

  /** Anula una cuenta que todavía no se pagó (el cliente se fue sin pagar, se abrió por error...). Libera la mesa. */
  async cancel(user: JwtPayload, id: string): Promise<TabView> {
    await this.ownedTab(id, user);
    await this.dataSource.transaction(async (manager) => {
      const tab = await this.lock(manager, id);
      if (tab.status !== TabStatus.OPEN && tab.status !== TabStatus.CLOSED) {
        throw new ConflictException(tab.status === TabStatus.PAID ? 'La cuenta ya está paga' : 'La cuenta ya está anulada');
      }
      await manager.update(Tab, { id }, { status: TabStatus.CANCELLED, cancelledAt: new Date() });
      await this.outbox.enqueue(manager, TabEvents.CANCELLED, {
        ...this.eventBase(tab),
        previousStatus: tab.status,
      } satisfies TabCancelledData);
    });
    return this.get(user, id);
  }

  /** Lo que ve quien escanea el QR. Sin sesión: el código largo y al azar es la llave. */
  async getPublic(payToken: string): Promise<PublicTabView> {
    const tab = await this.tabs.findOneBy({ payToken });
    // Una cuenta anulada ya no se puede pagar: para quien escanea, es como si no existiera
    if (!tab || tab.status === TabStatus.CANCELLED) throw new NotFoundException('Cuenta no encontrada');
    const view = this.view(tab, await this.itemsOf(tab.id));
    return {
      restaurantName: view.restaurantName,
      tableNumber: view.tableNumber,
      status: view.status,
      currency: view.currency,
      items: view.items.map(({ name, variantName, unitPriceCents, quantity }) => ({ name, variantName, unitPriceCents, quantity })),
      totalCents: view.totalCents,
      depositCents: view.depositCents,
      amountDueCents: view.amountDueCents,
    };
  }

  // ---- ayudas ----

  /** El restaurante, si es del usuario. Si no (o no es dueño), 404: no se revela que existe. */
  private async ownedRestaurant(restaurantId: string, user: JwtPayload) {
    if (user.role !== Role.RESTAURANT_OWNER) throw new NotFoundException('Restaurante no encontrado');
    const restaurant = await this.restaurants.getRestaurant(restaurantId);
    if (restaurant.ownerId !== user.sub) throw new NotFoundException('Restaurante no encontrado');
    return restaurant;
  }

  /** La cuenta, si es de un restaurante del usuario (el dueño se copió al abrirla). Si no, 404. */
  private async ownedTab(id: string, user: JwtPayload): Promise<Tab> {
    const tab = await this.tabs.findOneBy({ id });
    if (!tab || tab.ownerId !== user.sub || user.role !== Role.RESTAURANT_OWNER) throw new NotFoundException('Cuenta no encontrada');
    return tab;
  }

  private async lock(manager: EntityManager, id: string): Promise<Tab> {
    const tab = await manager.findOne(Tab, { where: { id }, lock: { mode: 'pessimistic_write' } });
    if (!tab) throw new NotFoundException('Cuenta no encontrada');
    return tab;
  }

  private assertOpen(tab: Tab): void {
    if (tab.status !== TabStatus.OPEN) throw new ConflictException('La cuenta ya está cerrada: no se puede modificar');
  }

  private itemsOf(tabId: string): Promise<TabItem[]> {
    return this.items.find({ where: { tabId }, order: { createdAt: 'ASC' } });
  }

  private sum(items: TabItem[]): number {
    return items.reduce((total, item) => total + item.unitPriceCents * item.quantity, 0);
  }

  private eventBase(tab: Tab) {
    return {
      tabId: tab.id,
      restaurantId: tab.restaurantId,
      restaurantName: tab.restaurantName,
      ownerId: tab.ownerId,
      tableNumber: tab.tableNumber,
      currency: tab.currency,
      reservationId: tab.reservationId,
    };
  }

  /** Mientras está abierta, los totales salen de los platos; desde que se cierra, de lo que quedó fijo. */
  private view(tab: Tab, items: TabItem[]): TabView {
    const totalCents = tab.totalCents ?? this.sum(items);
    return {
      id: tab.id,
      restaurantId: tab.restaurantId,
      restaurantName: tab.restaurantName,
      tableNumber: tab.tableNumber,
      reservationId: tab.reservationId,
      customerName: tab.customerName,
      status: tab.status,
      currency: tab.currency,
      items,
      totalCents,
      depositCents: tab.depositCents,
      amountDueCents: tab.amountDueCents ?? Math.max(0, totalCents - tab.depositCents),
      payToken: tab.payToken,
      openedAt: tab.openedAt,
      closedAt: tab.closedAt,
      paidAt: tab.paidAt,
      cancelledAt: tab.cancelledAt,
    };
  }
}
