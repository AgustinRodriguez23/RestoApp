import {
  BadRequestException,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  RawBodyRequest,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Request } from 'express';
import { GatewayUnavailableError, InvalidWebhookError } from '../gateway/payment-gateway';
import { WebhooksService } from './webhooks.service';

/**
 * Endpoints a los que llama la PASARELA (no el navegador), por eso no usan JWT: se autentican con la firma de cada
 * pasarela. Necesitan el cuerpo crudo (rawBody) porque la firma se calcula sobre los bytes exactos recibidos.
 *
 * Una ruta por pasarela, porque cada una firma distinto. La de la simulada se sigue llamando /gateway (es la que ya
 * expone nginx).
 */
@ApiExcludeController()
@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  @Post('gateway')
  @HttpCode(HttpStatus.OK)
  simulated(@Req() req: RawBodyRequest<Request>) {
    return this.handle('simulated', req);
  }

  @Post('mercadopago')
  @HttpCode(HttpStatus.OK)
  mercadopago(@Req() req: RawBodyRequest<Request>) {
    return this.handle('mercadopago', req);
  }

  private async handle(provider: string, req: RawBodyRequest<Request>) {
    if (!req.rawBody) throw new BadRequestException('Falta el cuerpo del webhook');

    try {
      const result = await this.webhooks.handle(provider, { rawBody: req.rawBody, headers: req.headers, query: req.query });
      return { received: true, result };
    } catch (error) {
      if (error instanceof InvalidWebhookError) throw new UnauthorizedException(error.message);
      if (error instanceof SyntaxError) throw new BadRequestException('El cuerpo del webhook no es JSON válido');
      // No pudimos preguntarle el resultado a la pasarela: 503, y la pasarela reintenta el aviso más tarde
      if (error instanceof GatewayUnavailableError) throw new ServiceUnavailableException(error.message);
      throw error;
    }
  }
}
