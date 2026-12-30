import { BadRequestException, Logger } from '@nestjs/common';
import { createHash, createHmac } from 'node:crypto';
import { MercadoPagoGateway } from './mercadopago-gateway';
import { signMercadoPago, verifyMercadoPagoSignature } from './mercadopago-signature';
import { ChargeInput, GatewayUnavailableError, InvalidWebhookError } from './payment-gateway';

const SECRET = 'mp_webhook_secret';
const ORDER = 'ORD01JQ4S4KY8HWQ6NA5PXB65B3D3';
const PAY = 'PAY01JQ4S4KY8HWQ6NA5PXB9J2K7F';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
/** Una orden como las que devuelve Mercado Pago, con su único cobro. */
const order = (status: string, statusDetail: string, payment: { status?: string; status_detail?: string } = {}) => ({
  id: ORDER,
  status,
  status_detail: statusDetail,
  transactions: { payments: [{ id: PAY, amount: '12345.50', status, status_detail: statusDetail, ...payment }] },
});

const charge = (overrides: Partial<ChargeInput> = {}): ChargeInput => ({
  paymentId: '9b2c3d4e-1111-4c0e-9d3a-7a1f2b6c9d10',
  amountCents: 1234550,
  currency: 'ARS',
  token: 'card-token-123',
  idempotencyKey: 'pay-9b2c',
  description: 'Seña de una reserva',
  card: {
    paymentMethodId: 'visa',
    paymentTypeId: 'credit_card',
    installments: 1,
    payerEmail: 'comprador@example.com',
    payerIdentification: { type: 'DNI', number: '12345678' },
  },
  ...overrides,
});
const keyFor = (token: string) => `pay-9b2c-${createHash('sha256').update(token).digest('hex').slice(0, 16)}`;

