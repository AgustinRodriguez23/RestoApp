import { Controller, Get } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Ctx } from '../security/call-context.decorator';
import { CallContext, UpstreamClient } from '../upstream/upstream-client';

/** Una pasarela tal como la ve el navegador: su nombre y, solo Mercado Pago, la credencial PÚBLICA de su formulario. */
export interface PaymentGatewayInfo {
  name: string;
  publicKey?: string;
}

/**
 * Con qué pasarelas se puede pagar. **Sin sesión**: la usa también la página pública del QR de la mesa.
 * La lista sale de payments-service, que es el que sabe qué pasarelas cobra de verdad. El BFF solo deja pasar los
 * campos que el front necesita: si payments-service un día agrega algo, no llega al navegador sin que lo decidamos acá.
 */
@ApiTags('payments')
@Controller('payment-gateways')
export class PaymentGatewaysController {
  constructor(private readonly upstream: UpstreamClient) {}

  @Get()
  @ApiOperation({
    summary: 'Pasarelas de pago habilitadas',
    description: 'La primera es la predeterminada. Mercado Pago trae `publicKey`, la credencial pública que necesita su formulario de tarjeta.',
  })
  @ApiOkResponse({ description: '[{ name, publicKey? }]' })
  async list(@Ctx() ctx: CallContext): Promise<PaymentGatewayInfo[]> {
    const gateways = await this.upstream.call<PaymentGatewayInfo[]>('payments', { path: '/gateways' }, ctx);
    return gateways.map(({ name, publicKey }) => (publicKey ? { name, publicKey } : { name }));
  }
}
