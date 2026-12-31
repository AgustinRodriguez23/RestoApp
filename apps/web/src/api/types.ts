/** Formas de las respuestas del BFF (lo que el frontend realmente usa). */
export interface User {
  id: string;
  email: string;
  name: string;
  role: 'CUSTOMER' | 'RESTAURANT_OWNER' | 'ADMIN';
}

export interface AuthResponse {
  accessToken: string;
  user: User;
}

/** Las cuentas de demo que puede ofrecer el servidor (GET /auth/demo). */
export type DemoRole = 'owner' | 'customer';

export interface Page<T> {
  data: T[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface OpeningHours {
  dayOfWeek: number;
  opens: string;
  closes: string;
}

export interface Restaurant {
  id: string;
  name: string;
  description?: string;
  cuisine: string;
  address: string;
  phone?: string;
  openingHours: OpeningHours[];
  tables: { number: number; capacity: number }[];
}

/** Lo que se manda para crear o modificar un restaurante. */
export interface RestaurantInput {
  name: string;
  description?: string;
  cuisine: string;
  address: string;
  phone?: string;
  openingHours: OpeningHours[];
  tables: { number: number; capacity: number }[];
}

/** Lo que se manda para crear o modificar un plato (el precio y las diferencias, en centavos). */
export interface MenuItemInput {
  category: string;
  name: string;
  description?: string;
  priceCents: number;
  allergens: string[];
  variants: { name: string; priceDeltaCents: number }[];
  available: boolean;
}

export interface MenuItem {
  id?: string;
  category: string;
  name: string;
  description?: string;
  priceCents: number;
  allergens: string[];
  variants: { name: string; priceDeltaCents: number }[];
  available: boolean;
}

/** Así devuelve la carta restaurants-service: agrupada por categoría (no una lista plana de platos). */
export interface MenuCategory {
  category: string;
  items: MenuItem[];
}

export interface AvailabilitySlot {
  startsAt: string;
  endsAt: string;
  availableTables: number;
}

export interface Availability {
  restaurantId: string;
  date: string;
  partySize: number;
  durationMinutes: number;
  timeZone: string;
  slots: AvailabilitySlot[];
}

export interface Warning {
  section: string;
  message: string;
}

export interface RestaurantOverview {
  restaurant: Restaurant;
  menu: MenuCategory[] | null;
  availability: Availability | null;
  warnings: Warning[];
}

export type ReservationStatus = 'PENDING_PAYMENT' | 'CONFIRMED' | 'CANCELLED' | 'EXPIRED' | 'COMPLETED' | 'NO_SHOW';

export type PaymentStatus = 'PENDING' | 'PROCESSING' | 'SUCCEEDED' | 'FAILED' | 'EXPIRED' | 'CANCELLED' | 'REFUNDED';

export interface Payment {
  id: string;
  status: PaymentStatus;
  amountCents: number;
  currency: string;
  expiresAt: string;
  failureReason: string | null;
}

/** Pasarela habilitada en el servidor. publicKey: la clave pública que necesita su formulario (no es secreta). */
export interface PaymentGateway {
  name: string;
  publicKey?: string;
}

export type CardPaymentType = 'credit_card' | 'debit_card' | 'prepaid_card';

/** Lo que el formulario de la pasarela informa de la tarjeta. El número nunca: queda dentro del token. */
export interface CardDetails {
  paymentMethodId: string;
  paymentTypeId: CardPaymentType;
  installments: number;
  payerEmail: string;
  payerIdentification?: { type: string; number: string };
}

export interface Reservation {
  id: string;
  restaurantId: string;
  restaurant: { id: string; name: string } | null;
  tableNumber: number;
  partySize: number;
  startsAt: string;
  endsAt: string;
  status: ReservationStatus;
  depositCents: number;
  expiresAt: string | null;
  notes: string | null;
  payment: Payment | null;
}

/** Una reserva vista por el dueño del local: trae el nombre del cliente (null en reservas anteriores a este dato). */
export interface OwnerReservation {
  id: string;
  restaurantId: string;
  tableNumber: number;
  customerName: string | null;
  partySize: number;
  startsAt: string;
  endsAt: string;
  status: ReservationStatus;
  depositCents: number;
  notes: string | null;
}

/** Cuántas reservas hay en un día, por estado (los seis estados siempre están, en 0 si no hay). */
export interface DaySummary {
  date: string;
  total: number;
  byStatus: Record<ReservationStatus, number>;
}

export interface CreateReservationInput {
  restaurantId: string;
  partySize: number;
  startsAt: string;
  notes?: string;
}

export type NotificationType =
  | 'RESERVATION_CONFIRMED'
  | 'RESERVATION_CANCELLED_BY_RESTAURANT'
  | 'RESERVATION_PAYMENT_FAILED'
  | 'RESERVATION_EXPIRED'
  | 'DEPOSIT_REFUNDED'
  | 'OWNER_NEW_RESERVATION'
  | 'OWNER_RESERVATION_CANCELLED'
  | 'OWNER_TAB_PAID'
  | 'OWNER_REQUEST_APPROVED'
  | 'OWNER_REQUEST_REJECTED';

export interface AppNotification {
  id: string;
  type: NotificationType;
  title: string;
  body: string;
  /** null en los avisos que no son de una reserva (la solicitud para ser dueño). */
  reservationId: string | null;
  restaurantId: string | null;
  read: boolean;
  readAt: string | null;
  createdAt: string;
}

/** La lista trae además cuántas hay sin leer en total (no solo en esta página). */
export interface NotificationsPage extends Page<AppNotification> {
  unreadCount: number;
}

export type OwnerRequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

/** Pedido de un cliente para ser dueño de restaurante. applicant viene solo en el listado del admin. */
export interface OwnerRequest {
  id: string;
  status: OwnerRequestStatus;
  restaurantName: string;
  address: string;
  phone: string;
  message: string | null;
  rejectionReason: string | null;
  createdAt: string;
  reviewedAt: string | null;
  applicant?: { id: string; email: string; name: string };
}

export interface OwnerRequestInput {
  restaurantName: string;
  address: string;
  phone: string;
  message?: string;
}

/** Cuenta de una mesa: OPEN (cargando platos) → CLOSED (esperando el pago del QR) → PAID. CANCELLED la anula el dueño. */
export type TabStatus = 'OPEN' | 'CLOSED' | 'PAID' | 'CANCELLED';

export interface TabItem {
  id: string;
  menuItemId: string;
  name: string;
  variantName: string | null;
  /** El precio de la carta en el momento de cargarlo (si después cambia la carta, la cuenta no cambia). */
  unitPriceCents: number;
  quantity: number;
}

/** Una cuenta vista por el dueño. */
export interface Tab {
  id: string;
  restaurantId: string;
  restaurantName: string;
  tableNumber: number;
  reservationId: string | null;
  customerName: string | null;
  status: TabStatus;
  currency: string;
  items: TabItem[];
  totalCents: number;
  depositCents: number;
  /** Lo que falta pagar: total − seña, nunca menos de 0. */
  amountDueCents: number;
  /** El código del QR (solo desde que se cierra). */
  payToken: string | null;
  openedAt: string;
  closedAt: string | null;
  paidAt: string | null;
}

/** Lo que ve quien escanea el QR: el detalle y el total, nada del dueño ni del cliente. */
export interface PublicTab {
  restaurantName: string;
  tableNumber: number;
  status: TabStatus;
  currency: string;
  items: Pick<TabItem, 'name' | 'variantName' | 'unitPriceCents' | 'quantity'>[];
  totalCents: number;
  depositCents: number;
  amountDueCents: number;
}

/** El cobro de una cuenta. Un rechazo la deja en PENDING con el motivo: se puede volver a intentar. */
export type TabPaymentStatus = 'PENDING' | 'PROCESSING' | 'SUCCEEDED' | 'CANCELLED' | 'REFUNDED';

export interface TabPayment {
  status: TabPaymentStatus;
  amountCents: number;
  currency: string;
  failureReason: string | null;
  paidAt: string | null;
  refundedAt: string | null;
}

/** GET /tabs/:code: la cuenta y su cobro juntos. payment es null mientras el cobro se prepara (o si no hay nada que cobrar). */
export interface PublicTabPage {
  tab: PublicTab;
  payment: TabPayment | null;
  warnings: Warning[];
}
