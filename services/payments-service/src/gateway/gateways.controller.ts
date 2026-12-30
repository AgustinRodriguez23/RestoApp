import { Controller, Get } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { GatewayRegistry } from './gateway-registry';

export class GatewayInfoDto {
  @ApiProperty({ example: 'mercadopago' })
  name: string;

  @ApiPropertyOptional({ example: 'TEST-0000-public-key', description: 'Solo Mercado Pago: la credencial PÚBLICA para su formulario' })
  publicKey?: string;
}

/**
 * Qué pasarelas puede elegir quien paga. **Sin JWT**: la usa también la página pública de pago de la mesa, y no
 * expone nada secreto (la public key de Mercado Pago es pública por diseño: va en el navegador).
 *
 * Sale de payments-service y no de una variable del front: así la misma imagen del front sirve en cualquier entorno,
 * y la lista no puede desfasarse de lo que realmente acepta el cobro.
 */
@ApiTags('gateways')
@Controller('gateways')
export class GatewaysController {
  constructor(private readonly gateways: GatewayRegistry) {}

  @Get()
  @ApiOperation({ summary: 'Pasarelas habilitadas', description: 'La primera es la predeterminada.' })
  @ApiOkResponse({ type: GatewayInfoDto, isArray: true })
  list(): GatewayInfoDto[] {
    return this.gateways.names.map((name) => ({ ...this.gateways.get(name).publicConfig, name }));
  }
}
