import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiNotFoundResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { ParseObjectIdPipe } from '../common/pipes/parse-object-id.pipe';
import { Ctx } from '../security/call-context.decorator';
import { JwtAuthGuard } from '../security/jwt-auth.guard';
import { CallContext, UpstreamClient } from '../upstream/upstream-client';
import { AddTabItemDto, ListTabsQueryDto, OpenTabDto } from './dto/tabs.dto';

/**
 * Las cuentas de las mesas, desde el panel del dueño. Como el resto del panel, el BFF valida la forma y reenvía:
 * que el restaurante (o la cuenta) sea del usuario lo decide tabs-service, que responde 404 si no lo es.
 * Abrir desde una reserva necesita el token del dueño para consultarla: tabs-service lo recibe reenviado.
 */
@ApiTags('owner')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@ApiUnauthorizedResponse({ description: 'Token faltante, inválido o expirado' })
@ApiNotFoundResponse({ description: 'El restaurante o la cuenta no existen o no son tuyos' })
@Controller('owner')
export class OwnerTabsController {
  constructor(private readonly upstream: UpstreamClient) {}

  @Get('restaurants/:restaurantId/tabs')
  @ApiOperation({ summary: 'Las cuentas de un restaurante mío (sin filtro: las abiertas y las que esperan el pago)' })
  list(@Param('restaurantId', ParseObjectIdPipe) restaurantId: string, @Query() query: ListTabsQueryDto, @Ctx() ctx: CallContext) {
    return this.upstream.call('tabs', { path: '/tabs', query: { restaurantId, ...query } }, ctx);
  }

  @Post('restaurants/:restaurantId/tabs')
  @ApiOperation({ summary: 'Abrir la cuenta de una mesa: desde una reserva confirmada o en una mesa sin reserva' })
  open(@Param('restaurantId', ParseObjectIdPipe) restaurantId: string, @Body() dto: OpenTabDto, @Ctx() ctx: CallContext) {
    return this.upstream.call('tabs', { method: 'POST', path: '/tabs', body: { restaurantId, ...dto } }, ctx);
  }

  @Get('tabs/:id')
  @ApiOperation({ summary: 'Una cuenta con sus platos y totales' })
  get(@Param('id', ParseUUIDPipe) id: string, @Ctx() ctx: CallContext) {
    return this.upstream.call('tabs', { path: `/tabs/${id}` }, ctx);
  }

  @Post('tabs/:id/items')
  @ApiOperation({ summary: 'Agregar un plato de la carta (con el precio de ese momento)' })
  addItem(@Param('id', ParseUUIDPipe) id: string, @Body() dto: AddTabItemDto, @Ctx() ctx: CallContext) {
    return this.upstream.call('tabs', { method: 'POST', path: `/tabs/${id}/items`, body: dto }, ctx);
  }

  @Delete('tabs/:id/items/:itemId')
  @ApiOperation({ summary: 'Quitar un plato (solo con la cuenta abierta). Devuelve la cuenta actualizada.' })
  removeItem(@Param('id', ParseUUIDPipe) id: string, @Param('itemId', ParseUUIDPipe) itemId: string, @Ctx() ctx: CallContext) {
    return this.upstream.call('tabs', { method: 'DELETE', path: `/tabs/${id}/items/${itemId}` }, ctx);
  }

  @Post('tabs/:id/close')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cerrar la cuenta: el total queda fijo, se descuenta la seña y sale el código del QR' })
  close(@Param('id', ParseUUIDPipe) id: string, @Ctx() ctx: CallContext) {
    return this.upstream.call('tabs', { method: 'POST', path: `/tabs/${id}/close` }, ctx);
  }

  @Post('tabs/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Anular la cuenta (abierta o esperando el pago). Si alguien pagó justo antes, se le devuelve.' })
  cancel(@Param('id', ParseUUIDPipe) id: string, @Ctx() ctx: CallContext) {
    return this.upstream.call('tabs', { method: 'POST', path: `/tabs/${id}/cancel` }, ctx);
  }
}
