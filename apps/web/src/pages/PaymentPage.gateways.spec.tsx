import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaymentGateway } from '../api/types';
import { mockApi, payment, renderApp, reservation, RESERVATION_ID, signIn } from '../test/harness';

/**
 * El SDK de Mercado Pago carga su formulario desde internet: acá lo reemplaza uno falso con lo mismo que importa del real.
 * Igual que <CardPayment>, se vuelve a montar si cambia alguna de sus props (por eso cuenta los montajes).
 */
const brick = vi.hoisted(() => ({
  initMercadoPago: (() => {}) as (...args: unknown[]) => void,
  mounts: 0,
  lastSubmit: null as Promise<void> | null,
  formData: {
    token: 'card-token-1',
    issuer_id: '310',
    payment_method_id: 'master',
    transaction_amount: 1, // lo que diga el navegador no importa: el importe lo pone el servidor
    installments: 1,
    payer: { email: 'comprador@testuser.com', identification: { type: 'DNI', number: '12345678' } },
  },
  additionalData: { bin: '503175', lastFourDigits: '0604', paymentTypeId: 'credit_card' as string | undefined },
}));

vi.mock('@mercadopago/sdk-react', async () => {
  const { createElement, useEffect } = await import('react');
  type Props = {
    initialization: { amount: number };
    customization?: unknown;
    onSubmit: (formData: unknown, additionalData: unknown) => Promise<void>;
    onReady?: () => void;
    onError?: (error: { type: string; cause: string; message: string }) => void;
    onBinChange?: (bin: string) => void;
  };
  // El formulario real espera la promesa; acá se guarda para que el test vea si se resolvió o se rechazó.
  // El catch vacío solo evita el aviso de "promesa rechazada sin manejar": el test la sigue pudiendo esperar.
  function submit(onSubmit: Props['onSubmit']) {
    const result = onSubmit(brick.formData, brick.additionalData);
    result.catch(() => {});
    brick.lastSubmit = result;
  }
  function CardPayment({ initialization, customization, onSubmit, onReady, onError, onBinChange }: Props) {
    useEffect(() => {
      brick.mounts += 1;
      onReady?.();
    }, [initialization, customization, onSubmit, onReady, onError, onBinChange]);
    return createElement(
      'div',
      null,
      createElement('p', null, `Formulario de Mercado Pago por $${initialization.amount}`),
      createElement('button', { type: 'button', onClick: () => submit(onSubmit) }, 'Enviar tarjeta'),
      createElement('button', { type: 'button', onClick: () => onError?.({ type: 'critical', cause: 'fields_setup_failed', message: 'x' }) }, 'Romper formulario'),
    );
  }
  return { CardPayment, initMercadoPago: (...args: unknown[]) => brick.initMercadoPago(...args) };
});

const route = `/reservas/${RESERVATION_ID}/pagar`;
const GATEWAYS = 'GET /payment-gateways';
const PAY = `POST /reservations/${RESERVATION_ID}/pay`;
const BOTH: PaymentGateway[] = [{ name: 'simulated' }, { name: 'mercadopago', publicKey: 'TEST-clave-publica' }];
const confirmed = reservation({ status: 'CONFIRMED', expiresAt: null, payment: payment({ status: 'SUCCEEDED' }) });

beforeEach(() => {
  brick.mounts = 0;
  brick.lastSubmit = null;
  brick.additionalData.paymentTypeId = 'credit_card';
  brick.initMercadoPago = vi.fn();
  signIn();
});

describe('PaymentPage: elegir la pasarela', () => {
  it('con las dos habilitadas, la predeterminada es la primera y el pago dice cuál se eligió', async () => {
    const server = mockApi({
      [GATEWAYS]: { body: BOTH },
      [`GET /reservations/${RESERVATION_ID}`]: { body: reservation() },
      [PAY]: { body: payment({ status: 'SUCCEEDED' }) },
    });
    const user = userEvent.setup();
    renderApp(route);

    expect(await screen.findByLabelText(/Pasarela simulada/)).toBeChecked();
    expect(screen.getByLabelText(/Mercado Pago \(modo prueba\)/)).not.toBeChecked();
    await user.click(screen.getByRole('button', { name: /^Pagar/ }));

    await waitFor(() => expect(server.callsTo('POST', `/reservations/${RESERVATION_ID}/pay`)).toHaveLength(1));
    expect(server.callsTo('POST', `/reservations/${RESERVATION_ID}/pay`)[0]?.body).toEqual({ token: 'tok_approved', provider: 'simulated' });
  });

  it('con una sola pasarela no hay nada que elegir; Mercado Pago sin clave pública no se ofrece', async () => {
    mockApi({
      [GATEWAYS]: { body: [{ name: 'simulated' }, { name: 'mercadopago' }] },
      [`GET /reservations/${RESERVATION_ID}`]: { body: reservation() },
    });
    renderApp(route);

    expect(await screen.findByRole('button', { name: /^Pagar/ })).toBeInTheDocument();
    expect(screen.queryByText('¿Cómo querés pagar?')).not.toBeInTheDocument();
    expect(screen.queryByText(/Mercado Pago/)).not.toBeInTheDocument();
  });

  it('si la lista de pasarelas no responde, se paga igual con la predeterminada del servidor (sin mandar provider)', async () => {
    const server = mockApi({
      [GATEWAYS]: { status: 502, body: { message: 'payments no responde' } },
      [`GET /reservations/${RESERVATION_ID}`]: { body: reservation() },
      [PAY]: { body: payment({ status: 'SUCCEEDED' }) },
    });
    const user = userEvent.setup();
    renderApp(route);

    await user.click(await screen.findByRole('button', { name: /^Pagar/ }));
    await waitFor(() => expect(server.callsTo('POST', `/reservations/${RESERVATION_ID}/pay`)).toHaveLength(1));
    expect(server.callsTo('POST', `/reservations/${RESERVATION_ID}/pay`)[0]?.body).toEqual({ token: 'tok_approved' });
  });
});

