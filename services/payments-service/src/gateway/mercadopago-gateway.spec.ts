import { BadRequestException, Logger } from '@nestjs/common';
import { MercadoPagoGateway } from './mercadopago-gateway';
import { signMercadoPago, verifyMercadoPagoSignature } from './mercadopago-signature';
import { ChargeInput, GatewayUnavailableError, InvalidWebhookError } from './payment-gateway';

const SECRET = 'mp_webhook_secret';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const charge = (overrides: Partial<ChargeInput> = {}): ChargeInput => ({
  paymentId: '9b2c3d4e-1111-4c0e-9d3a-7a1f2b6c9d10',
  amountCents: 1234550,
  currency: 'ARS',
  token: 'card-token-123',
  idempotencyKey: 'pay-9b2c',
  description: 'Seña de una reserva',
  card: {
    paymentMethodId: 'visa',
    issuerId: '310',
    installments: 1,
    payerEmail: 'comprador@example.com',
    payerIdentification: { type: 'DNI', number: '12345678' },
  },
  ...overrides,
});

describe('MercadoPagoGateway', () => {
  let fetchFn: jest.Mock;
  let gateway: MercadoPagoGateway;

  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterAll(() => jest.restoreAllMocks());

  beforeEach(() => {
    fetchFn = jest.fn();
    gateway = new MercadoPagoGateway({
      accessToken: 'TEST-access-token',
      webhookSecret: SECRET,
      publicKey: 'TEST-public-key',
      notificationUrl: 'https://resto.example/api/webhooks/mercadopago',
      apiUrl: 'https://mp.local/',
      fetchFn,
    });
  });

  it('expone la public key para el navegador (y nada más)', () => {
    expect(gateway.publicConfig).toEqual({ publicKey: 'TEST-public-key' });
  });

  describe('createCharge', () => {
    it('cobra con el importe de NUESTRA base (en pesos), el token y la clave de idempotencia', async () => {
      fetchFn.mockResolvedValue(json(201, { id: 1325, status: 'approved', status_detail: 'accredited' }));

      expect(await gateway.createCharge(charge())).toEqual({ status: 'succeeded', chargeId: '1325' });

      const [url, init] = fetchFn.mock.calls[0];
      expect(url).toBe('https://mp.local/v1/payments');
      expect(init.method).toBe('POST');
      expect(init.headers).toMatchObject({ authorization: 'Bearer TEST-access-token', 'x-idempotency-key': 'pay-9b2c' });
      expect(JSON.parse(init.body)).toEqual({
        transaction_amount: 12345.5,
        token: 'card-token-123',
        installments: 1,
        payment_method_id: 'visa',
        issuer_id: '310',
        payer: { email: 'comprador@example.com', identification: { type: 'DNI', number: '12345678' } },
        binary_mode: true,
        external_reference: '9b2c3d4e-1111-4c0e-9d3a-7a1f2b6c9d10',
        description: 'Seña de una reserva',
        notification_url: 'https://resto.example/api/webhooks/mercadopago?source_news=webhooks',
      });
    });

    it('rechazado: failed con el motivo de Mercado Pago', async () => {
      fetchFn.mockResolvedValue(json(201, { id: 77, status: 'rejected', status_detail: 'cc_rejected_insufficient_amount' }));

      expect(await gateway.createCharge(charge())).toEqual({ status: 'failed', chargeId: '77', reason: 'cc_rejected_insufficient_amount' });
    });

    it.each(['in_process', 'pending', 'authorized'])('%s: queda pendiente (el resultado llega por webhook)', async (status) => {
      fetchFn.mockResolvedValue(json(201, { id: 78, status }));

      expect(await gateway.createCharge(charge())).toEqual({ status: 'pending', chargeId: '78' });
    });

    it('sin los datos de la tarjeta es un pedido inválido (400) y no se llama a Mercado Pago', async () => {
      await expect(gateway.createCharge(charge({ card: undefined }))).rejects.toBeInstanceOf(BadRequestException);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('sin issuer ni documento no los manda', async () => {
      fetchFn.mockResolvedValue(json(201, { id: 1, status: 'approved' }));

      await gateway.createCharge(charge({ card: { paymentMethodId: 'master', installments: 1, payerEmail: 'a@b.com' } }));

      const sent = JSON.parse(fetchFn.mock.calls[0][1].body);
      expect(sent).not.toHaveProperty('issuer_id');
      expect(sent.payer).toEqual({ email: 'a@b.com' });
    });

    it('otra moneda que ARS es un error de configuración', async () => {
      await expect(gateway.createCharge(charge({ currency: 'USD' }))).rejects.toThrow(/ARS/);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('un 400 de Mercado Pago (token vencido, datos que no cierran) es un 400 nuestro: no se cobró nada', async () => {
      fetchFn.mockResolvedValue(json(400, { message: 'Card Token not found', cause: [{ code: 2006, description: 'Card Token not found' }] }));

      const error = await gateway.createCharge(charge()).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toMatch(/Card Token not found.*No se cobró nada/);
    });

    it.each([
      ['sin respuesta', () => Promise.reject(new Error('ECONNRESET'))],
      ['timeout', () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))],
      ['500', () => Promise.resolve(json(500, { message: 'internal_error' }))],
      ['429', () => Promise.resolve(json(429, {}))],
      ['401 (credenciales)', () => Promise.resolve(json(401, { message: 'invalid access token' }))],
    ])('%s: GatewayUnavailableError (se puede reintentar: con la misma clave no cobra dos veces)', async (_, response) => {
      fetchFn.mockImplementation(response);

      await expect(gateway.createCharge(charge())).rejects.toBeInstanceOf(GatewayUnavailableError);
    });

    it('sin notificationUrl no manda notification_url (Mercado Pago usa la del panel)', async () => {
      const plain = new MercadoPagoGateway({ accessToken: 't', webhookSecret: SECRET, publicKey: 'p', fetchFn });
      fetchFn.mockResolvedValue(json(201, { id: 1, status: 'approved' }));

      await plain.createCharge(charge());

      expect(fetchFn.mock.calls[0][0]).toBe('https://api.mercadopago.com/v1/payments');
      expect(JSON.parse(fetchFn.mock.calls[0][1].body)).not.toHaveProperty('notification_url');
    });
  });

  describe('parseWebhook', () => {
    const body = (type = 'payment', id = '1325') => Buffer.from(JSON.stringify({ id: 9001, type, action: 'payment.updated', data: { id } }));
    const webhook = (opts: { dataId?: string; type?: string; signature?: string } = {}) => {
      const dataId = opts.dataId ?? '1325';
      return {
        rawBody: body(opts.type, dataId),
        headers: { 'x-request-id': 'req-abc', 'x-signature': opts.signature ?? signMercadoPago(SECRET, { dataId, requestId: 'req-abc' }) },
        query: { 'data.id': dataId, type: opts.type ?? 'payment' },
      };
    };

    it('firma buena: le pregunta el resultado a Mercado Pago y lo traduce', async () => {
      fetchFn.mockResolvedValue(json(200, { id: 1325, status: 'approved', status_detail: 'accredited' }));

      expect(await gateway.parseWebhook(webhook())).toEqual({ eventId: '1325:approved', type: 'charge.succeeded', chargeId: '1325' });
      expect(fetchFn).toHaveBeenCalledWith('https://mp.local/v1/payments/1325', expect.objectContaining({ method: 'GET' }));
    });

    it('rechazado: charge.failed con el motivo', async () => {
      fetchFn.mockResolvedValue(json(200, { id: 1325, status: 'rejected', status_detail: 'cc_rejected_other_reason' }));

      expect(await gateway.parseWebhook(webhook())).toEqual({
        eventId: '1325:rejected',
        type: 'charge.failed',
        chargeId: '1325',
        failureReason: 'cc_rejected_other_reason',
      });
    });

    it('todavía pendiente: null (no cambia nada; Mercado Pago avisa de nuevo cuando cambie)', async () => {
      fetchFn.mockResolvedValue(json(200, { id: 1325, status: 'in_process' }));

      expect(await gateway.parseWebhook(webhook())).toBeNull();
    });

    it('firma inválida o ausente: InvalidWebhookError, sin consultar a Mercado Pago', async () => {
      const forged = signMercadoPago('otro-secreto', { dataId: '1325', requestId: 'req-abc' });

      await expect(gateway.parseWebhook(webhook({ signature: forged }))).rejects.toBeInstanceOf(InvalidWebhookError);
      const unsigned = { ...webhook(), headers: { 'x-request-id': 'req-abc' } };
      await expect(gateway.parseWebhook(unsigned)).rejects.toBeInstanceOf(InvalidWebhookError);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('la firma cubre el id de la query: cambiarlo la invalida', async () => {
      const signedFor1325 = signMercadoPago(SECRET, { dataId: '1325', requestId: 'req-abc' });

      await expect(gateway.parseWebhook(webhook({ dataId: '9999', signature: signedFor1325 }))).rejects.toBeInstanceOf(InvalidWebhookError);
    });

    it('otros temas (no "payment") se ignoran sin consultar', async () => {
      expect(await gateway.parseWebhook(webhook({ type: 'topic_claims_integration_wh' }))).toBeNull();
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('un id que no es numérico no se usa para armar la URL', async () => {
      expect(await gateway.parseWebhook(webhook({ dataId: '../v1/users' }))).toBeNull();
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('un pago que Mercado Pago no conoce se ignora (no es nuestro)', async () => {
      fetchFn.mockResolvedValue(json(404, { message: 'Payment not found' }));

      expect(await gateway.parseWebhook(webhook())).toBeNull();
    });

    it('si Mercado Pago no responde al consultar, falla (el webhook responde 5xx y Mercado Pago reintenta)', async () => {
      fetchFn.mockResolvedValue(json(503, {}));

      await expect(gateway.parseWebhook(webhook())).rejects.toBeInstanceOf(GatewayUnavailableError);
    });
  });

  describe('refund', () => {
    it('devuelve el importe del pago con su clave de idempotencia', async () => {
      fetchFn.mockResolvedValue(json(201, { id: 1009042015, payment_id: 1325, amount: 150, status: 'approved' }));

      expect(await gateway.refund({ chargeId: '1325', amountCents: 15000, idempotencyKey: 'refund-p1' })).toEqual({ refundId: '1009042015' });

      const [url, init] = fetchFn.mock.calls[0];
      expect(url).toBe('https://mp.local/v1/payments/1325/refunds');
      expect(init.headers).toMatchObject({ 'x-idempotency-key': 'refund-p1' });
      expect(JSON.parse(init.body)).toEqual({ amount: 150 });
    });

    it('si Mercado Pago no la acepta, falla (el consumidor reintenta y termina en la DLQ)', async () => {
      fetchFn.mockResolvedValue(json(400, { message: 'Payment too old to be refunded' }));

      await expect(gateway.refund({ chargeId: '1325', amountCents: 15000, idempotencyKey: 'refund-p1' })).rejects.toThrow(/too old/);
    });
  });
});

describe('verifyMercadoPagoSignature', () => {
  // Calculado a mano con el manifiesto que documenta Mercado Pago, para no depender de signMercadoPago en este test
  it('acepta la firma del manifiesto id;request-id;ts', () => {
    const { createHmac } = jest.requireActual<typeof import('node:crypto')>('node:crypto');
    const v1 = createHmac('sha256', SECRET).update('id:123;request-id:req-1;ts:1704908010;').digest('hex');

    expect(() => verifyMercadoPagoSignature(SECRET, { signature: `ts=1704908010,v1=${v1}`, requestId: 'req-1', dataId: '123' })).not.toThrow();
  });

  it('si falta un valor, su par no entra en el manifiesto', () => {
    const { createHmac } = jest.requireActual<typeof import('node:crypto')>('node:crypto');
    const v1 = createHmac('sha256', SECRET).update('id:123;ts:1704908010;').digest('hex');

    expect(() => verifyMercadoPagoSignature(SECRET, { signature: `ts=1704908010,v1=${v1}`, dataId: '123' })).not.toThrow();
  });

  it.each(['', 'v1=abc', 'ts=abc,v1=abc', 'ts=1704908010', 'ts=1704908010,v1=zz'])('rechaza el formato inválido %p', (signature) => {
    expect(() => verifyMercadoPagoSignature(SECRET, { signature, dataId: '1' })).toThrow(InvalidWebhookError);
  });
});
