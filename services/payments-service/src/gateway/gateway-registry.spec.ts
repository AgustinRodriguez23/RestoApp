import { BadRequestException, NotFoundException } from '@nestjs/common';
import { GatewayRegistry } from './gateway-registry';
import { PaymentGateway } from './payment-gateway';

const fake = (name: string, extra: object = {}) => ({ name, createCharge: jest.fn(), parseWebhook: jest.fn(), refund: jest.fn(), ...extra }) as PaymentGateway;

describe('GatewayRegistry', () => {
  const simulated = fake('simulated');
  const mp = fake('mercadopago');
  const registry = new GatewayRegistry([simulated, mp]);

  it('sin ninguna pasarela no arranca', () => {
    expect(() => new GatewayRegistry([])).toThrow(/ninguna pasarela/);
  });

  it('lista los nombres en el orden de la configuración', () => {
    expect(registry.names).toEqual(['simulated', 'mercadopago']);
  });

  describe('forCharge (la que elige quien paga)', () => {
    it('sin elegir, la primera (la predeterminada)', () => {
      expect(registry.forCharge()).toBe(simulated);
      expect(registry.forCharge('')).toBe(simulated);
    });

    it('la elegida, si está habilitada', () => {
      expect(registry.forCharge('mercadopago')).toBe(mp);
    });

    it('una no habilitada es un pedido inválido (400), con las opciones', () => {
      expect(() => registry.forCharge('stripe')).toThrow(BadRequestException);
      expect(() => registry.forCharge('stripe')).toThrow(/simulated, mercadopago/);
    });
  });

  it('get (la que cobró un pago): una no habilitada es un error de configuración, no un 4xx', () => {
    expect(registry.get('mercadopago')).toBe(mp);
    expect(() => registry.get('stripe')).toThrow(Error);
    expect(() => registry.get('stripe')).not.toThrow(BadRequestException);
  });

  it('forWebhook: el webhook de una pasarela no habilitada responde 404', () => {
    expect(registry.forWebhook('simulated')).toBe(simulated);
    expect(() => registry.forWebhook('stripe')).toThrow(NotFoundException);
  });

  it('al apagar, avisa a cada pasarela que lo necesite', () => {
    const destroy = jest.fn();
    new GatewayRegistry([fake('a', { onModuleDestroy: destroy }), fake('b')]).onModuleDestroy();

    expect(destroy).toHaveBeenCalledTimes(1);
  });
});