describe('PaymentPage: Mercado Pago', () => {
  async function openMercadoPago(routes: Parameters<typeof mockApi>[0]) {
    const server = mockApi({ [GATEWAYS]: { body: BOTH }, [`GET /reservations/${RESERVATION_ID}`]: { body: reservation() }, ...routes });
    const user = userEvent.setup();
    renderApp(route);
    await user.click(await screen.findByLabelText(/Mercado Pago \(modo prueba\)/));
    return { server, user, payCalls: () => server.callsTo('POST', `/reservations/${RESERVATION_ID}/pay`) };
  }

  it('muestra el formulario con el importe de la seña, la clave pública y los datos de prueba', async () => {
    await openMercadoPago({});

    expect(await screen.findByText('Formulario de Mercado Pago por $4000')).toBeInTheDocument();
    expect(brick.initMercadoPago).toHaveBeenCalledWith('TEST-clave-publica', expect.objectContaining({ locale: 'es-AR' }));
    expect(screen.getByText(/5031 7557 3453 0604/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Pagar/ })).not.toBeInTheDocument(); // el botón es el del formulario de MP
  });

  it('manda el token y los datos de la tarjeta, nunca el importe, y la reserva se confirma', async () => {
    let paid = false;
    const { server, user, payCalls } = await openMercadoPago({
      [`GET /reservations/${RESERVATION_ID}`]: () => ({ body: paid ? confirmed : reservation() }),
      [PAY]: () => {
        paid = true;
        return { body: payment({ status: 'SUCCEEDED' }) };
      },
    });

    await user.click(await screen.findByRole('button', { name: 'Enviar tarjeta' }));

    expect(await screen.findByRole('heading', { name: 'Reserva confirmada' })).toBeInTheDocument();
    expect(payCalls()[0]?.body).toEqual({
      token: 'card-token-1',
      provider: 'mercadopago',
      card: {
        paymentMethodId: 'master',
        paymentTypeId: 'credit_card',
        installments: 1,
        payerEmail: 'comprador@testuser.com',
        payerIdentification: { type: 'DNI', number: '12345678' },
      },
    });
    expect(payCalls()[0]?.headers['Idempotency-Key']).toMatch(/^[A-Za-z0-9._:-]{8,100}$/);
    expect(server.callsTo('GET', '/payment-gateways')).toHaveLength(1);
  });

  it('si el cobro falla, avisa, le devuelve el error al formulario y el reintento (token nuevo) usa otra clave', async () => {
    let attempts = 0;
    const { user, payCalls } = await openMercadoPago({
      [PAY]: () => (++attempts === 1 ? { status: 502, body: { message: 'La pasarela no responde' } } : { body: payment({ status: 'SUCCEEDED' }) }),
    });

    await user.click(await screen.findByRole('button', { name: 'Enviar tarjeta' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('No se cobró nada');
    await expect(brick.lastSubmit).rejects.toThrow('La pasarela no responde');

    brick.formData.token = 'card-token-2';
    await user.click(screen.getByRole('button', { name: 'Enviar tarjeta' }));
    await waitFor(() => expect(payCalls()).toHaveLength(2));
    brick.formData.token = 'card-token-1';

    const [first, second] = payCalls();
    expect(second?.headers['Idempotency-Key']).not.toBe(first?.headers['Idempotency-Key']);
    expect(second?.body).toMatchObject({ token: 'card-token-2' });
  });

  it('si MP no informa el tipo de tarjeta, no intenta cobrar y lo explica', async () => {
    brick.additionalData.paymentTypeId = undefined;
    const { user, payCalls } = await openMercadoPago({});

    await user.click(await screen.findByRole('button', { name: 'Enviar tarjeta' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('No pudimos identificar el tipo de tarjeta');
    await expect(brick.lastSubmit).rejects.toThrow();
    expect(payCalls()).toHaveLength(0);
  });

  it('si el formulario no puede cargar, lo dice y sugiere la pasarela simulada', async () => {
    const { user } = await openMercadoPago({});

    await user.click(await screen.findByRole('button', { name: 'Romper formulario' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('No se pudo cargar el formulario de Mercado Pago');
    await user.click(screen.getByLabelText(/Pasarela simulada/));
    expect(screen.getByRole('button', { name: /^Pagar/ })).toBeInTheDocument();
  });

  it('la cuenta regresiva redibuja la pantalla cada segundo sin volver a montar el formulario', async () => {
    await openMercadoPago({});
    await screen.findByText('Formulario de Mercado Pago por $4000');
    const mountsBefore = brick.mounts;

    await new Promise((resolve) => setTimeout(resolve, 2200));

    expect(brick.mounts).toBe(mountsBefore);
  }, 8000);
});
