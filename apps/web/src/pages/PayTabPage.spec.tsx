import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { PublicTab, PublicTabPage, TabPayment } from '../api/types';
import { mockApi, renderApp } from '../test/harness';

const CODE = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345';
const GET = `GET /tabs/${CODE}`;
const PAY = `POST /tabs/${CODE}/pay`;

const publicTab = (overrides: Partial<PublicTab> = {}): PublicTab => ({
  restaurantName: 'La Esquina',
  tableNumber: 4,
  status: 'CLOSED',
  currency: 'ARS',
  items: [
    { name: 'Bife de chorizo', variantName: 'Jugoso', unitPriceCents: 2_000_000, quantity: 2 },
    { name: 'Flan', variantName: null, unitPriceCents: 500_000, quantity: 1 },
  ],
  totalCents: 4_500_000,
  depositCents: 800_000,
  amountDueCents: 3_700_000,
  ...overrides,
});
const tabPayment = (overrides: Partial<TabPayment> = {}): TabPayment => ({
  status: 'PENDING',
  amountCents: 3_700_000,
  currency: 'ARS',
  failureReason: null,
  paidAt: null,
  refundedAt: null,
  ...overrides,
});
const pageOf = (tab: PublicTab, payment: TabPayment | null, warnings: PublicTabPage['warnings'] = []): { body: PublicTabPage } => ({ body: { tab, payment, warnings } });

describe('PayTabPage (pagar la cuenta con el QR, sin sesión)', () => {
  it('muestra el detalle con la seña descontada y paga sin pedir login; al aprobarse, la cuenta queda paga', async () => {
    let paid = false;
    const server = mockApi({
      [GET]: () => (paid ? pageOf(publicTab({ status: 'PAID' }), tabPayment({ status: 'SUCCEEDED' })) : pageOf(publicTab(), tabPayment())),
      [PAY]: () => {
        paid = true;
        return { body: tabPayment({ status: 'SUCCEEDED' }) };
      },
    });
    const user = userEvent.setup();
    renderApp(`/pagar/${CODE}`);

    expect(await screen.findByText('La Esquina · Mesa 4')).toBeInTheDocument();
    expect(screen.getByText('2 × Bife de chorizo')).toBeInTheDocument();
    expect(screen.getByText('Seña que ya pagaste al reservar')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Pagar \$\s37\.000/ }));

    expect(await screen.findByRole('heading', { name: '¡Listo, la cuenta está paga!' })).toBeInTheDocument();
    const [call] = server.callsTo('POST', `/tabs/${CODE}/pay`);
    expect(call?.body).toEqual({ token: 'tok_approved' });
    expect(call?.headers['Idempotency-Key']).toMatch(/.{8,}/);
    expect(call?.headers.Authorization).toBeUndefined();
    expect(screen.queryByRole('button', { name: /Pagar/ })).not.toBeInTheDocument();
  });

  it('un rechazo muestra el motivo y el siguiente intento, con otro medio, usa otra Idempotency-Key', async () => {
    let failureReason: string | null = null;
    const server = mockApi({
      [GET]: () => pageOf(publicTab(), tabPayment({ failureReason })),
      [PAY]: () => {
        failureReason = 'Tarjeta rechazada por el banco';
        return { body: tabPayment({ failureReason }) };
      },
    });
    const user = userEvent.setup();
    renderApp(`/pagar/${CODE}`);

    await user.click(await screen.findByLabelText(/Tarjeta rechazada/));
    await user.click(screen.getByRole('button', { name: /Pagar/ }));
    expect(await screen.findByText('Tarjeta rechazada por el banco')).toBeInTheDocument();

    // Mismo medio otra vez: es un intento nuevo, no la repetición del anterior
    await user.click(screen.getByRole('button', { name: /Pagar/ }));
    await waitFor(() => expect(server.callsTo('POST', `/tabs/${CODE}/pay`)).toHaveLength(2));
    const [first, second] = server.callsTo('POST', `/tabs/${CODE}/pay`);
    expect(second?.headers['Idempotency-Key']).not.toBe(first?.headers['Idempotency-Key']);
  });

  it('recién cerrada el cobro se está preparando: espera y después ofrece pagar', async () => {
    let ready = false;
    mockApi({ [GET]: () => pageOf(publicTab(), ready ? tabPayment() : null) });
    renderApp(`/pagar/${CODE}`);

    expect(await screen.findByText(/Estamos preparando el cobro/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Pagar/ })).not.toBeInTheDocument();
    ready = true;

    expect(await screen.findByRole('button', { name: /Pagar/ }, { timeout: 4000 })).toBeInTheDocument();
  });

  it('si la pasarela tarda (202), avisa que está procesando en vez de mostrar el formulario', async () => {
    let processing = false;
    mockApi({
      [GET]: () => pageOf(publicTab(), tabPayment({ status: processing ? 'PROCESSING' : 'PENDING' })),
      [PAY]: () => {
        processing = true;
        return { status: 202, body: tabPayment({ status: 'PROCESSING' }) };
      },
    });
    const user = userEvent.setup();
    renderApp(`/pagar/${CODE}`);

    await user.click(await screen.findByLabelText(/Pago lento/));
    await user.click(screen.getByRole('button', { name: /Pagar/ }));

    expect(await screen.findByText(/La pasarela está procesando tu pago/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Pagar/ })).not.toBeInTheDocument();
  });

  it('un código que no existe (o una cuenta anulada) explica qué hacer', async () => {
    mockApi({ [GET]: { status: 404, body: { statusCode: 404, message: 'Cuenta no encontrada' } } });
    renderApp(`/pagar/${CODE}`);

    expect(await screen.findByRole('heading', { name: 'No encontramos esta cuenta' })).toBeInTheDocument();
  });

  it('si no se pudo consultar el pago, igual se ve la cuenta con un aviso (y sin botón de pagar)', async () => {
    mockApi({ [GET]: pageOf(publicTab(), null, [{ section: 'payment', message: 'No pudimos consultar el pago. Probá de nuevo en unos segundos.' }]) });
    renderApp(`/pagar/${CODE}`);

    expect(await screen.findByText('No pudimos consultar el pago. Probá de nuevo en unos segundos.')).toBeInTheDocument();
    expect(screen.getByText('2 × Bife de chorizo')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Pagar/ })).not.toBeInTheDocument();
  });
});
