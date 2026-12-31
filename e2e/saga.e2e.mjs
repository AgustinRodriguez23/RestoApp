/**
 * Prueba de punta a punta de la saga de la seña, contra el sistema COMPLETO en marcha
 * (BFF → reservations-service ⇄ RabbitMQ ⇄ payments-service → pasarela simulada, y notifications-service con sus avisos).
 *
 * Cómo correrla:
 *   1) npm run up                    (o los servicios con `npm run dev:*` + `npm run infra:up`)
 *   2) npm run test:e2e
 *
 * Variables opcionales:
 *   BFF_URL            (http://localhost:3000)
 *   RESTAURANTS_URL    (http://localhost:3002)  solo para crear el restaurante de prueba
 *   E2E_RESTAURANT_ID  usar un restaurante existente en vez de crear uno
 *   E2E_EXPIRY=1       además prueba el vencimiento: tarda ~PAYMENT_WINDOW_MINUTES + 30 s (con la ventana de 15 min
 *                      por defecto son 15 min; para probarlo rápido levantá reservations con PAYMENT_WINDOW_MINUTES=1)
 *
 * No necesita librerías: usa fetch (Node 20+). Cada escenario usa un horario distinto, así que se puede repetir.
 * La sección de la solicitud para ser dueño crea un admin con `docker compose exec` sobre postgres-auth (como en
 * producción: la app no tiene forma de crearlo), así que necesita las bases levantadas con el docker-compose.yml del repo.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const BFF = (process.env.BFF_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const RESTAURANTS = (process.env.RESTAURANTS_URL ?? 'http://localhost:3002').replace(/\/$/, '');
const RUN = Math.random().toString(36).slice(2, 8);

let passed = 0;
let failed = 0;
const log = (msg) => console.log(msg);
function check(name, condition, detail = '') {
  if (condition) {
    passed++;
    log(`  ✓ ${name}`);
  } else {
    failed++;
    log(`  ✗ ${name} ${detail}`);
  }
}

async function http(method, url, { token, body, headers = {} } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = text;
  }
  return { status: res.status, body: json, headers: res.headers };
}

async function waitFor(description, fn, timeoutMs = 20_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout esperando: ${description}`);
}

const section = (title) => log(`\n${title}`);

// ------------------------------------------------------------------ preparación
async function register(role, label) {
  const email = `e2e-${label}-${RUN}@example.com`;
  const password = 'Password123';
  const reg = await http('POST', `${BFF}/auth/register`, { body: { email, name: `E2E ${label}`, password, role } });
  if (reg.status !== 201) throw new Error(`No se pudo registrar ${label}: ${reg.status} ${JSON.stringify(reg.body)}`);
  const login = await http('POST', `${BFF}/auth/login`, { body: { email, password } });
  return login.body.accessToken;
}

/**
 * El mismo UPDATE que se corre a mano en producción (docs/OPERACION.md). El email lo arma este script (sin comillas),
 * por eso se puede meter en el SQL. Las variables POSTGRES_* las resuelve el shell del contenedor, no el de acá.
 */
function promoteToAdmin(email) {
  const sql = `UPDATE users SET role = 'ADMIN' WHERE email = '${email}'`;
  const out = execFileSync('docker', ['compose', 'exec', '-T', 'postgres-auth', 'sh', '-c', `psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "${sql}"`], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
  });
  if (!out.includes('UPDATE 1')) throw new Error(`No se pudo crear el admin: ${out}`);
}

/** El payload del JWT, sin verificar la firma: solo para leer el rol y el vencimiento. */
const claims = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());

