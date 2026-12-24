import { Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectThrottlerOptions, InjectThrottlerStorage, ThrottlerModuleOptions, ThrottlerStorage } from '@nestjs/throttler';
import { Request } from 'express';
import { AuthThrottlerGuard } from '../auth/auth-throttling';

export const TAB_WINDOW_MS = 60_000;
export const THROTTLE_TAB_IP = 'tab-ip';
export const THROTTLE_TAB_CODE = 'tab-code';

/** Intentos de pago por minuto con el mismo código desde la misma IP. */
export const TAB_PAY_LIMIT = 10;

/**
 * Límites de las rutas públicas del QR (no piden sesión).
 *
 * No están para frenar a quien prueba códigos: son 32 caracteres al azar (192 bits), adivinar uno es imposible.
 * Están para que nadie pueda usarlas para cargar a tabs, payments y la pasarela.
 * Todo un restaurante sale a internet con la misma IP (el Wi-Fi del local), así que el límite fino es
 * por IP + código (una mesa) y el de la IP sola es generoso:
 *  - tab-code: 60 pedidos por minuto (la página consulta cada 2 segundos mientras espera el pago); pagar, 10.
 *  - tab-ip: 300 por minuto sumando todos los códigos.
 */
export const tabThrottlerOptions: ThrottlerModuleOptions = {
  throttlers: [
    { name: THROTTLE_TAB_IP, limit: 300, ttl: TAB_WINDOW_MS },
    {
      name: THROTTLE_TAB_CODE,
      limit: 60,
      ttl: TAB_WINDOW_MS,
      getTracker: (req) => {
        const { ip, params } = req as Pick<Request, 'ip' | 'params'>;
        return `${ip}|${String(params?.code ?? '')}`;
      },
    },
  ],
  errorMessage: 'Demasiados pedidos. Esperá un minuto y volvé a probar.',
};

/**
 * El ThrottlerModule es global y lo configura auth con sus límites: un segundo forRoot chocaría con ese.
 * Este guard trae sus propias opciones y comparte el almacenamiento (las claves llevan el nombre de la ruta,
 * así que los contadores no se mezclan). El 429 sale con el formato de error de siempre.
 */
@Injectable()
export class TabThrottlerGuard extends AuthThrottlerGuard {
  // Mismo orden de parámetros que ThrottlerGuard: Nest anota cada inyección por posición y la subclase hereda
  // las anotaciones de la base. Las opciones globales (las de auth) llegan y se ignoran.
  constructor(@InjectThrottlerOptions() _globalOptions: ThrottlerModuleOptions, @InjectThrottlerStorage() storage: ThrottlerStorage, reflector: Reflector) {
    super(tabThrottlerOptions, storage, reflector);
  }
}
