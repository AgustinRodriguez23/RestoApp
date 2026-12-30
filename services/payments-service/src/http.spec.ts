import { ConflictException, INestApplication, NotFoundException } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { configureApp } from './app.setup';
import { GatewayRegistry } from './gateway/gateway-registry';
import { GatewaysController } from './gateway/gateways.controller';
import { GatewayUnavailableError, InvalidWebhookError, PaymentGateway } from './gateway/payment-gateway';
import { PaymentsController } from './payments/payments.controller';
import { PaymentsService } from './payments/payments.service';
import { WebhooksController } from './payments/webhooks.controller';
import { WebhooksService } from './payments/webhooks.service';
import { Role } from './security/role.enum';
import { SecurityModule } from './security/security.module';

const PAYMENT_ID = '9b2c3d4e-1111-4c0e-9d3a-7a1f2b6c9d10';
const KEY = 'b1f6d3a0-5c1e-4f6e-9a55-2f1d7c1e8a10';
const paymentDto = (status = 'SUCCEEDED') => ({ id: PAYMENT_ID, status });

describe('HTTP (controllers + guards + validación + filtro de errores)', () => {
  let app: INestApplication;
  let jwt: JwtService;
  let payments: Record<'pay' | 'findOne' | 'findByReservation' | 'findByReservations', jest.Mock>;
  let webhooks: { handle: jest.Mock };

  const auth = () => `Bearer ${jwt.sign({ sub: 'user-1', email: 'u@example.com', role: Role.CUSTOMER })}`;
  const pay = (body: object = { token: 'tok_approved' }, key: string | null = KEY) => {
    const req = request(app.getHttpServer()).post(`/payments/${PAYMENT_ID}/pay`).set('Authorization', auth());
    if (key !== null) req.set('Idempotency-Key', key);
    return req.send(body);
  };

  beforeAll(async () => {
    payments = { pay: jest.fn(), findOne: jest.fn(), findByReservation: jest.fn(), findByReservations: jest.fn() };
    webhooks = { handle: jest.fn() };

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ JWT_SECRET: 'test-secret' })] }),
        SecurityModule,
      ],
      controllers: [PaymentsController, WebhooksController, GatewaysController],
      providers: [
        { provide: PaymentsService, useValue: payments },
        { provide: WebhooksService, useValue: webhooks },
        {
          provide: GatewayRegistry,
          // Solo importan el nombre y la config pública: el controller no cobra
          useValue: new GatewayRegistry([{ name: 'simulated' }, { name: 'mercadopago', publicConfig: { publicKey: 'TEST-public' } }] as unknown as PaymentGateway[]),
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication({ rawBody: true }); // igual que main.ts
    configureApp(app);
    await app.init();
    jwt = moduleRef.get(JwtService);
  });

  afterAll(() => app.close());
  beforeEach(() => jest.resetAllMocks());

  describe('autenticación', () => {
    it.each([
      ['GET', `/payments/${PAYMENT_ID}`],
      ['GET', `/payments/by-reservation/${PAYMENT_ID}`],
      ['POST', `/payments/${PAYMENT_ID}/pay`],
    ])('%s %s sin token responde 401', async (method, path) => {
      const res = await request(app.getHttpServer())[method.toLowerCase() as 'get' | 'post'](path).set('Idempotency-Key', KEY).send({ token: 'tok_approved' });

      expect(res.status).toBe(401);
    });

    it('un token inválido responde 401', async () => {
      const res = await request(app.getHttpServer()).get(`/payments/${PAYMENT_ID}`).set('Authorization', 'Bearer basura');

      expect(res.status).toBe(401);
    });
  });

  describe('POST /payments/:id/pay', () => {
    it('cobra con el usuario del token, el token de pago y la Idempotency-Key', async () => {
      payments.pay.mockResolvedValue({ status: 200, body: paymentDto(), replayed: false });

      const res = await pay();

      expect(res.status).toBe(200);
      expect(res.body).toEqual(paymentDto());
      expect(payments.pay).toHaveBeenCalledWith(expect.objectContaining({ sub: 'user-1' }), PAYMENT_ID, { token: 'tok_approved' }, KEY);
      expect(res.headers['idempotent-replayed']).toBeUndefined();
    });

    it('pasa los datos de la tarjeta de Mercado Pago, validados', async () => {
      payments.pay.mockResolvedValue({ status: 200, body: paymentDto(), replayed: false });
      const card = { paymentMethodId: 'visa', paymentTypeId: 'credit_card', installments: 1, payerEmail: 'a@b.com', payerIdentification: { type: 'DNI', number: '123' } };

      expect((await pay({ token: 'mp-token', provider: 'mercadopago', card })).status).toBe(200);
      expect(payments.pay).toHaveBeenCalledWith(expect.anything(), PAYMENT_ID, { token: 'mp-token', provider: 'mercadopago', card }, KEY);
    });

    it.each([
      ['sin medio de pago', { paymentTypeId: 'credit_card', installments: 1, payerEmail: 'a@b.com' }],
      ['sin tipo de tarjeta', { paymentMethodId: 'visa', installments: 1, payerEmail: 'a@b.com' }],
      ['tipo de tarjeta desconocido', { paymentMethodId: 'visa', paymentTypeId: 'ticket', installments: 1, payerEmail: 'a@b.com' }],
      ['cuotas en 0', { paymentMethodId: 'visa', paymentTypeId: 'credit_card', installments: 0, payerEmail: 'a@b.com' }],
      ['email inválido', { paymentMethodId: 'visa', paymentTypeId: 'credit_card', installments: 1, payerEmail: 'no-es-un-email' }],
      [
        'con el importe (no se acepta: sale de nuestra base)',
        { paymentMethodId: 'visa', paymentTypeId: 'credit_card', installments: 1, payerEmail: 'a@b.com', transaction_amount: 1 },
      ],
    ])('datos de tarjeta inválidos (%s): 400', async (_, card) => {
      expect((await pay({ token: 'mp-token', provider: 'mercadopago', card })).status).toBe(400);
      expect(payments.pay).not.toHaveBeenCalled();
    });

    it('pasa la pasarela elegida (la valida el servicio contra las habilitadas)', async () => {
      payments.pay.mockResolvedValue({ status: 200, body: paymentDto(), replayed: false });

      expect((await pay({ token: 'tok_approved', provider: 'simulated' })).status).toBe(200);
      expect(payments.pay).toHaveBeenCalledWith(expect.anything(), PAYMENT_ID, { token: 'tok_approved', provider: 'simulated' }, KEY);
    });

    it('si la pasarela queda pendiente responde 202', async () => {
      payments.pay.mockResolvedValue({ status: 202, body: paymentDto('PROCESSING'), replayed: false });

      expect((await pay()).status).toBe(202);
    });

    it('una respuesta repetida lleva el header Idempotent-Replayed', async () => {
      payments.pay.mockResolvedValue({ status: 200, body: paymentDto(), replayed: true });

      expect((await pay()).headers['idempotent-replayed']).toBe('true');
    });

    it('sin Idempotency-Key responde 400 y NO llega al servicio', async () => {
      const res = await pay({ token: 'tok_approved' }, null);

      expect(res.status).toBe(400);
      expect(res.body.message).toContain('Idempotency-Key');
      expect(payments.pay).not.toHaveBeenCalled();
    });

    it.each(['corta', 'con espacios no vale', 'x'.repeat(101), 'raro/con*simbolos'])('rechaza una Idempotency-Key inválida (%s)', async (key) => {
      expect((await pay({ token: 'tok_approved' }, key)).status).toBe(400);
      expect(payments.pay).not.toHaveBeenCalled();
    });

    it.each([{}, { token: '' }, { token: 123 }, { token: 'x'.repeat(101) }])('rechaza un token de pago inválido (%j)', async (body) => {
      expect((await pay(body)).status).toBe(400);
      expect(payments.pay).not.toHaveBeenCalled();
    });

    it('rechaza propiedades de más (no se puede mandar un importe propio)', async () => {
      const res = await pay({ token: 'tok_approved', amountCents: 1 });

      expect(res.status).toBe(400);
      expect(payments.pay).not.toHaveBeenCalled();
    });

    it('un id que no es UUID responde 400', async () => {
      const res = await request(app.getHttpServer()).post('/payments/no-es-uuid/pay').set('Authorization', auth()).set('Idempotency-Key', KEY).send({ token: 'tok_approved' });

      expect(res.status).toBe(400);
    });

    it('los errores del servicio salen con el formato común', async () => {
      payments.pay.mockRejectedValue(new ConflictException('Este pago no se puede cobrar: está SUCCEEDED'));

      const res = await pay();

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ statusCode: 409, error: 'Conflict', message: 'Este pago no se puede cobrar: está SUCCEEDED', path: `/payments/${PAYMENT_ID}/pay` });
    });
  });

  describe('consultas', () => {
    it('GET /payments/:id', async () => {
      payments.findOne.mockResolvedValue(paymentDto());

      const res = await request(app.getHttpServer()).get(`/payments/${PAYMENT_ID}`).set('Authorization', auth());

      expect(res.status).toBe(200);
      expect(payments.findOne).toHaveBeenCalledWith(PAYMENT_ID, expect.objectContaining({ sub: 'user-1' }));
    });

    it('GET /payments/by-reservation/:id propaga el 404', async () => {
      payments.findByReservation.mockRejectedValue(new NotFoundException('Pago no encontrado'));

      const res = await request(app.getHttpServer()).get(`/payments/by-reservation/${PAYMENT_ID}`).set('Authorization', auth());

      expect(res.status).toBe(404);
    });

    describe('GET /payments?reservationIds= (varias reservas en un pedido)', () => {
      const ids = (n: number) => Array.from({ length: n }, (_, i) => `3f2b1c5e-8a41-4c0e-9d3a-${String(i).padStart(12, '0')}`);
      const list = (query: string) => request(app.getHttpServer()).get(`/payments${query}`).set('Authorization', auth());

      it('separa la lista por comas y la pasa con el usuario del token', async () => {
        payments.findByReservations.mockResolvedValue([paymentDto()]);

        const res = await list(`?reservationIds=${ids(2).join(', ')}`);

        expect(res.status).toBe(200);
        expect(res.body).toHaveLength(1);
        expect(payments.findByReservations).toHaveBeenCalledWith(ids(2), expect.objectContaining({ sub: 'user-1' }));
      });

      it.each([
        ['sin reservationIds', ''],
        ['vacío', '?reservationIds='],
        ['con un id que no es UUID', `?reservationIds=${ids(1)[0]},no-es-un-id`],
        ['con más de 50', `?reservationIds=${ids(51).join(',')}`],
      ])('400 %s, sin llegar al servicio', async (_, query) => {
        const res = await list(query);

        expect(res.status).toBe(400);
        expect(payments.findByReservations).not.toHaveBeenCalled();
      });
    });
  });

  describe('POST /webhooks/gateway', () => {
    const body = JSON.stringify({ eventId: 'evt_1', type: 'charge.succeeded', chargeId: 'ch_1' });

    it('entrega al servicio los bytes EXACTOS recibidos (la firma se calcula sobre ellos) y no pide JWT', async () => {
      webhooks.handle.mockResolvedValue('applied');
      const odd = '{ "eventId":"evt_1",  "type":"charge.succeeded", "chargeId":"ch_1" }'; // espacios raros: cambian la firma si se re-serializa

      const res = await request(app.getHttpServer())
        .post('/webhooks/gateway?origen=test')
        .set('Content-Type', 'application/json')
        .set('x-gateway-signature', 't=1,v1=abc')
        .send(odd);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ received: true, result: 'applied' });
      const [provider, { rawBody, headers, query }] = webhooks.handle.mock.calls[0];
      expect(provider).toBe('simulated'); // /webhooks/gateway es el de la simulada
      expect(Buffer.isBuffer(rawBody)).toBe(true);
      expect(rawBody.toString()).toBe(odd);
      expect(headers['x-gateway-signature']).toBe('t=1,v1=abc');
      expect(query).toEqual({ origen: 'test' }); // hay pasarelas que firman datos de la query
    });

    it('una firma inválida responde 401', async () => {
      webhooks.handle.mockRejectedValue(new InvalidWebhookError('la firma del webhook no coincide'));

      const res = await request(app.getHttpServer()).post('/webhooks/gateway').set('Content-Type', 'application/json').send(body);

      expect(res.status).toBe(401);
      expect(res.body.message).toBe('la firma del webhook no coincide');
    });

    it('un cuerpo que no es JSON responde 400 (y no 500)', async () => {
      webhooks.handle.mockRejectedValue(new SyntaxError('Unexpected token'));

      const res = await request(app.getHttpServer()).post('/webhooks/gateway').set('Content-Type', 'application/json').send(body);

      expect(res.status).toBe(400);
    });

    it('si no se pudo consultar a la pasarela responde 503 (la pasarela reintenta)', async () => {
      webhooks.handle.mockRejectedValue(new GatewayUnavailableError('Mercado Pago respondió 503'));

      expect((await request(app.getHttpServer()).post('/webhooks/gateway').set('Content-Type', 'application/json').send(body)).status).toBe(503);
    });

    it('si el cobro no existe todavía responde 404 (la pasarela reintenta)', async () => {
      webhooks.handle.mockRejectedValue(new NotFoundException('No hay un pago para el cobro ch_1'));

      expect((await request(app.getHttpServer()).post('/webhooks/gateway').set('Content-Type', 'application/json').send(body)).status).toBe(404);
    });
  });

  describe('POST /webhooks/mercadopago', () => {
    it('va a Mercado Pago con la query y los headers que firma (data.id, x-signature, x-request-id)', async () => {
      webhooks.handle.mockResolvedValue('ignored');

      const res = await request(app.getHttpServer())
        .post('/webhooks/mercadopago?data.id=1325&type=payment')
        .set('Content-Type', 'application/json')
        .set('x-signature', 'ts=1,v1=abc')
        .set('x-request-id', 'req-1')
        .send(JSON.stringify({ type: 'payment', data: { id: '1325' } }));

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ received: true, result: 'ignored' });
      const [provider, { headers, query }] = webhooks.handle.mock.calls[0];
      expect(provider).toBe('mercadopago');
      expect(query).toEqual({ 'data.id': '1325', type: 'payment' }); // el punto no se interpreta como objeto
      expect(headers).toMatchObject({ 'x-signature': 'ts=1,v1=abc', 'x-request-id': 'req-1' });
    });
  });

  describe('GET /gateways', () => {
    it('lista las habilitadas (la primera es la predeterminada) con su config pública, sin JWT', async () => {
      const res = await request(app.getHttpServer()).get('/gateways');

      expect(res.status).toBe(200);
      expect(res.body).toEqual([{ name: 'simulated' }, { name: 'mercadopago', publicKey: 'TEST-public' }]);
    });
  });
});
