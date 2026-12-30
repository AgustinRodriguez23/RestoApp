import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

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
      'tok_error (la pasarela se cae), tok_slow / tok_slow_declined / tok_slow_duplicate (resultado por webhook a los pocos segundos).',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  token: string;
}