async function ensureRestaurant(ownerToken) {
  if (process.env.E2E_RESTAURANT_ID) return process.env.E2E_RESTAURANT_ID;
  const res = await http('POST', `${RESTAURANTS}/restaurants`, {
    token: ownerToken,
    body: {
      name: `E2E Resto ${RUN}`,
      cuisine: 'Pruebas',
      address: 'Calle Falsa 123, Quilmes',
      openingHours: [0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({ dayOfWeek, opens: '10:00', closes: '23:00' })),
      tables: [{ number: 1, capacity: 4 }],
    },
  });
  if (res.status !== 201) throw new Error(`No se pudo crear el restaurante: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.id ?? res.body._id;
}

// Cada escenario usa un día distinto (entre 10 y 80 días adelante) para no pisarse entre corridas
const usedDays = new Set();
function freshDay() {
  for (;;) {
    const offset = 10 + Math.floor(Math.random() * 70);
    if (usedDays.has(offset)) continue;
    usedDays.add(offset);
    return new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  }
}
const slot = (day, hhmm = '20:00') => `${day}T${hhmm}:00-03:00`;

async function main() {
  log(`Saga de la seña — BFF en ${BFF}`);
  const health = await http('GET', `${BFF}/health`);
  if (health.status !== 200) throw new Error(`El BFF no responde en ${BFF}`);
  log(`Estado: ${JSON.stringify(health.body.upstreams)}`);

  const owner = await register('RESTAURANT_OWNER', 'owner');
  const customer = await register('CUSTOMER', 'customer');
  const restaurantId = await ensureRestaurant(owner);

  const reserve = (startsAt, extra = {}, token = customer, correlationId = randomUUID()) =>
    http('POST', `${BFF}/reservations`, { token, headers: { 'x-correlation-id': correlationId }, body: { restaurantId, partySize: 3, startsAt, ...extra } });
  const reservation = async (id, token = customer) => (await http('GET', `${BFF}/reservations/${id}`, { token })).body;
  const payment = async (id, token = customer) => (await http('GET', `${BFF}/reservations/${id}/payment`, { token })).body;
  const pay = (id, tok, key = randomUUID(), token = customer, extra = {}) =>
    http('POST', `${BFF}/reservations/${id}/pay`, { token, headers: { 'idempotency-key': key }, body: { token: tok, ...extra } });
  // Para cuando pagar es solo un paso previo del escenario: si falla, que se vea acá y no como un timeout más adelante
  const payOk = async (id, tok, token = customer) => {
    const res = await pay(id, tok, randomUUID(), token);
    if (res.status !== 200) throw new Error(`No se pudo pagar la reserva ${id}: ${res.status} ${JSON.stringify(res.body)}`);
  };
  const waitStatus = (id, status, token = customer) => waitFor(`reserva ${id} → ${status}`, async () => (await reservation(id, token)).status === status);

  // ------------------------------------------------------------------ 0
  // Contrato entre servicios: el front depende de la FORMA de lo que devuelve el BFF, y los tests unitarios
  // de cada pieza simulan a las otras. Esto es lo único que prueba que coinciden de verdad.
  // También comprueba que el caché (Fase 8) nunca devuelve datos viejos tras una modificación.
  if (!process.env.E2E_RESTAURANT_ID) {
    section('0. La carta y el caché: forma de la respuesta y datos siempre frescos');
    const overview = () => http('GET', `${BFF}/restaurants/${restaurantId}/overview`);
    const addDish = (name) =>
      http('POST', `${RESTAURANTS}/restaurants/${restaurantId}/menu-items`, {
        token: owner,
        body: { category: 'Postres', name, priceCents: 450000, allergens: ['MILK'] },
      });

    const firstDish = await addDish('Flan casero');
    check('agregar un plato responde 201', firstDish.status === 201, `${firstDish.status} ${JSON.stringify(firstDish.body)}`);
    const first = await overview();
    const menu = first.body.menu;
    check(
      'la carta llega AGRUPADA por categoría: [{ category, items: [...] }] (así la lee el front)',
      Array.isArray(menu) && menu[0]?.category === 'Postres' && Array.isArray(menu[0]?.items) && menu[0].items[0]?.name === 'Flan casero',
      JSON.stringify(menu),
    );
    check('cada plato trae allergens como lista (el front la recorre)', Array.isArray(menu?.[0]?.items?.[0]?.allergens));

    await overview(); // segunda lectura: sale del caché si está activo
    await addDish('Panqueque con dulce de leche');
    const afterAdd = JSON.stringify((await overview()).body.menu);
    check('tras agregar un plato, la carta ya lo incluye (el caché se invalida)', afterAdd.includes('Panqueque con dulce de leche'), afterAdd);

    const renamed = `E2E Resto ${RUN} (renombrado)`;
    const patch = await http('PATCH', `${RESTAURANTS}/restaurants/${restaurantId}`, { token: owner, body: { name: renamed } });
    check('modificar el restaurante responde 200', patch.status === 200, String(patch.status));
    check('tras modificarlo, el BFF muestra el nombre nuevo enseguida (sin esperar el TTL)', (await overview()).body.restaurant?.name === renamed);
  }

  // ------------------------------------------------------------------ 1
  section('1. Camino feliz: reservar → pagar → reserva confirmada');
  {
    const day = freshDay();
    const correlationId = `e2e-${RUN}-happy`;
    const created = await reserve(slot(day), {}, customer, correlationId);
    check('crear la reserva responde 201', created.status === 201, JSON.stringify(created.body));
    const r = created.body;
    if (!(r.depositCents > 0)) {
      log('  (!) Este entorno no cobra seña (DEPOSIT_PER_PERSON_CENTS=0): se omite el resto de la saga.');
      return;
    }
    check('nace PENDING_PAYMENT con la seña y hora límite', r.status === 'PENDING_PAYMENT' && r.depositCents > 0 && !!r.expiresAt);

    const second = await reserve(slot(day), {}, customer);
    check('la mesa queda retenida: otra reserva en el mismo horario da 409', second.status === 409, String(second.status));

    const key = randomUUID();
    const paid = await pay(r.id, 'tok_approved', key);
    check('pagar con tok_approved responde 200 SUCCEEDED', paid.status === 200 && paid.body.status === 'SUCCEEDED', JSON.stringify(paid.body));

    await waitStatus(r.id, 'CONFIRMED');
    check('la reserva pasa a CONFIRMED (evento payment.succeeded)', true);

    const replay = await pay(r.id, 'tok_approved', key);
    check('repetir el pago con la MISMA Idempotency-Key devuelve lo mismo (sin cobrar de nuevo)', replay.status === 200 && replay.body.id === paid.body.id && replay.headers.get('idempotent-replayed') === 'true');

    const again = await pay(r.id, 'tok_approved');
    check('pagar otra vez con otra clave da 409 (ya está pagado)', again.status === 409, String(again.status));

    const mine = await http('GET', `${BFF}/reservations/mine?status=CONFIRMED`, { token: customer });
    const found = mine.body.data.find((x) => x.id === r.id);
    check('en "mis reservas" aparece con su pago SUCCEEDED', found?.payment?.status === 'SUCCEEDED');
    log(`  → Para seguir esta saga en Grafana buscá el correlationId: ${correlationId}`);
  }

  // ------------------------------------------------------------------ 2
  section('2. Pago rechazado: la reserva se cancela y la mesa se libera');
  {
    const day = freshDay();
    const r = (await reserve(slot(day))).body;
    const paid = await pay(r.id, 'tok_declined');
    check('tok_declined responde 200 con el pago FAILED', paid.status === 200 && paid.body.status === 'FAILED' && paid.body.failureReason === 'card_declined');

    await waitStatus(r.id, 'CANCELLED');
    check('la reserva pasa a CANCELLED', true);
    const retry = await reserve(slot(day));
    check('la mesa quedó libre: se puede volver a reservar el mismo horario', retry.status === 201, String(retry.status));
  }

  // ------------------------------------------------------------------ 3
  section('3. Pasarela asíncrona: el resultado llega por webhook');
  {
    const day = freshDay();
    const r = (await reserve(slot(day))).body;
    const paid = await pay(r.id, 'tok_slow_duplicate');
    check('tok_slow_duplicate responde 202 PROCESSING', paid.status === 202 && paid.body.status === 'PROCESSING', JSON.stringify(paid.body));

    await waitStatus(r.id, 'CONFIRMED');
    check('el webhook (enviado dos veces) confirma la reserva', true);
    check('el pago quedó SUCCEEDED', (await payment(r.id)).status === 'SUCCEEDED');
  }

  // ------------------------------------------------------------------ 4
  section('4. La pasarela se cae: no se cobra, se puede reintentar');
  {
    const day = freshDay();
    const r = (await reserve(slot(day))).body;
    const key = randomUUID();
    const down = await pay(r.id, 'tok_error', key);
    check('tok_error responde 502 y no cobra', down.status === 502, String(down.status));
    check('el pago sigue PENDING', (await payment(r.id)).status === 'PENDING');
    const retry = await pay(r.id, 'tok_approved', key);
    check('reintentar con la misma clave funciona', retry.status === 200 && retry.body.status === 'SUCCEEDED');
    await waitStatus(r.id, 'CONFIRMED');
  }

  // ------------------------------------------------------------------ 5
  section('5. Cancelar con anticipación devuelve la seña');
  {
    const day = freshDay();
    const r = (await reserve(slot(day))).body;
    await payOk(r.id, 'tok_approved');
    await waitStatus(r.id, 'CONFIRMED');

    const cancelled = await http('POST', `${BFF}/reservations/${r.id}/cancel`, { token: customer });
    check('cancelar responde 200', cancelled.status === 200 && cancelled.body.status === 'CANCELLED');
    await waitFor('pago REFUNDED', async () => (await payment(r.id)).status === 'REFUNDED');
    check('el pago pasa a REFUNDED (compensación)', true);
  }

  // ------------------------------------------------------------------ 6
  section('6. Un cliente no puede tocar el pago de otro');
  {
    const day = freshDay();
    const r = (await reserve(slot(day))).body;
    const other = await register('CUSTOMER', 'other');
    check('otro usuario no ve el pago (404)', (await http('GET', `${BFF}/reservations/${r.id}/payment`, { token: other })).status === 404);
    check('otro usuario no puede pagar (404)', (await pay(r.id, 'tok_approved', randomUUID(), other)).status === 404);
    check('sin Idempotency-Key el BFF rechaza (400)', (await http('POST', `${BFF}/reservations/${r.id}/pay`, { token: customer, body: { token: 'tok_approved' } })).status === 400);
  }

  // ------------------------------------------------------------------ 8
  // Panel del dueño: el nombre del cliente viaja en el JWT y queda guardado en la reserva
  if (!process.env.E2E_RESTAURANT_ID) {
    section('8. Panel del dueño: ver las reservas del local, marcar asistencia y cancelar');
    const day = freshDay();
    const created = (await reserve(slot(day, '21:00'))).body;
    if (created.status === 'PENDING_PAYMENT') {
      await payOk(created.id, 'tok_approved');
      await waitStatus(created.id, 'CONFIRMED');
    }
    const ownerList = (token, query = '') => http('GET', `${BFF}/owner/restaurants/${restaurantId}/reservations?${query}`, { token });

    const mine = await http('GET', `${BFF}/owner/restaurants`, { token: owner });
    check('el dueño ve su restaurante en /owner/restaurants', mine.status === 200 && mine.body.some((r) => (r.id ?? r._id) === restaurantId), JSON.stringify(mine.body));
    check('un cliente no puede listar restaurantes de dueño (403)', (await http('GET', `${BFF}/owner/restaurants`, { token: customer })).status === 403);

    const listed = await ownerList(owner, `date=${day}`);
    const row = listed.body?.data?.find((x) => x.id === created.id);
    check('el dueño ve la reserva del día', listed.status === 200 && !!row, `${listed.status} ${JSON.stringify(listed.body)}`);
    check('la reserva trae el nombre del cliente (salió del JWT)', row?.customerName === 'E2E customer', JSON.stringify(row));
    check('el filtro por día excluye otras fechas', (await ownerList(owner, `date=${freshDay()}`)).body?.data?.length === 0);

    const stranger = await register('RESTAURANT_OWNER', 'stranger');
    const foreign = await ownerList(stranger);
    check('el dueño de OTRO restaurante no ve las reservas (403/404)', [403, 404].includes(foreign.status), String(foreign.status));
    check('un cliente no ve las reservas del local (403/404)', [403, 404].includes((await ownerList(customer)).status));

    const early = await http('PATCH', `${BFF}/owner/reservations/${created.id}/status`, { token: owner, body: { status: 'COMPLETED' } });
    check('marcar "asistió" antes de la hora da 400', early.status === 400, String(early.status));
    const bad = await http('PATCH', `${BFF}/owner/reservations/${created.id}/status`, { token: owner, body: { status: 'CANCELLED' } });
    check('por esta ruta no se puede poner CANCELLED (400)', bad.status === 400, String(bad.status));

    const cancelled = await http('POST', `${BFF}/reservations/${created.id}/cancel`, { token: owner });
    check('el dueño cancela la reserva futura', cancelled.status === 200 && cancelled.body.status === 'CANCELLED', JSON.stringify(cancelled.body));
    const afterCancel = await ownerList(owner, `date=${day}&status=CANCELLED`);
    check('aparece en el filtro "canceladas"', afterCancel.body?.data?.some((x) => x.id === created.id));
  }

  // ------------------------------------------------------------------ 9
  // Gestión de restaurantes del dueño (alta, edición, baja) a través del BFF
  if (!process.env.E2E_RESTAURANT_ID) {
    section('9. Gestión de restaurantes: crear, editar y eliminar desde el panel');
    const input = {
      name: `E2E Gestión ${RUN}`,
      cuisine: 'Pruebas',
      address: 'Calle Falsa 456, Quilmes',
      openingHours: [{ dayOfWeek: 5, opens: '20:00', closes: '01:00' }],
      tables: [{ number: 1, capacity: 4 }, { number: 2, capacity: 2 }],
    };
    const created = await http('POST', `${BFF}/owner/restaurants`, { token: owner, body: input });
    const newId = created.body?.id ?? created.body?._id;
    check('el dueño crea un restaurante (201)', created.status === 201 && !!newId, `${created.status} ${JSON.stringify(created.body)}`);

    const mine = await http('GET', `${BFF}/owner/restaurants`, { token: owner });
    check('aparece en "mis restaurantes"', mine.body.some((r) => (r.id ?? r._id) === newId));
    check('y también en el listado público', (await http('GET', `${BFF}/restaurants?search=${encodeURIComponent(input.name)}`)).body.data.some((r) => (r.id ?? r._id) === newId));

    check('un cliente no puede crear restaurantes (403)', (await http('POST', `${BFF}/owner/restaurants`, { token: customer, body: input })).status === 403);
    check('sin mesas el BFF rechaza antes de molestar al servicio (400)', (await http('POST', `${BFF}/owner/restaurants`, { token: owner, body: { ...input, tables: [] } })).status === 400);
    check('mesas con número repetido: 400', (await http('PATCH', `${BFF}/owner/restaurants/${newId}`, { token: owner, body: { tables: [{ number: 1, capacity: 4 }, { number: 1, capacity: 2 }] } })).status === 400);

    const renamed = `${input.name} (editado)`;
    const patched = await http('PATCH', `${BFF}/owner/restaurants/${newId}`, { token: owner, body: { name: renamed, tables: [{ number: 7, capacity: 6 }] } });
    check('editar nombre y mesas responde 200', patched.status === 200, `${patched.status} ${JSON.stringify(patched.body)}`);
    const seen = (await http('GET', `${BFF}/restaurants/${newId}/overview`)).body.restaurant;
    check('el detalle público muestra el cambio enseguida (el caché se invalida)', seen?.name === renamed && seen?.tables?.[0]?.number === 7, JSON.stringify(seen));

    const stranger = await register('RESTAURANT_OWNER', 'stranger2');
    check('otro dueño no puede modificarlo (403)', (await http('PATCH', `${BFF}/owner/restaurants/${newId}`, { token: stranger, body: { name: 'Robado!!' } })).status === 403);
    check('ni eliminarlo (403)', (await http('DELETE', `${BFF}/owner/restaurants/${newId}`, { token: stranger })).status === 403);

    const removed = await http('DELETE', `${BFF}/owner/restaurants/${newId}`, { token: owner });
    check('el dueño lo elimina (204)', removed.status === 204, String(removed.status));
    check('el detalle público ya no existe (404)', (await http('GET', `${BFF}/restaurants/${newId}/overview`)).status === 404);
    check('y no figura en "mis restaurantes"', !(await http('GET', `${BFF}/owner/restaurants`, { token: owner })).body.some((r) => (r.id ?? r._id) === newId));
  }

  // ------------------------------------------------------------------ 10
  // Carta del dueño a través del BFF: alta, pausa, edición y baja, con la carta pública siempre al día
  if (!process.env.E2E_RESTAURANT_ID) {
    section('10. Carta del dueño: agregar, pausar, editar y quitar platos');
    const base = `${BFF}/owner/restaurants/${restaurantId}`;
    const publicMenu = async () => (await http('GET', `${BFF}/restaurants/${restaurantId}/overview`)).body.menu ?? [];
    const names = (menu) => menu.flatMap((c) => c.items.map((i) => i.name));
    const ownerMenu = async () => (await http('GET', `${base}/menu`, { token: owner })).body ?? [];
    const dish = { category: 'Entradas', name: `Provoleta ${RUN}`, priceCents: 850050, allergens: ['MILK'], variants: [{ name: 'Con jamón', priceDeltaCents: 120000 }] };

    const added = await http('POST', `${base}/menu-items`, { token: owner, body: dish });
    const itemId = added.body?.id ?? added.body?._id;
    check('el dueño agrega un plato (201)', added.status === 201 && !!itemId, `${added.status} ${JSON.stringify(added.body)}`);
    check('un alérgeno inventado se rechaza (400)', (await http('POST', `${base}/menu-items`, { token: owner, body: { ...dish, allergens: ['LACTOSE'] } })).status === 400);
    check('un precio con decimales se rechaza (400): viaja en centavos enteros', (await http('POST', `${base}/menu-items`, { token: owner, body: { ...dish, priceCents: 100.5 } })).status === 400);
    check('un cliente no puede agregar platos (403)', (await http('POST', `${base}/menu-items`, { token: customer, body: dish })).status === 403);

    check('el plato aparece en la carta del dueño', names(await ownerMenu()).includes(dish.name));
    check('y en la carta pública', names(await publicMenu()).includes(dish.name));

    const paused = await http('PATCH', `${base}/menu-items/${itemId}`, { token: owner, body: { available: false } });
    check('pausarlo responde 200', paused.status === 200, String(paused.status));
    check('pausado: desaparece de la carta pública', !names(await publicMenu()).includes(dish.name));
    const stillThere = (await ownerMenu()).flatMap((c) => c.items).find((i) => i.name === dish.name);
    check('pero el dueño lo sigue viendo, marcado como no disponible', stillThere?.available === false, JSON.stringify(stillThere));

    await http('PATCH', `${base}/menu-items/${itemId}`, { token: owner, body: { available: true, priceCents: 900000 } });
    const back = (await publicMenu()).flatMap((c) => c.items).find((i) => i.name === dish.name);
    check('al reactivarlo y cambiar el precio, la carta pública lo muestra con el precio nuevo', back?.priceCents === 900000, JSON.stringify(back));

    const stranger = await register('RESTAURANT_OWNER', 'stranger3');
    check('otro dueño no puede modificar sus platos (403)', (await http('PATCH', `${base}/menu-items/${itemId}`, { token: stranger, body: { priceCents: 1 } })).status === 403);
    check('ni quitarlos (403)', (await http('DELETE', `${base}/menu-items/${itemId}`, { token: stranger })).status === 403);

    check('el dueño quita el plato (204)', (await http('DELETE', `${base}/menu-items/${itemId}`, { token: owner })).status === 204);
    check('ya no está en ninguna carta', !names(await ownerMenu()).includes(dish.name) && !names(await publicMenu()).includes(dish.name));
    check('quitarlo de nuevo da 404', (await http('DELETE', `${base}/menu-items/${itemId}`, { token: owner })).status === 404);
  }

  // ------------------------------------------------------------------ 11
  // Resumen del día: el conteo agregado en la base tiene que coincidir con lo que muestra el listado
  if (!process.env.E2E_RESTAURANT_ID) {
    section('11. Resumen del día: conteo por estado');
    const day = freshDay();
    // Cliente propio: el principal ya tiene reservas esperando la seña y estas tres pasarían el tope (sección 13)
    const diner = await register('CUSTOMER', 'summary');
    const [a, b, c] = [
      (await reserve(slot(day, '12:00'), {}, diner)).body,
      (await reserve(slot(day, '14:00'), {}, diner)).body,
      (await reserve(slot(day, '16:00'), {}, diner)).body,
    ];
    check('se crean tres reservas ese día', !!a.id && !!b.id && !!c.id);
    check('el dueño cancela una', (await http('POST', `${BFF}/reservations/${c.id}/cancel`, { token: owner })).status === 200);

    const summary = await http('GET', `${BFF}/owner/restaurants/${restaurantId}/summary?date=${day}`, { token: owner });
    const s = summary.body;
    check('el resumen responde 200 con la fecha pedida', summary.status === 200 && s.date === day, `${summary.status} ${JSON.stringify(s)}`);
    check('hay 3 reservas en total y 1 cancelada', s.total === 3 && s.byStatus.CANCELLED === 1, JSON.stringify(s));
    check('las otras 2 están vigentes (confirmadas o esperando la seña)', s.byStatus.CONFIRMED + s.byStatus.PENDING_PAYMENT === 2, JSON.stringify(s.byStatus));
    check('aparecen los seis estados, aunque estén en 0', Object.keys(s.byStatus).length === 6);

    let consistent = true;
    for (const [status, count] of Object.entries(s.byStatus)) {
      const list = await http('GET', `${BFF}/owner/restaurants/${restaurantId}/reservations?date=${day}&status=${status}`, { token: owner });
      if (list.body.total !== count) consistent = false;
    }
    check('cada número coincide con el total del listado filtrado por ese estado', consistent);

    const empty = await http('GET', `${BFF}/owner/restaurants/${restaurantId}/summary?date=${freshDay()}`, { token: owner });
    check('un día sin reservas da total 0', empty.body.total === 0);
    check('un cliente no puede ver el resumen (403/404)', [403, 404].includes((await http('GET', `${BFF}/owner/restaurants/${restaurantId}/summary?date=${day}`, { token: customer })).status));
    const stranger = await register('RESTAURANT_OWNER', 'stranger4');
    check('un dueño ajeno tampoco (403/404)', [403, 404].includes((await http('GET', `${BFF}/owner/restaurants/${restaurantId}/summary?date=${day}`, { token: stranger })).status));
    check('sin fecha: 400', (await http('GET', `${BFF}/owner/restaurants/${restaurantId}/summary`, { token: owner })).status === 400);
  }

  // ------------------------------------------------------------------ 12
  // Notificaciones: cada resultado de la saga le llega al cliente como una notificación en su bandeja (vía eventos, no por HTTP)
  if (!process.env.E2E_RESTAURANT_ID) {
    section('12. Notificaciones: la bandeja del cliente se llena sola con los eventos');
    const buyer = await register('CUSTOMER', 'notif'); // cliente propio: así los conteos son exactos
    const inbox = async (query = '', token = buyer) => (await http('GET', `${BFF}/notifications${query}`, { token })).body;
    const day = freshDay();

    const empty = await inbox();
    check('la bandeja arranca vacía', empty.total === 0 && empty.unreadCount === 0, JSON.stringify(empty));
    check('sin token: 401', (await http('GET', `${BFF}/notifications`)).status === 401);

    // a) pago aprobado → "Reserva confirmada"
    const ok = (await reserve(slot(day, '12:00'), {}, buyer)).body;
    await payOk(ok.id, 'tok_approved', buyer);
    await waitStatus(ok.id, 'CONFIRMED', buyer);
    await waitFor('notificación de reserva confirmada', async () => (await inbox()).total >= 1);
    const confirmed = (await inbox()).data.find((n) => n.reservationId === ok.id);
    check('llega "Reserva confirmada" con el nombre del restaurante', confirmed?.type === 'RESERVATION_CONFIRMED' && confirmed.body.includes('E2E Resto'), JSON.stringify(confirmed));
    check('nace sin leer', confirmed?.read === false && confirmed?.readAt === null);
    // ...y al dueño del restaurante le llega "Nueva reserva" (el mismo evento, otro destinatario)
    const ownerNotice = async (id, type) => (await inbox('?limit=50', owner)).data.find((n) => n.reservationId === id && n.type === type);
    const newForOwner = await waitFor('aviso de reserva nueva al dueño', () => ownerNotice(ok.id, 'OWNER_NEW_RESERVATION'));
    check('al dueño le llega "Nueva reserva" con quién reservó', newForOwner.title === 'Nueva reserva' && newForOwner.body.includes('E2E Resto'), JSON.stringify(newForOwner));

    // b) pago rechazado → "No se pudo cobrar la seña"
    const bad = (await reserve(slot(day, '14:00'), {}, buyer)).body;
    await payOk(bad.id, 'tok_declined', buyer);
    await waitStatus(bad.id, 'CANCELLED', buyer);
    await waitFor('notificación de pago fallido', async () => (await inbox()).data.some((n) => n.reservationId === bad.id));
    const failedNote = (await inbox()).data.find((n) => n.reservationId === bad.id);
    check('llega "No se pudo cobrar la seña"', failedNote?.type === 'RESERVATION_PAYMENT_FAILED', JSON.stringify(failedNote));

    // c) cancela el dueño una reserva confirmada → además de su confirmación, llega el aviso de cancelación (con lo que pasa con la seña)
    const byOwner = (await reserve(slot(day, '16:00'), {}, buyer)).body;
    await payOk(byOwner.id, 'tok_approved', buyer);
    await waitStatus(byOwner.id, 'CONFIRMED', buyer);
    await http('POST', `${BFF}/reservations/${byOwner.id}/cancel`, { token: owner });
    await waitFor('notificación de cancelación del restaurante', async () => (await inbox()).data.some((n) => n.type === 'RESERVATION_CANCELLED_BY_RESTAURANT'));
    const cancelledNote = (await inbox()).data.find((n) => n.type === 'RESERVATION_CANCELLED_BY_RESTAURANT');
    check('llega "El restaurante canceló tu reserva" y dice que la seña se devuelve', !!cancelledNote?.body.includes('devuelve'), JSON.stringify(cancelledNote));
    // ...y cuando payments-service efectivamente la devuelve, otro aviso (payment.refunded)
    const refundOf = async (id) => (await inbox()).data.find((n) => n.reservationId === id && n.type === 'DEPOSIT_REFUNDED');
    const ownerRefund = await waitFor('aviso de seña devuelta (canceló el dueño)', () => refundOf(byOwner.id));
    check('llega "Te devolvimos la seña" y menciona al restaurante', !!ownerRefund?.body.includes('canceló el restaurante'), JSON.stringify(ownerRefund));

    // c2) el cliente cancela con tiempo una reserva pagada: no se le avisa la cancelación (la hizo él), sí la devolución
    const paidMine = (await reserve(slot(day, '20:00'), {}, buyer)).body;
    await payOk(paidMine.id, 'tok_approved', buyer);
    await waitStatus(paidMine.id, 'CONFIRMED', buyer);
    await http('POST', `${BFF}/reservations/${paidMine.id}/cancel`, { token: buyer });
    const selfRefund = await waitFor('aviso de seña devuelta (canceló el cliente)', () => refundOf(paidMine.id));
    check('llega "Te devolvimos la seña" con el monto', /Cancelaste con tiempo, así que te devolvimos los \$\s?[\d.]+ de la seña\./.test(selfRefund?.body ?? ''), JSON.stringify(selfRefund));
    check('y no llega un aviso de cancelación', !(await inbox()).data.some((n) => n.reservationId === paidMine.id && n.type.startsWith('RESERVATION_CANCELLED')));
    const cancelledForOwner = await waitFor('aviso al dueño de reserva cancelada', () => ownerNotice(paidMine.id, 'OWNER_RESERVATION_CANCELLED'));
    check('al dueño sí: "Cancelaron una reserva" y la mesa quedó libre', cancelledForOwner.body.includes('La mesa quedó libre'), JSON.stringify(cancelledForOwner));

    // d) cancelar uno mismo NO genera aviso (lo hizo la propia persona)
    const mine = (await reserve(slot(day, '18:00'), {}, buyer)).body;
    await http('POST', `${BFF}/reservations/${mine.id}/cancel`, { token: buyer });
    await waitStatus(mine.id, 'CANCELLED', buyer);
    await new Promise((r) => setTimeout(r, 1500)); // margen para que un evento erróneo llegara
    check('cancelar uno mismo no genera notificación', !(await inbox()).data.some((n) => n.reservationId === mine.id));
    check('y al dueño tampoco: nunca estuvo paga', !(await inbox('?limit=50', owner)).data.some((n) => n.reservationId === mine.id));

    // e) bandeja: orden, conteo, privacidad, marcar como leída
    const all = await inbox();
    // 7 avisos: confirmada, pago rechazado; de la que canceló el dueño, confirmación, cancelación y devolución;
    // de la que canceló el cliente con tiempo, confirmación y devolución
    check('hay 7 notificaciones y las 7 sin leer', all.total === 7 && all.unreadCount === 7, JSON.stringify({ total: all.total, unread: all.unreadCount }));
    check('la más nueva va primero', all.data.every((n, i) => i === 0 || all.data[i - 1].createdAt >= n.createdAt));
    check('el contador de la campanita coincide', (await http('GET', `${BFF}/notifications/unread-count`, { token: buyer })).body.count === 7);

    const other = await register('CUSTOMER', 'notif-other');
    check('otro cliente ve su bandeja vacía', (await inbox('', other)).total === 0);
    check('y no puede marcar la ajena (404)', (await http('PATCH', `${BFF}/notifications/${all.data[0].id}/read`, { token: other })).status === 404);
    check('un id mal formado da 400', (await http('PATCH', `${BFF}/notifications/no-es-un-id/read`, { token: buyer })).status === 400);

    const one = await http('PATCH', `${BFF}/notifications/${all.data[0].id}/read`, { token: buyer });
    check('marcar una como leída', one.status === 200 && one.body.read === true && !!one.body.readAt, JSON.stringify(one.body));
    check('el filtro "sin leer" trae 6', (await inbox('?unread=true')).total === 6);
    const readAll = await http('POST', `${BFF}/notifications/read-all`, { token: buyer });
    check('marcar todas devuelve cuántas cambió (6)', readAll.status === 200 && readAll.body.updated === 6, JSON.stringify(readAll.body));
    check('el contador queda en 0', (await http('GET', `${BFF}/notifications/unread-count`, { token: buyer })).body.count === 0);
  }

  // ------------------------------------------------------------------ 13
  // Cada reserva esperando la seña retiene una mesa sin pagar: sin tope, una cuenta bloquearía el salón (MAX_PENDING_RESERVATIONS=3)
  section('13. Tope de reservas esperando la seña: 3 por cliente');
  {
    const day = freshDay();
    const hoarder = await register('CUSTOMER', 'tope');
    const held = [];
    for (const time of ['12:00', '14:00', '16:00']) held.push(await reserve(slot(day, time), {}, hoarder));
    check('las tres primeras entran y esperan el pago', held.every((r) => r.status === 201 && r.body.status === 'PENDING_PAYMENT'), held.map((r) => r.status).join(','));

    const fourth = await reserve(slot(day, '18:00'), {}, hoarder);
    // 422 y no 409: el front lee el 409 como "te ganaron el horario" y lo deselecciona
    check('la cuarta da 422 (no 409) y dice qué hacer', fourth.status === 422 && /Mis reservas/.test(fourth.body.message), `${fourth.status} ${JSON.stringify(fourth.body)}`);
    const others = await reserve(slot(day, '18:00'));
    check('otro cliente puede reservar ese horario', others.status === 201, String(others.status));
    // Se cancela enseguida: si no, el cliente principal llegaría al tope antes de la sección 7
    await http('POST', `${BFF}/reservations/${others.body.id}/cancel`, { token: customer });

    await http('POST', `${BFF}/reservations/${held[0].body.id}/cancel`, { token: hoarder });
    check('cancelar una libera el cupo', (await reserve(slot(day, '20:00'), {}, hoarder)).status === 201);
  }

  // ------------------------------------------------------------------ 14
  // Un cliente pide ser dueño, un admin lo revisa y, con el token renovado, ya puede cargar su restaurante
  if (!process.env.E2E_RESTAURANT_ID) {
    section('14. Solicitud para ser dueño: pedir, rechazar, aprobar, avisar y renovar el token');
    const requests = `${BFF}/owner-requests`;
    const applicant = await register('CUSTOMER', 'aspirante');
    const adminEmail = `e2e-admin-${RUN}@example.com`;
    await register('CUSTOMER', 'admin');
    promoteToAdmin(adminEmail);
    // El rol viaja en el token: el admin tiene que volver a iniciar sesión, igual que en producción
    const admin = (await http('POST', `${BFF}/auth/login`, { body: { email: adminEmail, password: 'Password123' } })).body.accessToken;
    check('el admin recién creado entra con el rol ADMIN en el token', claims(admin).role === 'ADMIN', JSON.stringify(claims(admin)));

    const adminSignup = await http('POST', `${BFF}/auth/register`, { body: { email: `e2e-x-${RUN}@example.com`, name: 'Colado', password: 'Password123', role: 'ADMIN' } });
    check('nadie puede registrarse como ADMIN (400)', adminSignup.status === 400, String(adminSignup.status));

    check('antes de pedir, "mi solicitud" da 404', (await http('GET', `${requests}/mine`, { token: applicant })).status === 404);
    const input = { restaurantName: `E2E Aspirante ${RUN}`, address: 'Calle Falsa 789, Quilmes', phone: '+54 11 5555-1234' };
    check('un teléfono inválido se rechaza (400)', (await http('POST', requests, { token: applicant, body: { ...input, phone: 'llamame' } })).status === 400);

    const first = await http('POST', requests, { token: applicant, body: input });
    check('el cliente envía la solicitud y queda PENDING (201)', first.status === 201 && first.body.status === 'PENDING', `${first.status} ${JSON.stringify(first.body)}`);
    check('una segunda mientras hay una pendiente da 409', (await http('POST', requests, { token: applicant, body: input })).status === 409);
    check('un cliente no ve las solicitudes de otros (403)', (await http('GET', requests, { token: applicant })).status === 403);
    check('ni puede aprobarse a sí mismo (403)', (await http('POST', `${requests}/${first.body.id}/approve`, { token: applicant })).status === 403);

    const pending = await http('GET', `${requests}?status=PENDING&limit=50`, { token: admin });
    const listed = pending.body?.data?.find((r) => r.id === first.body.id);
    check('el admin la ve en las pendientes, con quién la envió', listed?.applicant?.email === `e2e-aspirante-${RUN}@example.com`, JSON.stringify(listed));

    check('rechazar sin motivo da 400', (await http('POST', `${requests}/${first.body.id}/reject`, { token: admin, body: {} })).status === 400);
    const rejected = await http('POST', `${requests}/${first.body.id}/reject`, { token: admin, body: { reason: 'Falta el teléfono del local.' } });
    check('el admin la rechaza con motivo', rejected.status === 200 && rejected.body.status === 'REJECTED', `${rejected.status} ${JSON.stringify(rejected.body)}`);
    const mine = (await http('GET', `${requests}/mine`, { token: applicant })).body;
    check('el cliente ve el rechazo y el motivo', mine?.status === 'REJECTED' && mine.rejectionReason === 'Falta el teléfono del local.', JSON.stringify(mine));
    // auth → outbox → RabbitMQ → notifications: el aviso llega solo a la bandeja, sin que nadie llame a nadie por HTTP
    const notice = (type) => async () => (await http('GET', `${BFF}/notifications`, { token: applicant })).body?.data?.find((n) => n.type === type);
    const rejectedNote = await waitFor('aviso de solicitud rechazada', notice('OWNER_REQUEST_REJECTED'));
    check('el rechazo le llega a la campanita, con el motivo', rejectedNote.body.includes('Falta el teléfono del local.') && rejectedNote.reservationId === null, JSON.stringify(rejectedNote));

    const second = await http('POST', requests, { token: applicant, body: { ...input, phone: '+54 11 4444-0000' } });
    check('después de un rechazo puede volver a pedir (201)', second.status === 201 && second.body.status === 'PENDING', String(second.status));
    const approved = await http('POST', `${requests}/${second.body.id}/approve`, { token: admin });
    check('el admin la aprueba', approved.status === 200 && approved.body.status === 'APPROVED', `${approved.status} ${JSON.stringify(approved.body)}`);
    check('revisarla de nuevo da 409', (await http('POST', `${requests}/${second.body.id}/reject`, { token: admin, body: { reason: 'Me arrepentí.' } })).status === 409);
    const approvedNote = await waitFor('aviso de solicitud aprobada', notice('OWNER_REQUEST_APPROVED'));
    check('la aprobación le llega a la campanita', approvedNote.title === 'Ya sos dueño de restaurante', JSON.stringify(approvedNote));

    // El token viejo todavía dice CUSTOMER: el BFF lo frena, y auth-service mira el rol en la base, no en el token.
    // El cuerpo tiene que ser válido: el BFF valida antes de mirar el rol, y con uno vacío respondería 400
    const restaurant = { name: input.restaurantName, cuisine: 'Pruebas', address: input.address, openingHours: [{ dayOfWeek: 5, opens: '20:00', closes: '23:00' }], tables: [{ number: 1, capacity: 4 }] };
    const stale = await http('POST', `${BFF}/owner/restaurants`, { token: applicant, body: restaurant });
    check('con el token viejo todavía no puede crear restaurantes (403)', stale.status === 403, String(stale.status));
    check('ni pedir de nuevo: ya es dueño en la base (403)', (await http('POST', requests, { token: applicant, body: input })).status === 403);

    const renewed = await http('POST', `${BFF}/auth/token`, { token: applicant });
    const owner2 = renewed.body?.accessToken;
    check('renovar el token responde 200 con el rol nuevo', renewed.status === 200 && renewed.body.user?.role === 'RESTAURANT_OWNER' && claims(owner2).role === 'RESTAURANT_OWNER', `${renewed.status} ${JSON.stringify(renewed.body?.user)}`);
    // ±1 s: el servicio y la librería del JWT redondean el "ahora" cada uno por su lado
    check('el token nuevo vence cuando vencía el viejo (renovar no alarga la sesión)', Math.abs(claims(owner2).exp - claims(applicant).exp) <= 1, `${claims(owner2).exp} vs ${claims(applicant).exp}`);
    check('sin token no se puede renovar (401)', (await http('POST', `${BFF}/auth/token`)).status === 401);

    const created = await http('POST', `${BFF}/owner/restaurants`, { token: owner2, body: restaurant });
    const newId = created.body?.id ?? created.body?._id;
    check('con el token nuevo carga su restaurante (201)', created.status === 201 && !!newId, `${created.status} ${JSON.stringify(created.body)}`);
    if (newId) await http('DELETE', `${BFF}/owner/restaurants/${newId}`, { token: owner2 });
  }

  // ------------------------------------------------------------------ 15
  // La cuenta de la mesa (tabs-service) y el pago con el QR (payments-service), de punta a punta y por eventos:
  // tab.closed crea el cobro, tab-payment.succeeded deja la cuenta paga y tab.paid le avisa al dueño.
  if (!process.env.E2E_RESTAURANT_ID) {
    section('15. Cuenta de la mesa: cargar platos, cerrar y pagar con el QR sin cuenta');
    const base = `${BFF}/owner/restaurants/${restaurantId}`;
    const dish = (await http('POST', `${base}/menu-items`, { token: owner, body: { category: 'Principales', name: `Milanesa ${RUN}`, priceCents: 1_250_000, allergens: [], variants: [] } })).body;
    const dishId = dish?.id ?? dish?._id;
    const openTab = (body) => http('POST', `${base}/tabs`, { token: owner, body });
    const addDish = (tabId, quantity) => http('POST', `${BFF}/owner/tabs/${tabId}/items`, { token: owner, body: { menuItemId: dishId, quantity } });
    const closeTab = async (tabId) => (await http('POST', `${BFF}/owner/tabs/${tabId}/close`, { token: owner })).body;
    // Sin token: quien escanea el QR no tiene cuenta. Se consulta cada 1 s: la ruta pública tiene límite de pedidos
    const publicTab = (code) => http('GET', `${BFF}/tabs/${code}`);
    const payTab = (code, tok, key = randomUUID()) => http('POST', `${BFF}/tabs/${code}/pay`, { headers: { 'idempotency-key': key }, body: { token: tok } });
    const waitPublic = (description, code, condition, timeoutMs = 20_000) =>
      waitFor(description, async () => {
        const res = await publicTab(code);
        return res.status === 200 && condition(res.body) ? res.body : null;
      }, timeoutMs, 1000);

    // a) Una mesa sin reserva: abrir, cargar, cerrar y pagar desde el celular
    const opened = await openTab({ tableNumber: 1 });
    const tabId = opened.body?.id;
    check('el dueño abre la cuenta de la mesa 1 (201)', opened.status === 201 && opened.body.status === 'OPEN', `${opened.status} ${JSON.stringify(opened.body)}`);
    check('la misma mesa no puede tener dos cuentas a la vez (409)', (await openTab({ tableNumber: 1 })).status === 409);
    check('un cliente no ve las cuentas del local (404)', (await http('GET', `${base}/tabs`, { token: customer })).status === 404);
    const added = await addDish(tabId, 2);
    check('carga 2 platos con el precio de la carta', added.status === 201 && added.body.totalCents === 2_500_000, `${added.status} ${JSON.stringify(added.body)}`);

    const closed = await closeTab(tabId);
    const code = closed?.payToken;
    check('al cerrar, el total queda fijo y sale el código del QR', closed?.status === 'CLOSED' && closed.amountDueCents === 2_500_000 && /^[A-Za-z0-9_-]{32}$/.test(code ?? ''), JSON.stringify(closed));
    check('ya no se pueden agregar platos (409)', (await addDish(tabId, 1)).status === 409);

    const page = await waitPublic('el cobro de la cuenta (lo crea el evento tab.closed)', code, (body) => body.payment !== null);
    check('sin sesión se ve el detalle y el cobro pendiente, sin datos del dueño', page.tab.amountDueCents === 2_500_000 && page.tab.items.length === 1 && page.payment.status === 'PENDING' && !('ownerId' in page.tab), JSON.stringify(page));

    const declined = await payTab(code, 'tok_declined');
    check('una tarjeta rechazada no anula nada: el cobro sigue pendiente, con el motivo', declined.status === 200 && declined.body.status === 'PENDING' && !!declined.body.failureReason, JSON.stringify(declined.body));
    const key = randomUUID();
    const approved = await payTab(code, 'tok_approved', key);
    check('con otra tarjeta se aprueba (200 SUCCEEDED)', approved.status === 200 && approved.body.status === 'SUCCEEDED', JSON.stringify(approved.body));
    const replay = await payTab(code, 'tok_approved', key);
    check('repetir con la misma Idempotency-Key no cobra de nuevo', replay.status === 200 && replay.headers.get('idempotent-replayed') === 'true');
    check('pagar otra vez con otra clave da 409 (ya está paga)', (await payTab(code, 'tok_approved')).status === 409);

    await waitPublic('la cuenta paga (evento tab-payment.succeeded)', code, (body) => body.tab.status === 'PAID');
    check('la cuenta queda PAID', true);
    const notice = await waitFor('aviso al dueño de que la mesa pagó', async () =>
      (await http('GET', `${BFF}/notifications?limit=50`, { token: owner })).body.data.find((n) => n.type === 'OWNER_TAB_PAID' && n.body.includes(`E2E Resto ${RUN}`)),
    );
    check('al dueño le llega "La mesa 1 pagó" (evento tab.paid)', notice.title === 'La mesa 1 pagó', JSON.stringify(notice));

    // b) Con reserva: la seña ya pagada se descuenta, y un pago lento se resuelve por webhook
    const booked = (await reserve(slot(freshDay(), '13:00'))).body;
    await payOk(booked.id, 'tok_approved');
    await waitStatus(booked.id, 'CONFIRMED');
    const withReservation = await openTab({ reservationId: booked.id });
    check('la mesa se liberó al pagar y se abre otra cuenta, desde la reserva, con su seña', withReservation.status === 201 && withReservation.body.depositCents === booked.depositCents, `${withReservation.status} ${JSON.stringify(withReservation.body)}`);
    await addDish(withReservation.body.id, 1);
    const closedWithDeposit = await closeTab(withReservation.body.id);
    check('al cerrar se descuenta la seña', closedWithDeposit.amountDueCents === 1_250_000 - booked.depositCents, JSON.stringify(closedWithDeposit));
    check('abrir y cerrar la cuenta no marca la asistencia: la reserva sigue confirmada', (await reservation(booked.id)).status === 'CONFIRMED');
    await waitPublic('el cobro de la cuenta con seña', closedWithDeposit.payToken, (body) => body.payment !== null);
    const slow = await payTab(closedWithDeposit.payToken, 'tok_slow');
    check('con la pasarela lenta responde 202 PROCESSING', slow.status === 202 && slow.body.status === 'PROCESSING', `${slow.status} ${JSON.stringify(slow.body)}`);
    await waitPublic('la cuenta paga por webhook', closedWithDeposit.payToken, (body) => body.tab.status === 'PAID', 30_000);
    check('el webhook confirma el pago y la cuenta queda PAID', true);
    await waitStatus(booked.id, 'COMPLETED');
    check('al pagar la cuenta, la reserva queda sola como "asistió" (evento tab.paid), aunque todavía no empezó', true);

    // c) Anulada: el QR deja de servir
    const third = (await openTab({ tableNumber: 1 })).body;
    await addDish(third.id, 1);
    const closedThird = await closeTab(third.id);
    const cancelled = await http('POST', `${BFF}/owner/tabs/${third.id}/cancel`, { token: owner });
    check('el dueño anula una cuenta que esperaba el pago', cancelled.status === 200 && cancelled.body.status === 'CANCELLED', JSON.stringify(cancelled.body));
    check('el QR de una cuenta anulada da 404', (await publicTab(closedThird.payToken)).status === 404);
    check('un código inventado da 404', (await publicTab('x'.repeat(32))).status === 404);

    if (dishId) await http('DELETE', `${base}/menu-items/${dishId}`, { token: owner });
  }

  // ------------------------------------------------------------------ 16
  section('16. Elegir la pasarela: la lista es pública y el cobro usa la elegida');
  {
    const gateways = await http('GET', `${BFF}/payment-gateways`);
    const list = Array.isArray(gateways.body) ? gateways.body : [];
    check('GET /payment-gateways responde sin sesión, con la simulada habilitada', gateways.status === 200 && list.some((g) => g.name === 'simulated'), JSON.stringify(gateways.body));
    check('solo expone el nombre y, si corresponde, la credencial pública', list.every((g) => Object.keys(g).every((k) => k === 'name' || k === 'publicKey')));

    // Un cliente nuevo: los escenarios anteriores dejan reservas esperando la seña y hay un tope por cliente
    const payer = await register('CUSTOMER', 'gateways');
    const r = (await reserve(slot(freshDay()), {}, payer)).body;
    const unknown = await pay(r.id, 'tok_approved', randomUUID(), payer, { provider: 'no-habilitada' });
    check('una pasarela no habilitada da 400 y no cobra', unknown.status === 400 && (await payment(r.id, payer)).status === 'PENDING', String(unknown.status));
    const chosen = await pay(r.id, 'tok_approved', randomUUID(), payer, { provider: 'simulated' });
    check('eligiendo la simulada a mano, cobra con ella', chosen.status === 200 && chosen.body.status === 'SUCCEEDED', JSON.stringify(chosen.body));
    await waitStatus(r.id, 'CONFIRMED', payer);
  }

  // ------------------------------------------------------------------ 7
  if (process.env.E2E_EXPIRY === '1') {
    section('7. Vencimiento: si no paga a tiempo, la mesa se libera');
    const day = freshDay();
    const r = (await reserve(slot(day))).body;
    const until = new Date(r.expiresAt).getTime() - Date.now();
    log(`  (esperando el vencimiento: ~${Math.ceil(until / 1000)} s + el ciclo del vencimiento automático)`);
    await waitFor('reserva EXPIRED', async () => (await reservation(r.id)).status === 'EXPIRED', until + 90_000);
    check('la reserva pasa a EXPIRED', true);
    await waitFor('pago EXPIRED', async () => (await payment(r.id)).status === 'EXPIRED');
    check('el pago pendiente pasa a EXPIRED', true);
    check('la mesa se liberó', (await reserve(slot(day))).status === 201);
    const late = await pay(r.id, 'tok_approved');
    check('pagar después de vencer da 409', late.status === 409, String(late.status));
  } else {
    log('\n(El escenario de vencimiento se omite; activalo con E2E_EXPIRY=1)');
  }
}

main()
  .then(() => {
    log(`\n${passed} verificaciones correctas, ${failed} fallidas`);
    process.exit(failed === 0 ? 0 : 1);
  })
  .catch((error) => {
    log(`\n✗ ${error.message}`);
    process.exit(1);
  });
