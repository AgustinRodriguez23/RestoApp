import { ApiPropertyOptional, ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { TabStatus } from '../entities/tab-status.enum';

const OBJECT_ID = /^[a-f0-9]{24}$/i;

/** Abrir una cuenta: desde una reserva (la mesa sale de ahí) o en una mesa sin reserva. Exactamente uno de los dos. */
export class OpenTabDto {
  @ApiProperty({ example: '64b7f0c2a1b2c3d4e5f60718' })
  @Matches(OBJECT_ID, { message: 'restaurantId no tiene un formato válido' })
  restaurantId: string;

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
  @Matches(OBJECT_ID, { message: 'menuItemId no tiene un formato válido' })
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
  @ApiProperty({ example: '64b7f0c2a1b2c3d4e5f60718' })
  @Matches(OBJECT_ID, { message: 'restaurantId no tiene un formato válido' })
  restaurantId: string;

  @ApiPropertyOptional({ enum: TabStatus, description: 'Sin filtro: las activas (abiertas y esperando el pago)' })
  @IsOptional()
  @IsEnum(TabStatus)
  status?: TabStatus;

  @ApiPropertyOptional({ default: 50, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 50;
}

/** El código del QR: base64url de 24 bytes al azar (32 caracteres). */
export const PAY_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/;
