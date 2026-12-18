import { Body, Controller, Get, HttpStatus, NotFoundException, Param, Post, Res } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadGatewayResponse,
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { Response } from 'express';
import { PayDto } from '../payments/dto/pay.dto';
import { IdempotencyKeyHeader } from '../payments/idempotency-key.decorator';
import { PAY_TOKEN_PATTERN, TabPaymentDto } from './dto/tab-payment.dto';
import { TabPaymentsService } from './tab-payments.service';

/** Un código mal formado es un código que no existe: mismo 404, sin ir a la base. */
function checkToken(payToken: string): string {
  if (!PAY_TOKEN_PATTERN.test(payToken)) throw new NotFoundException('No hay nada para pagar con este código');
  return payToken;
}

/**
 * Pago de la cuenta con el QR. **Sin JWT**: paga cualquiera que tenga el código (24 bytes al azar, imposible de
 * adivinar), como un link de pago. El límite de pedidos para frenar a quien pruebe códigos lo pone el BFF.
 */
@ApiTags('tab-payments')
@Controller('tab-payments')
export class TabPaymentsController {
  constructor(private readonly tabPayments: TabPaymentsService) {}

  @Get(':payToken')
  @ApiOperation({ summary: 'Estado del cobro de una cuenta', description: 'Para mostrar si falta pagar, si el último intento se rechazó o si ya está paga.' })
  @ApiOkResponse({ type: TabPaymentDto })
  @ApiNotFoundResponse({ description: 'El código no existe, la cuenta se anuló o el cobro todavía no se creó (unos instantes después de cerrarla)' })
  findOne(@Param('payToken') payToken: string) {
    return this.tabPayments.findByToken(checkToken(payToken));
  }

  @Post(':payToken/pay')
  @ApiOperation({
    summary: 'Pagar la cuenta',
    description:
      'Cobra lo que falta pagar de la cuenta. **Idempotency-Key obligatorio**, igual que al pagar la seña. ' +
      '200: aprobado (SUCCEEDED) o rechazado (PENDING con failureReason: se puede probar con otro medio de pago, con una clave nueva). ' +
      '202: la pasarela todavía no resolvió (PROCESSING); el resultado se consulta con el GET.',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true, description: 'Entre 8 y 100 caracteres. Ej: un UUID' })
  @ApiOkResponse({ type: TabPaymentDto, description: 'Intento resuelto: SUCCEEDED, o PENDING con el motivo del rechazo' })
  @ApiAcceptedResponse({ type: TabPaymentDto, description: 'La pasarela todavía no resolvió (PROCESSING)' })
  @ApiBadRequestResponse({ description: 'Falta o es inválido el Idempotency-Key, o el token' })
  @ApiNotFoundResponse({ description: 'El código no existe o la cuenta se anuló' })
  @ApiConflictResponse({ description: 'La cuenta ya está paga o hay un pago en curso' })
  @ApiUnprocessableEntityResponse({ description: 'Ese Idempotency-Key ya se usó con otro pedido' })
  @ApiBadGatewayResponse({ description: 'La pasarela no respondió. No se cobró nada; se puede reintentar con la misma clave' })
  async pay(
    @Param('payToken') payToken: string,
    @Body() dto: PayDto,
    @IdempotencyKeyHeader() idempotencyKey: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TabPaymentDto> {
    const result = await this.tabPayments.pay(checkToken(payToken), dto.token, idempotencyKey);
    res.status(result.status === 202 ? HttpStatus.ACCEPTED : HttpStatus.OK);
    if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
    return result.body;
  }
}
