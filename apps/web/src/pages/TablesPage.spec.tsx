import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { MenuCategory, OwnerReservation, Tab, User } from '../api/types';
import { dateInputValue } from '../lib/format';
import { mockApi, renderApp, signIn } from '../test/harness';

const OWNER: User = { id: 'o1', email: 'dueno@example.com', name: 'Don Pepe', role: 'RESTAURANT_OWNER' };
const RID = '64b7f0c2a1b2c3d4e5f60718';
const TAB_ID = '5c1d2e3f-2222-4c0e-9d3a-7a1f2b6c9d10';
const BIFE = '64b7f0c2a1b2c3d4e5f6071a';
const PAY_TOKEN = 'Qr_código-de-prueba-32-caractere'.slice(0, 32);
const restaurant = { id: RID, name: 'La Esquina', cuisine: 'Parrilla', address: 'Av. 1', openingHours: [], tables: [1, 2, 3].map((number) => ({ number, capacity: 4 })) };
const menu: MenuCategory[] = [
  {
    category: 'Principales',
    items: [
      { id: BIFE, category: 'Principales', name: 'Bife de chorizo', priceCents: 2_000_000, allergens: [], available: true, variants: [{ name: 'Jugoso', priceDeltaCents: 0 }, { name: 'Con papas', priceDeltaCents: 300_000 }] },
      { id: '64b7f0c2a1b2c3d4e5f6071b', category: 'Principales', name: 'Plato pausado', priceCents: 100, allergens: [], available: false, variants: [] },
    ],
  },
];

const tab = (overrides: Partial<Tab> = {}): Tab => ({
  id: TAB_ID,
  restaurantId: RID,
  restaurantName: 'La Esquina',
  tableNumber: 2,
  reservationId: null,
  customerName: null,
  status: 'OPEN',
  currency: 'ARS',
  items: [],
  totalCents: 0,
  depositCents: 0,
  amountDueCents: 0,
  payToken: null,
  openedAt: '2026-12-18T21:00:00.000Z',
  closedAt: null,
  paidAt: null,
  ...overrides,
});
const reservation = (overrides: Partial<OwnerReservation> = {}): OwnerReservation => ({
  id: '3f2b1c5e-8a41-4c0e-9d3a-7a1f2b6c9d10',
  restaurantId: RID,
  tableNumber: 3,
  customerName: 'Ana Pérez',
  partySize: 2,
  startsAt: new Date().toISOString(),
  endsAt: new Date().toISOString(),
  status: 'CONFIRMED',
  depositCents: 800_000,
  notes: null,
  ...overrides,
});
const page = (data: OwnerReservation[]) => ({ data, page: 1, limit: 20, total: data.length, totalPages: 1 });
const TABS = `GET /owner/restaurants/${RID}/tabs`;
const RESERVATIONS = `GET /owner/restaurants/${RID}/reservations`;

/** El panel de mesas con una lista de cuentas que las acciones modifican, como lo haría el servidor. */
function setup(initial: Tab[], reservations: OwnerReservation[] = [], paid: Tab[] = []) {
  let tabs = initial;
  const server = mockApi({
    'GET /owner/restaurants': { body: [restaurant] },
    [TABS]: (call) => ({ body: call.query.status === 'PAID' ? paid : tabs }),
    [RESERVATIONS]: (call) => ({ body: page(reservations.filter((r) => r.status === call.query.status)) }),
    [`GET /owner/restaurants/${RID}/menu`]: { body: menu },
    [`POST /owner/restaurants/${RID}/tabs`]: (call) => {
      const body = call.body as { tableNumber?: number; reservationId?: string };
      const opened = tab({ tableNumber: body.tableNumber ?? 3, reservationId: body.reservationId ?? null });
      tabs = [...tabs, opened];
      return { status: 201, body: opened };
    },
    [`POST /owner/tabs/${TAB_ID}/items`]: () => {
      tabs = tabs.map((t) => ({ ...t, items: [{ id: 'i1', menuItemId: BIFE, name: 'Bife de chorizo', variantName: 'Con papas', unitPriceCents: 2_300_000, quantity: 2 }], totalCents: 4_600_000, amountDueCents: 4_600_000 }));
      return { status: 201, body: tabs[0] };
    },
    [`DELETE /owner/tabs/${TAB_ID}/items/i1`]: () => {
      tabs = tabs.map((t) => ({ ...t, items: [], totalCents: 0, amountDueCents: 0 }));
      return { body: tabs[0] };
    },
    [`POST /owner/tabs/${TAB_ID}/close`]: () => {
      tabs = tabs.map((t) => ({ ...t, status: 'CLOSED' as const, payToken: PAY_TOKEN }));
      return { body: tabs[0] };
    },
    [`POST /owner/tabs/${TAB_ID}/cancel`]: () => {
      tabs = [];
      return { body: tab({ status: 'CANCELLED' }) };
    },
  });
  signIn(OWNER);
  return server;
}

