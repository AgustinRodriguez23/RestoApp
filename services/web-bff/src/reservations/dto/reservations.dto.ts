import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsEmail, IsEnum, IsIn, IsInt, IsISO8601, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { OBJECT_ID_REGEX } from '../../common/pipes/parse-object-id.pipe';

/** Copia del enum de reservations-service (el contrato entre servicios es el valor, no el código). */
export enum ReservationStatus {
  PENDING_PAYMENT = 'PENDING_PAYMENT',
  EXPIRED = 'EXPIRED',
  CONFIRMED = 'CONFIRMED',
  CANCELLED = 'CANCELLED',
  COMPLETED = 'COMPLETED',
  NO_SHOW = 'NO_SHOW',
}

export class CreateReservationDto {
  @ApiProperty({ example: '64b7f0c2a1b2c3d4e5f60718' })
  @Matches(OBJECT_ID_REGEX, { message: 'restaurantId no tiene un formato válido' })
  restaurantId: string;

  @ApiProperty({ minimum: 1, maximum: 50, example: 4 })
  @IsInt()
  @Min(1)
  @Max(50)
  partySize: number;

  @ApiProperty({ example: '2026-10-16T21:00:00-03:00', description: 'ISO 8601 con zona horaria' })
  @IsISO8601({ strict: true })
  @Matches(/(Z|[+-]\d{2}:\d{2})$/, { message: 'startsAt tiene que incluir la zona horaria (Z o ±HH:mm)' })
  startsAt: string;

  @ApiPropertyOptional({ maxLength: 300 })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  notes?: string;
}

export class ListMyReservationsQueryDto {
  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 10, minimum: 1, maximum: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;

  @ApiPropertyOptional({ enum: ReservationStatus })
  @IsOptional()
  @IsEnum(ReservationStatus)
  status?: ReservationStatus;
}

/** Los tipos de tarjeta que entrega el formulario de Mercado Pago (additionalData.paymentTypeId). Copia de payments-service. */
export const CARD_PAYMENT_TYPES = ['credit_card', 'debit_card', 'prepaid_card'] as const;

export class PayerIdentificationDto {
  @ApiProperty({ example: 'DNI' })
  @IsString()
  @MinLength(1)
  @MaxLength(20)
  type: string;

  @ApiProperty({ example: '12345678' })
  @IsString()
  @MinLength(1)
  @MaxLength(30)
  number: string;
}

/**
 * Lo que devuelve el formulario de tarjeta de Mercado Pago además del token. Las mismas reglas que en payments-service:
 * el BFF rechaza lo inválido sin molestar a nadie. El importe NO viene de acá (ni de ningún lado del navegador).
 */
export class CardDetailsDto {
  @ApiProperty({ example: 'visa', description: 'Medio de pago (payment_method_id del formulario)' })
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  paymentMethodId: string;

  @ApiProperty({ example: 'credit_card', enum: CARD_PAYMENT_TYPES, description: 'Tipo de tarjeta (additionalData.paymentTypeId del formulario)' })
  @IsIn(CARD_PAYMENT_TYPES)
  paymentTypeId: string;

  @ApiProperty({ example: 1 })
  @IsInt()
  @Min(1)
  @Max(24)
  installments: number;

  @ApiProperty({ example: 'comprador@example.com' })
  @IsEmail()
  @MaxLength(254)
  payerEmail: string;

  @ApiPropertyOptional({ type: PayerIdentificationDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => PayerIdentificationDto)
  payerIdentification?: PayerIdentificationDto;
}

/** El cuerpo para pagar, igual para la seña y para la cuenta del QR. */
export class PayReservationDto {
  @ApiPropertyOptional({
    example: 'simulated',
    description: 'Con qué pasarela pagar (una de las de `GET /payment-gateways`). Sin este campo, la predeterminada.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  provider?: string;

  @ApiProperty({
    example: 'tok_approved',
    description:
      'Medio de pago tokenizado. Con la pasarela simulada: tok_approved, tok_declined, tok_insufficient_funds, tok_error, tok_slow, ' +
      'tok_slow_declined, tok_slow_duplicate. Con Mercado Pago: el token que genera su formulario de tarjeta.',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  token: string;

  @ApiPropertyOptional({ type: CardDetailsDto, description: 'Obligatorio con Mercado Pago; la simulada no lo usa' })
  @IsOptional()
  @ValidateNested()
  @Type(() => CardDetailsDto)
  card?: CardDetailsDto;
}
