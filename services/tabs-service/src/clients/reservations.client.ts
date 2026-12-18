import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getJson, invalidShape, UpstreamOptions } from './upstream';

/** Lo que tabs-service necesita saber de una reserva para abrirle la cuenta. */
export interface ReservationInfo {
  id: string;
  restaurantId: string;
  tableNumber: number;
  status: string;
  depositCents: number;
  customerName: string | null;
}

/**
 * Cliente HTTP de reservations-service. Se le reenvía el token del dueño: reservations-service ya sabe que el
 * dueño del restaurante puede ver sus reservas (y responde 404 si no es el dueño), así que la regla no se duplica acá.
 */
@Injectable()
export class ReservationsClient {
  private readonly logger = new Logger(ReservationsClient.name);
  private readonly options: UpstreamOptions;

  constructor(config: ConfigService) {
    this.options = {
      name: 'reservas',
      notFound: 'Reserva no encontrada',
      baseUrl: (config.get<string>('RESERVATIONS_SERVICE_URL') ?? 'http://localhost:3003').replace(/\/+$/, ''),
      timeoutMs: Number(config.get('RESERVATIONS_SERVICE_TIMEOUT_MS') ?? 3000),
      retryDelayMs: Number(config.get('RESERVATIONS_SERVICE_RETRY_DELAY_MS') ?? 150),
    };
  }

  async getReservation(id: string, authorization: string): Promise<ReservationInfo> {
    const data = (await getJson(this.options, `/reservations/${id}`, this.logger, authorization)) as Partial<ReservationInfo> | null;
    const valid =
      !!data &&
      typeof data.id === 'string' &&
      typeof data.restaurantId === 'string' &&
      Number.isInteger(data.tableNumber) &&
      typeof data.status === 'string' &&
      Number.isInteger(data.depositCents);
    if (!valid) throw invalidShape(this.options.name);
    return {
      id: data.id!,
      restaurantId: data.restaurantId!,
      tableNumber: data.tableNumber!,
      status: data.status!,
      depositCents: data.depositCents!,
      customerName: typeof data.customerName === 'string' ? data.customerName : null,
    };
  }
}
