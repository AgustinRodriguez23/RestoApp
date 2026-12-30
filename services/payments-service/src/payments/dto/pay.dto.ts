import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsEmail, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';

/** Los tipos de tarjeta que entrega el formulario de Mercado Pago (additionalData.paymentTypeId). */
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

/** Lo que devuelve el formulario de tarjeta de Mercado Pago además del token. El importe NO viene de acá. */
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

export class PayDto {
  @ApiPropertyOptional({
    example: 'simulated',
    description: 'Con qué pasarela pagar (una de las habilitadas en PAYMENT_PROVIDERS). Sin este campo, la predeterminada.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  provider?: string;

  @ApiProperty({
    example: 'tok_approved',
    description:
      'Medio de pago tokenizado. Con la pasarela simulada: tok_approved, tok_declined, tok_insufficient_funds, ' +
      'tok_error (la pasarela se cae), tok_slow / tok_slow_declined / tok_slow_duplicate (resultado por webhook a los pocos segundos). ' +
      'Con Mercado Pago: el token que genera su formulario de tarjeta.',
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