describe('TablesPage (mesas y cuentas del dueño)', () => {
  it('se llega desde el panel y cada mesa muestra si está libre, abierta o esperando el pago', async () => {
    setup([tab({ tableNumber: 1, totalCents: 1_500_000 }), tab({ id: 'b', tableNumber: 2, status: 'CLOSED', amountDueCents: 700_000, payToken: PAY_TOKEN })]);
    const user = userEvent.setup();
    renderApp('/panel');

    await user.click(await screen.findByRole('link', { name: 'Mesas y cuentas' }));

    const tables = await screen.findByRole('list', { name: 'Mesas' });
    expect(within(tables).getByRole('button', { name: /Mesa 1.*Abierta · \$\s15\.000/ })).toBeInTheDocument();
    expect(within(tables).getByRole('button', { name: /Mesa 2.*Esperando el pago · \$\s7\.000/ })).toBeInTheDocument();
    expect(within(tables).getByRole('button', { name: /Mesa 3.*Libre/ })).toBeInTheDocument();
  });

  it('una mesa libre se abre sin reserva, o con la reserva de hoy en esa mesa (para descontar la seña)', async () => {
    const server = setup([], [reservation(), reservation({ id: 'otra', tableNumber: 1, customerName: 'Otra mesa' })]);
    const user = userEvent.setup();
    renderApp('/panel/mesas');

    await user.click(await screen.findByRole('button', { name: /Mesa 3/ }));
    await user.click(await screen.findByRole('button', { name: /Abrir con la reserva de las \d\d:\d\d Ana Pérez · seña \$\s8\.000/ }));

    expect(await screen.findByText('Cuenta de la mesa 3 abierta')).toBeInTheDocument();
    expect(server.callsTo('POST', `/owner/restaurants/${RID}/tabs`)[0]?.body).toEqual({ reservationId: '3f2b1c5e-8a41-4c0e-9d3a-7a1f2b6c9d10' });
    expect(server.callsTo('GET', `/owner/restaurants/${RID}/reservations`)[0]?.query).toMatchObject({ date: dateInputValue() });
    expect(screen.queryByText(/Otra mesa/)).not.toBeInTheDocument();

    // La mesa 1 también tiene una reserva hoy, pero puede sentarse otra gente: se abre igual, sin reserva
    await user.click(screen.getByRole('button', { name: /Mesa 1/ }));
    expect(await screen.findByRole('button', { name: /Abrir con la reserva de las .* Otra mesa/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Abrir cuenta sin reserva' }));
    await waitFor(() => expect(server.callsTo('POST', `/owner/restaurants/${RID}/tabs`)[1]?.body).toEqual({ tableNumber: 1 }));
  });

  it('con varias reservas en la mesa, cada botón dice la hora y van en orden; la que ya pagó su cuenta no se ofrece', async () => {
    const lunch = reservation({ id: 'almuerzo', customerName: 'Diego Sosa', status: 'COMPLETED', startsAt: '2026-12-24T15:30:00.000Z' });
    const dinner = reservation({ id: 'cena', customerName: 'Diego Sosa', startsAt: '2026-12-25T00:30:00.000Z' });
    const early = reservation({ id: 'temprano', customerName: 'Lucía Fernández', startsAt: '2026-12-24T23:00:00.000Z' });
    // La del almuerzo ya pagó: por eso está COMPLETED ("asistió"), y no tiene que aparecer
    setup([], [dinner, lunch, early], [tab({ id: 'pagada', tableNumber: 3, reservationId: 'almuerzo', status: 'PAID' })]);
    const user = userEvent.setup();
    renderApp('/panel/mesas');

    await user.click(await screen.findByRole('button', { name: /Mesa 3/ }));

    await screen.findByRole('button', { name: /Abrir con la reserva de las 21:30 Diego Sosa/ });
    const offered = screen.getAllByRole('button', { name: /Abrir con la reserva/ }).map((button) => button.textContent);
    expect(offered).toEqual([expect.stringContaining('20:00 Lucía Fernández'), expect.stringContaining('21:30 Diego Sosa')]);
    expect(screen.queryByText(/12:30/)).not.toBeInTheDocument();
  });

  it('cargar un plato con variante y cantidad, quitarlo, y cerrar la cuenta muestra el QR con el link de pago', async () => {
    const server = setup([tab()]);
    const user = userEvent.setup();
    renderApp('/panel/mesas');

    await user.click(await screen.findByRole('button', { name: /Mesa 2/ }));
    expect(screen.getByRole('button', { name: 'Cerrar la cuenta y mostrar el QR' })).toBeDisabled(); // vacía no se cierra
    const dish = await screen.findByLabelText('Plato');
    expect(within(dish).queryByText(/Plato pausado/)).not.toBeInTheDocument();
    await user.selectOptions(dish, BIFE);
    await user.selectOptions(screen.getByLabelText('Variante'), 'Con papas');
    await user.click(screen.getByRole('button', { name: 'Uno más' }));
    await user.click(screen.getByRole('button', { name: /Agregar · \$\s46\.000/ }));

    expect(await screen.findByText('2 × Bife de chorizo')).toBeInTheDocument();
    expect(server.callsTo('POST', `/owner/tabs/${TAB_ID}/items`)[0]?.body).toEqual({ menuItemId: BIFE, variantName: 'Con papas', quantity: 2 });

    await user.click(screen.getByRole('button', { name: 'Quitar Bife de chorizo' }));
    expect(await screen.findByText('Todavía no hay nada cargado.')).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Plato'), BIFE);
    await user.click(screen.getByRole('button', { name: /Agregar/ }));
    await screen.findByText('2 × Bife de chorizo');

    await user.click(screen.getByRole('button', { name: 'Cerrar la cuenta y mostrar el QR' }));

    expect(await screen.findByTitle('QR para pagar la mesa 2')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Abrir la página de pago' })).toHaveAttribute('href', `${window.location.origin}/pagar/${PAY_TOKEN}`);
    expect(screen.getByText(/Esperando el pago/, { selector: 'p' })).toBeInTheDocument();
  });

  it('anular pide confirmación y libera la mesa', async () => {
    const server = setup([tab({ status: 'CLOSED', payToken: PAY_TOKEN, amountDueCents: 500_000 })]);
    const user = userEvent.setup();
    renderApp('/panel/mesas');

    await user.click(await screen.findByRole('button', { name: /Mesa 2/ }));
    await user.click(screen.getByRole('button', { name: 'Anular la cuenta' }));
    expect(screen.getByText(/el QR deja de servir/)).toBeInTheDocument();
    expect(server.callsTo('POST', `/owner/tabs/${TAB_ID}/cancel`)).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Sí, anular' }));

    expect(await screen.findByText('Cuenta de la mesa 2 anulada')).toBeInTheDocument();
    expect(await screen.findByText(/La mesa está libre/)).toBeInTheDocument();
  });

  it('si la mesa ya tiene cuenta (otro mozo la abrió), se ve el mensaje del servidor', async () => {
    signIn(OWNER);
    mockApi({
      'GET /owner/restaurants': { body: [restaurant] },
      [TABS]: { body: [] },
      [RESERVATIONS]: { body: page([]) },
      [`POST /owner/restaurants/${RID}/tabs`]: { status: 409, body: { statusCode: 409, message: 'La mesa 1 ya tiene una cuenta abierta' } },
    });
    const user = userEvent.setup();
    renderApp('/panel/mesas');

    await user.click(await screen.findByRole('button', { name: /Mesa 1/ }));
    await user.click(await screen.findByRole('button', { name: 'Abrir cuenta' }));

    expect(await screen.findByText('La mesa 1 ya tiene una cuenta abierta')).toBeInTheDocument();
  });
});
