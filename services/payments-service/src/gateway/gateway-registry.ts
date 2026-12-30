import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PaymentGateway } from './payment-gateway';

/**
 * Las pasarelas habilitadas (PAYMENT_PROVIDERS), por nombre. Puede haber varias a la vez: en la demo conviven la
 * simulada (con sus tarjetas que muestran fallas) y Mercado Pago en modo prueba, y quien paga elige.
 *
 * La regla que importa: **un pago se devuelve y se concilia con la pasarela que lo cobró** (la guarda en `provider`),
 * no con "la pasarela de ahora". Si mañana se deshabilita una, sus pagos viejos dejan de poder devolverse: por eso
 * `get` falla fuerte en vez de caer en otra.
 */
export class GatewayRegistry {
  private readonly byName: ReadonlyMap<string, PaymentGateway>;

  /** La primera es la predeterminada: la que se usa si el pedido de cobro no elige. */
  constructor(gateways: PaymentGateway[]) {
    if (gateways.length === 0) throw new Error('No hay ninguna pasarela de pagos habilitada');
    this.byName = new Map(gateways.map((g) => [g.name, g]));
  }

  get names(): string[] {
    return [...this.byName.keys()];
  }

  /** La pasarela con la que se cobró un pago. Si no está habilitada es un error de configuración, no del cliente. */
  get(name: string): PaymentGateway {
    const gateway = this.byName.get(name);
    if (!gateway) throw new Error(`La pasarela "${name}" no está habilitada (PAYMENT_PROVIDERS=${this.names.join(',')})`);
    return gateway;
  }

  /** La que eligió quien paga (o la predeterminada). Una que no está habilitada es un pedido inválido: 400. */
  forCharge(name?: string): PaymentGateway {
    if (!name) return this.byName.values().next().value as PaymentGateway;
    const gateway = this.byName.get(name);
    if (!gateway) throw new BadRequestException(`La pasarela "${name}" no está habilitada. Opciones: ${this.names.join(', ')}`);
    return gateway;
  }

  /** A qué pasarela le corresponde un webhook. Una que no está habilitada no tiene endpoint: 404. */
  forWebhook(name: string): PaymentGateway {
    const gateway = this.byName.get(name);
    if (!gateway) throw new NotFoundException(`La pasarela "${name}" no está habilitada`);
    return gateway;
  }

  /** Nest solo avisa del apagado al provider (este registro): se lo pasamos a cada pasarela (la simulada cancela sus webhooks). */
  onModuleDestroy(): void {
    for (const gateway of this.byName.values()) (gateway as Partial<{ onModuleDestroy(): void }>).onModuleDestroy?.();
  }
}