describe('MercadoPagoGateway (API de Orders)', () => {
  let fetchFn: jest.Mock;
  let gateway: MercadoPagoGateway;

  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterAll(() => jest.restoreAllMocks());

  beforeEach(() => {
    fetchFn = jest.fn();
    gateway = new MercadoPagoGateway({ accessToken: 'TEST-access-token', webhookSecret: SECRET, publicKey: 'TEST-public-key', apiUrl: 'https://mp.local/', fetchFn });
  });

  it('expone la public key para el navegador (y nada más)', () => {
    expect(gateway.publicConfig).toEqual({ publicKey: 'TEST-public-key' });
  });

  describe('createCharge', () => {
    it('crea una orden con el importe de NUESTRA base (texto, en pesos), el token y el tipo de tarjeta', async () => {
      fetchFn.mockResolvedValue(json(201, order('processed', 'accredited')));

      expect(await gateway.createCharge(charge())).toEqual({ status: 'succeeded', chargeId: ORDER });

      const [url, init] = fetchFn.mock.calls[0];
      expect(url).toBe('https://mp.local/v1/orders');
      expect(init.method).toBe('POST');
      expect(init.headers).toMatchObject({ authorization: 'Bearer TEST-access-token', 'x-idempotency-key': keyFor('card-token-123') });
      expect(JSON.parse(init.body)).toEqual({
        type: 'online',
        processing_mode: 'automatic',
        total_amount: '12345.50',
        external_reference: '9b2c3d4e-1111-4c0e-9d3a-7a1f2b6c9d10',
        description: 'Seña de una reserva',
        payer: { email: 'comprador@example.com', identification: { type: 'DNI', number: '12345678' } },
        transactions: {
          payments: [{ amount: '12345.50', payment_method: { id: 'visa', type: 'credit_card', token: 'card-token-123', installments: 1 } }],
        },
      });
    });

    it('la clave de idempotencia es la del pago + el token: mismo token, misma clave; token nuevo, otra', async () => {
      fetchFn.mockImplementation(() => Promise.resolve(json(201, order('processed', 'accredited'))));

      await gateway.createCharge(charge());
      await gateway.createCharge(charge());
      await gateway.createCharge(charge({ token: 'otro-token' }));

      const keys = fetchFn.mock.calls.map(([, init]) => init.headers['x-idempotency-key']);
      expect(keys[0]).toBe(keys[1]);
      expect(keys[2]).toBe(keyFor('otro-token'));
      expect(keys[2]).not.toBe(keys[0]);
    });

    it('tarjeta rechazada (402 con la orden creada): failed con el motivo del cobro', async () => {
      fetchFn.mockResolvedValue(json(402, order('failed', 'failed', { status_detail: 'rejected_by_issuer' })));

      expect(await gateway.createCharge(charge())).toEqual({ status: 'failed', chargeId: ORDER, reason: 'rejected_by_issuer' });
    });

    it('402 con la orden dentro de data y el motivo en errors: también es failed', async () => {
      fetchFn.mockResolvedValue(
        json(402, {
          errors: [{ code: 'failed', message: 'The following transactions failed', details: ['insufficient_amount'] }],
          data: { id: ORDER, status: 'failed', status_detail: 'failed' },
        }),
      );

      expect(await gateway.createCharge(charge())).toEqual({ status: 'failed', chargeId: ORDER, reason: 'insufficient_amount' });
    });

    it('402 sin la orden: 400 (no hay id que guardar; no se cobró y la seña sigue pendiente)', async () => {
      fetchFn.mockResolvedValue(json(402, { errors: [{ code: 'failed', details: ['insufficient_amount'] }] }));

      const error = await gateway.createCharge(charge()).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toMatch(/insufficient_amount.*No se cobró nada/);
    });

    it.each(['processing', 'action_required', 'created'])('orden %s: queda pendiente (el resultado llega por webhook)', async (status) => {
      fetchFn.mockResolvedValue(json(201, order(status, 'in_process')));

      expect(await gateway.createCharge(charge())).toEqual({ status: 'pending', chargeId: ORDER });
    });

    it('sin los datos de la tarjeta es un pedido inválido (400) y no se llama a Mercado Pago', async () => {
      await expect(gateway.createCharge(charge({ card: undefined }))).rejects.toBeInstanceOf(BadRequestException);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('sin documento ni descripción no los manda', async () => {
      fetchFn.mockResolvedValue(json(201, order('processed', 'accredited')));

      await gateway.createCharge(
        charge({ description: undefined, card: { paymentMethodId: 'debvisa', paymentTypeId: 'debit_card', installments: 1, payerEmail: 'a@b.com' } }),
      );

      const sent = JSON.parse(fetchFn.mock.calls[0][1].body);
      expect(sent).not.toHaveProperty('description');
      expect(sent.payer).toEqual({ email: 'a@b.com' });
    });

    it('otra moneda que ARS es un error de configuración', async () => {
      await expect(gateway.createCharge(charge({ currency: 'USD' }))).rejects.toThrow(/ARS/);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('otro 4xx de Mercado Pago (token vencido, datos que no cierran) es un 400 nuestro: no se cobró nada', async () => {
      fetchFn.mockResolvedValue(json(400, { errors: [{ code: 'invalid_token', message: 'Card token not found' }] }));

      const error = await gateway.createCharge(charge()).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toMatch(/Card token not found.*No se cobró nada/);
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

    it('sin apiUrl usa la API de Mercado Pago', async () => {
      const plain = new MercadoPagoGateway({ accessToken: 't', webhookSecret: SECRET, publicKey: 'p', fetchFn });
      fetchFn.mockResolvedValue(json(201, order('processed', 'accredited')));

      await plain.createCharge(charge());

      expect(fetchFn.mock.calls[0][0]).toBe('https://api.mercadopago.com/v1/orders');
    });
  });

  describe('parseWebhook', () => {
    const body = (type: string, id: string) => Buffer.from(JSON.stringify({ action: 'order.processed', type, data: { id, status: 'processed' } }));
    const webhook = (opts: { dataId?: string; type?: string; signature?: string } = {}) => {
      const dataId = opts.dataId ?? ORDER;
      return {
        rawBody: body(opts.type ?? 'order', dataId),
        headers: { 'x-request-id': 'req-abc', 'x-signature': opts.signature ?? signMercadoPago(SECRET, { dataId, requestId: 'req-abc' }) },
        query: { 'data.id': dataId, type: opts.type ?? 'order' },
      };
    };

    it('firma buena: le pregunta la orden a Mercado Pago y la traduce', async () => {
      fetchFn.mockResolvedValue(json(200, order('processed', 'accredited')));

      expect(await gateway.parseWebhook(webhook())).toEqual({ eventId: `${ORDER}:processed`, type: 'charge.succeeded', chargeId: ORDER });
      expect(fetchFn).toHaveBeenCalledWith(`https://mp.local/v1/orders/${ORDER}`, expect.objectContaining({ method: 'GET' }));
    });

    it('rechazada: charge.failed con el motivo del cobro', async () => {
      fetchFn.mockResolvedValue(json(200, order('failed', 'failed', { status_detail: 'rejected_by_issuer' })));

      expect(await gateway.parseWebhook(webhook())).toEqual({
        eventId: `${ORDER}:failed`,
        type: 'charge.failed',
        chargeId: ORDER,
        failureReason: 'rejected_by_issuer',
      });
    });

    it.each(['processing', 'action_required', 'refunded', 'charged_back'])(
      'orden %s: null (todavía sin resultado, o un aviso posterior al cobro)',
      async (status) => {
        fetchFn.mockResolvedValue(json(200, order(status, 'in_process')));

        expect(await gateway.parseWebhook(webhook())).toBeNull();
      },
    );

    it('firma inválida o ausente: InvalidWebhookError, sin consultar a Mercado Pago', async () => {
      const forged = signMercadoPago('otro-secreto', { dataId: ORDER, requestId: 'req-abc' });

      await expect(gateway.parseWebhook(webhook({ signature: forged }))).rejects.toBeInstanceOf(InvalidWebhookError);
      const unsigned = { ...webhook(), headers: { 'x-request-id': 'req-abc' } };
      await expect(gateway.parseWebhook(unsigned)).rejects.toBeInstanceOf(InvalidWebhookError);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('la firma cubre el id de la query: cambiarlo la invalida', async () => {
      const signedForOrder = signMercadoPago(SECRET, { dataId: ORDER, requestId: 'req-abc' });

      await expect(gateway.parseWebhook(webhook({ dataId: 'ORD01OTRA', signature: signedForOrder }))).rejects.toBeInstanceOf(InvalidWebhookError);
    });

    it('otros temas (no "order") se ignoran sin consultar', async () => {
      expect(await gateway.parseWebhook(webhook({ type: 'payment' }))).toBeNull();
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('un id que no es de orden no se usa para armar la URL', async () => {
      expect(await gateway.parseWebhook(webhook({ dataId: '../v1/users' }))).toBeNull();
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('una orden que Mercado Pago no conoce se ignora (no es nuestra)', async () => {
      fetchFn.mockResolvedValue(json(404, { errors: [{ code: 'order_not_found' }] }));

      expect(await gateway.parseWebhook(webhook())).toBeNull();
    });

    it('si Mercado Pago no responde al consultar, falla (el webhook responde 5xx y Mercado Pago reintenta)', async () => {
      fetchFn.mockResolvedValue(json(503, {}));

      await expect(gateway.parseWebhook(webhook())).rejects.toBeInstanceOf(GatewayUnavailableError);
    });
  });

  describe('refund', () => {
    const refund = () => gateway.refund({ chargeId: ORDER, amountCents: 15000, idempotencyKey: 'refund-p1' });

    it('consulta la orden y devuelve el importe de su cobro, con su clave de idempotencia', async () => {
      fetchFn
        .mockResolvedValueOnce(json(200, order('processed', 'accredited')))
        .mockResolvedValueOnce(
          json(201, {
            id: ORDER,
            status: 'processed',
            status_detail: 'refunded',
            transactions: { refunds: [{ id: 'REF01JQ4S4KY8HWQ6NA5PXB', transaction_id: PAY, amount: '150.00', status: 'processed' }] },
          }),
        );

      expect(await refund()).toEqual({ refundId: 'REF01JQ4S4KY8HWQ6NA5PXB' });

      expect(fetchFn.mock.calls[0][0]).toBe(`https://mp.local/v1/orders/${ORDER}`);
      const [url, init] = fetchFn.mock.calls[1];
      expect(url).toBe(`https://mp.local/v1/orders/${ORDER}/refund`);
      expect(init.headers).toMatchObject({ 'x-idempotency-key': 'refund-p1' });
      expect(JSON.parse(init.body)).toEqual({ transactions: [{ id: PAY, amount: '150.00' }] });
    });

    it('si Mercado Pago no la acepta, falla (el consumidor reintenta y termina en la DLQ)', async () => {
      fetchFn
        .mockResolvedValueOnce(json(200, order('processed', 'accredited')))
        .mockResolvedValueOnce(json(400, { errors: [{ code: 'cannot_refund_order', message: 'Order cannot be refunded' }] }));

      await expect(refund()).rejects.toThrow(/cannot be refunded/);
    });

    it('un id de cobro que no es de orden falla sin llamar a Mercado Pago', async () => {
      await expect(gateway.refund({ chargeId: '../x', amountCents: 1, idempotencyKey: 'k' })).rejects.toThrow(/no es una orden/);
      expect(fetchFn).not.toHaveBeenCalled();
    });
  });
});

describe('verifyMercadoPagoSignature', () => {
  // Calculado a mano con el manifiesto que documenta Mercado Pago, para no depender de signMercadoPago en este test
  it('acepta la firma del manifiesto id;request-id;ts', () => {
    const v1 = createHmac('sha256', SECRET).update(`id:${ORDER};request-id:req-1;ts:1704908010;`).digest('hex');

    expect(() => verifyMercadoPagoSignature(SECRET, { signature: `ts=1704908010,v1=${v1}`, requestId: 'req-1', dataId: ORDER })).not.toThrow();
  });

  it('si falta un valor, su par no entra en el manifiesto', () => {
    const v1 = createHmac('sha256', SECRET).update('id:123;ts:1704908010;').digest('hex');

    expect(() => verifyMercadoPagoSignature(SECRET, { signature: `ts=1704908010,v1=${v1}`, dataId: '123' })).not.toThrow();
  });

  it.each(['', 'v1=abc', 'ts=abc,v1=abc', 'ts=1704908010', 'ts=1704908010,v1=zz'])('rechaza el formato inválido %p', (signature) => {
    expect(() => verifyMercadoPagoSignature(SECRET, { signature, dataId: '1' })).toThrow(InvalidWebhookError);
  });
});
