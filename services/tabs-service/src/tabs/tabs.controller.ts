import { Body, Controller, Delete, Get, Headers, HttpCode, HttpStatus, NotFoundException, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { CurrentUser } from '../security/current-user.decorator';
import { JwtAuthGuard } from '../security/jwt-auth.guard';
import { JwtPayload } from '../security/jwt-payload';
import { AddTabItemDto, ListTabsQueryDto, OpenTabDto, PAY_TOKEN_PATTERN } from './dto/tabs.dto';
import { TabsService } from './tabs.service';

/** Las cuentas, del lado del dueño. Todo se filtra por el dueño del token: la cuenta de otro responde 404. */
@ApiTags('tabs')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@ApiUnauthorizedResponse({ description: 'Token faltante, inválido o expirado' })
@ApiNotFoundResponse({ description: 'No existe, o no es de un restaurante tuyo' })
@Controller('tabs')
export class TabsController {
  constructor(private readonly tabs: TabsService) {}

  @Post()
  @ApiOperation({ summary: 'Abrir la cuenta de una mesa: desde una reserva confirmada o en una mesa sin reserva' })
  @ApiCreatedResponse({ description: 'La cuenta, abierta y vacía' })
  @ApiBadRequestResponse({ description: 'Falta la reserva o la mesa (o vinieron las dos), o la mesa no existe' })
  @ApiConflictResponse({ description: 'La mesa ya tiene una cuenta activa, la reserva ya tiene la suya, o la reserva no está confirmada' })
  open(@CurrentUser() user: JwtPayload, @Body() dto: OpenTabDto, @Headers('authorization') authorization: string) {
    return this.tabs.open(user, dto, authorization);
  }

  @Get()
  @ApiOperation({ summary: 'Las cuentas de un restaurante tuyo (sin filtro: las abiertas y las que esperan el pago)' })
  @ApiOkResponse({ description: 'Las cuentas, de la más nueva a la más vieja, con sus platos y totales' })
  list(@CurrentUser() user: JwtPayload, @Query() query: ListTabsQueryDto) {
    return this.tabs.list(user, query);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Una cuenta, con sus platos y totales' })
  get(@CurrentUser() user: JwtPayload, @Param('id', ParseUUIDPipe) id: string) {
    return this.tabs.get(user, id);
  }

  @Post(':id/items')
  @ApiOperation({ summary: 'Agregar un plato de la carta (nombre, variante y precio se copian en ese momento)' })
  @ApiConflictResponse({ description: 'La cuenta ya está cerrada, o el plato está pausado' })
  addItem(@CurrentUser() user: JwtPayload, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AddTabItemDto) {
    return this.tabs.addItem(user, id, dto);
  }

  @Delete(':id/items/:itemId')
  @ApiOperation({ summary: 'Quitar un plato (solo con la cuenta abierta)' })
  removeItem(
    @CurrentUser() user: JwtPayload,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
  ) {
    return this.tabs.removeItem(user, id, itemId);
  }

  @Post(':id/close')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cerrar la cuenta: fija el total, descuenta la seña y genera el código del QR' })
  @ApiBadRequestResponse({ description: 'La cuenta está vacía' })
  close(@CurrentUser() user: JwtPayload, @Param('id', ParseUUIDPipe) id: string) {
    return this.tabs.close(user, id);
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Anular una cuenta que todavía no se pagó (libera la mesa)' })
  @ApiConflictResponse({ description: 'Ya está paga o anulada' })
  cancel(@CurrentUser() user: JwtPayload, @Param('id', ParseUUIDPipe) id: string) {
    return this.tabs.cancel(user, id);
  }
}

/** Lo que ve quien escanea el QR. Sin sesión: la llave es el código largo y al azar. */
@ApiTags('tabs')
@Controller('tabs/public')
export class PublicTabsController {
  constructor(private readonly tabs: TabsService) {}

  @Get(':payToken')
  @ApiOperation({ summary: 'La cuenta de un QR: platos, total, seña y lo que falta pagar (sin datos del dueño ni del cliente)' })
  @ApiNotFoundResponse({ description: 'El código no existe o la cuenta se anuló' })
  get(@Param('payToken') payToken: string) {
    // Un código con otra forma ni se busca: no puede existir
    if (!PAY_TOKEN_PATTERN.test(payToken)) throw new NotFoundException('Cuenta no encontrada');
    return this.tabs.getPublic(payToken);
  }
}
