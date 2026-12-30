import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { requireSecret } from '../common/secrets';
import { GatewayRegistry } from './gateway-registry';
import { PaymentGateway } from './payment-gateway';
import { SimulatedGateway } from './simulated-gateway';

export const SUPPORTED_PROVIDERS = ['simulated'] as const;

/**
 * Arma las pasarelas que pide PAYMENT_PROVIDERS (separadas por coma; la primera es la predeterminada). Para sumar
 * una: escribir su `implements PaymentGateway`, agregar su rama acá y su nombre a SUPPORTED_PROVIDERS.
 */
export function createGateways(config: ConfigService): GatewayRegistry {
  const names = (config.get<string>('PAYMENT_PROVIDERS') || 'simulated')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  return new GatewayRegistry([...new Set(names)].map((name) => createGateway(name, config)));
}

function createGateway(provider: string, config: ConfigService): PaymentGateway {
  switch (provider) {
    case 'simulated': {
      // La simulada aprueba cualquier pago con tok_approved: en producción sería cobrar gratis.
      // Hay que aceptarla a conciencia (ALLOW_SIMULATED_GATEWAY=true), por ejemplo en una demo.
      if (config.get<string>('NODE_ENV') === 'production' && config.get<string>('ALLOW_SIMULATED_GATEWAY') !== 'true') {
        throw new Error(
          'La pasarela simulada no se puede usar con NODE_ENV=production: configurá una pasarela real en PAYMENT_PROVIDERS, ' +
            'o poné ALLOW_SIMULATED_GATEWAY=true si es una demo y los pagos son de mentira.',
        );
      }
      const port = config.get<string>('PORT') ?? '3004';
      return new SimulatedGateway({
        webhookSecret: requireSecret(config, 'GATEWAY_WEBHOOK_SECRET'),
        webhookUrl: config.get<string>('SIMULATED_WEBHOOK_URL') || `http://localhost:${port}/webhooks/gateway`,
        webhookDelayMs: Number(config.get<string>('SIMULATED_WEBHOOK_DELAY_MS') ?? 3000),
      });
    }
    default:
      throw new Error(`PAYMENT_PROVIDERS incluye "${provider}", que no está soportado. Opciones: ${SUPPORTED_PROVIDERS.join(', ')}`);
  }
}

@Module({
  providers: [
    {
      provide: GatewayRegistry,
      inject: [ConfigService],
      useFactory: createGateways,
    },
  ],
  exports: [GatewayRegistry],
})
export class GatewayModule {}
