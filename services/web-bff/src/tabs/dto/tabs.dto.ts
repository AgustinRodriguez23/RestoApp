import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';

export const TAB_STATUSES = ['OPEN', 'CLOSED', 'PAID', 'CANCELLED'] as const;

/** El código del QR: base64url de 24 bytes al azar (32 caracteres). Con otra forma no puede existir. */
export const PAY_CODE_PATTERN = /^[A-Za-z0-9_-]{32}$/;

/** Abrir una cuenta en un restaurante mío: desde una reserva (la mesa sale de ahí) o en una mesa sin reserva. */
export class OpenTabDto {
  @ApiPropertyOptional({ description: 'La reserva del cliente sentado. Su seña se descuenta al cerrar.' })
  @IsOptional()
  @IsUUID()
  reservationId?: string;

  @ApiPropertyOptional({ example: 4, description: 'La mesa, si no hay reserva' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  tableNumber?: number;
}

export class AddTabItemDto {
  @ApiProperty({ example: '64b7f0c2a1b2c3d4e5f60719', description: 'El plato de la carta' })
  @Matches(/^[a-f0-9]{24}$/i, { message: 'menuItemId no tiene un formato válido' })
  menuItemId: string;

  @ApiPropertyOptional({ example: 'A punto', description: 'Una de las variantes del plato' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  variantName?: string;

  @ApiProperty({ minimum: 1, maximum: 50, example: 2 })
  @IsInt()
  @Min(1)
  @Max(50)
  quantity: number;
}

export class ListTabsQueryDto {
  @ApiPropertyOptional({ enum: TAB_STATUSES, description: 'Sin filtro: las activas (abiertas y esperando el pago)' })
  @IsOptional()
  @IsIn(TAB_STATUSES)
  status?: (typeof TAB_STATUSES)[number];

  @ApiPropertyOptional({ minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
