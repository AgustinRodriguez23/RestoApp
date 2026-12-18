import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getJson, invalidShape, UpstreamOptions } from './upstream';

/** Lo que tabs-service necesita saber de un restaurante. */
export interface RestaurantInfo {
  id: string;
  ownerId: string;
  name: string;
  tables: { number: number; capacity: number }[];
}

/** Un plato de la carta, con lo que se copia a la cuenta. */
export interface MenuItemInfo {
  id: string;
  name: string;
  priceCents: number;
  available: boolean;
  variants: { name: string; priceDeltaCents: number }[];
}

const isInt = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value);

/** Cliente HTTP de restaurants-service: el restaurante (dueño, nombre, mesas) y su carta. */
@Injectable()
export class RestaurantsClient {
  private readonly logger = new Logger(RestaurantsClient.name);
  private readonly options: UpstreamOptions;

  constructor(config: ConfigService) {
    this.options = {
      name: 'restaurantes',
      notFound: 'Restaurante no encontrado',
      baseUrl: (config.get<string>('RESTAURANTS_SERVICE_URL') ?? 'http://localhost:3002').replace(/\/+$/, ''),
      timeoutMs: Number(config.get('RESTAURANTS_SERVICE_TIMEOUT_MS') ?? 3000),
      retryDelayMs: Number(config.get('RESTAURANTS_SERVICE_RETRY_DELAY_MS') ?? 150),
    };
  }

  async getRestaurant(id: string): Promise<RestaurantInfo> {
    // No se confía a ciegas en lo que devuelve otro servicio: se valida la forma de lo que se usa
    const data = (await getJson(this.options, `/restaurants/${id}`, this.logger)) as Partial<RestaurantInfo> | null;
    const valid =
      !!data &&
      typeof data.id === 'string' &&
      typeof data.ownerId === 'string' &&
      Array.isArray(data.tables) &&
      data.tables.every((t) => isInt(t?.number) && isInt(t?.capacity));
    if (!valid) throw invalidShape(this.options.name);
    return {
      id: data.id!,
      ownerId: data.ownerId!,
      name: typeof data.name === 'string' ? data.name : '',
      tables: data.tables!.map(({ number, capacity }) => ({ number, capacity })),
    };
  }

  /** La carta completa (también los platos pausados: así se puede decir "está pausado" en vez de "no existe"). */
  async getMenuItems(restaurantId: string): Promise<MenuItemInfo[]> {
    const data = await getJson(this.options, `/restaurants/${restaurantId}/menu?includeUnavailable=true`, this.logger);
    if (!Array.isArray(data)) throw invalidShape(this.options.name);
    const items = data.flatMap((category: { items?: unknown }) => (Array.isArray(category?.items) ? category.items : [])) as Partial<MenuItemInfo>[];
    const valid = items.every(
      (item) =>
        typeof item?.id === 'string' &&
        typeof item.name === 'string' &&
        isInt(item.priceCents) &&
        (item.variants === undefined || (Array.isArray(item.variants) && item.variants.every((v) => typeof v?.name === 'string' && isInt(v.priceDeltaCents)))),
    );
    if (!valid) throw invalidShape(this.options.name);
    return items.map((item) => ({
      id: item.id!,
      name: item.name!,
      priceCents: item.priceCents!,
      available: item.available !== false,
      variants: (item.variants ?? []).map(({ name, priceDeltaCents }) => ({ name, priceDeltaCents })),
    }));
  }
}
