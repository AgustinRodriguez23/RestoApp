import { Body, Controller, Get, HttpException, HttpStatus, NotFoundException, Param, Post, Res, UseGuards } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Response } from 'express';
import { settle, Warning } from '../common/settle';
import { PayReservationDto } from '../reservations/dto/reservations.dto';
import { IdempotencyKeyHeader } from '../reservations/idempotency-key.decorator';
import { Ctx } from '../security/call-context.decorator';
import { CallContext, UpstreamClient } from '../upstream/upstream-client';
import { PAY_CODE_PATTERN } from './dto/tabs.dto';
import { TAB_PAY_LIMIT, TAB_WINDOW_MS, TabThrottlerGuard, THROTTLE_TAB_CODE } from './tab-throttling';

export interface PublicTabPage {
  /** La cuenta (tabs-service): platos, total, seña y lo que falta pagar. */
  tab: unknown;
  /** El cobro (payments-service). null si todavía no se creó (instantes después de cerrar) o si no hay nada que cobrar. */
  payment: unknown;
  warnings: Warning[];
}

/**
 * Lo que usa quien escanea el QR de la mesa. Sin sesión: la llave es el código, largo y al azar.
 * Un código con otra forma ni se consulta (no puede existir): 404 directo, sin molestar a los servicios.
 */
@ApiTags('tabs')
@UseGuards(TabThrottlerGuard)
@ApiTooManyRequestsResponse({ description: 'Demasiados pedidos desde la misma IP' })
@Controller('tabs')
export class PublicTabsController {
  constructor(private readonly upstream: UpstreamClient) {}

  @Get(':code')
  @ApiOperation({
    summary: 'La cuenta de un QR y el estado de su cobro, en una sola respuesta',
    description:
      'Junta la cuenta (tabs-service) y el cobro (payments-service). Sin la cuenta no hay nada que mostrar: su error se propaga. ' +
      'El cobro es un complemento: `null` si todavía no existe, y `null` con un aviso en `warnings` si payments-service no respondió.',
  })
  @ApiOkResponse({ description: '{ tab, payment, warnings }' })
  @ApiNotFoundResponse({ description: 'El código no existe o la cuenta se anuló' })
  async get(@Param('code') code: string, @Ctx() ctx: CallContext): Promise<PublicTabPage> {
    this.checkCode(code);
    const [tab, payment] = await Promise.all([
      settle(this.upstream.call('tabs', { path: `/tabs/public/${code}` }, ctx)),
      settle(this.upstream.call('payments', { path: `/tab-payments/${code}` }, ctx)),
    ]);
    if (!tab.ok) throw tab.error;

    const warnings: Warning[] = [];
    if (payment.ok) return { tab: tab.value, payment: payment.value, warnings };
    // 404: el cobro se crea por un evento unos instantes después de cerrar (o no hay, si la seña cubría todo)
    const notYet = payment.error instanceof HttpException && payment.error.getStatus() === HttpStatus.NOT_FOUND;
    if (!notYet) warnings.push({ section: 'payment', message: 'No pudimos consultar el pago. Probá de nuevo en unos segundos.' });
    return { tab: tab.value, payment: null, warnings };
  }

  @Post(':code/pay')
  @Throttle({ [THROTTLE_TAB_CODE]: { limit: TAB_PAY_LIMIT, ttl: TAB_WINDOW_MS } })
  @ApiOperation({
    summary: 'Pagar la cuenta de un QR',
    description:
      'Header **Idempotency-Key** obligatorio, como al pagar la seña. 200: aprobado (SUCCEEDED) o rechazado (PENDING con `failureReason`: ' +
      'se puede reintentar con otro medio y una clave nueva). 202: la pasarela todavía no resolvió; el resultado se consulta con el GET.',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true, example: 'b1f6d3a0-5c1e-4f6e-9a55-2f1d7c1e8a10' })
  @ApiOkResponse({ description: 'Intento resuelto' })
  @ApiAcceptedResponse({ description: 'La pasarela todavía está procesando el pago' })
  async pay(
    @Param('code') code: string,
    @Body() dto: PayReservationDto,
    @IdempotencyKeyHeader() idempotencyKey: string,
    @Ctx() ctx: CallContext,
    @Res({ passthrough: true }) res: Response,
  ) {
    this.checkCode(code);
    // Un POST nunca se reintenta solo (UpstreamClient): la protección contra el doble cobro es la Idempotency-Key
    const result = await this.upstream.callWithStatus(
      'payments',
      { method: 'POST', path: `/tab-payments/${code}/pay`, body: dto, headers: { 'Idempotency-Key': idempotencyKey } },
      ctx,
    );
    res.status(result.status === 202 ? HttpStatus.ACCEPTED : HttpStatus.OK);
    if (result.headers.get('idempotent-replayed') === 'true') res.setHeader('Idempotent-Replayed', 'true');
    return result.body;
  }

  private checkCode(code: string): void {
    if (!PAY_CODE_PATTERN.test(code)) throw new NotFoundException('Cuenta no encontrada');
  }
}
