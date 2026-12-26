import { QRCodeSVG } from 'qrcode.react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  useAddTabItem,
  useCancelTab,
  useCloseTab,
  useMyRestaurants,
  useOpenTab,
  useOwnerMenu,
  useOwnerPaidTabs,
  useOwnerReservations,
  useOwnerTabs,
  useRemoveTabItem,
} from '../api/hooks';
import type { MenuItem, Restaurant, Tab } from '../api/types';
import { Button, EmptyState, ErrorNotice, Field, inputClass, Spinner, Stepper } from '../components/ui';
import { dateInputValue, formatMoney, formatTime } from '../lib/format';
import { useAppDispatch } from '../store';
import { toastActions } from '../store/toastSlice';

/** La dirección que abre quien escanea el QR. */
const payUrl =(payToken: string) => `${window.location.origin}/pagar/${payToken}`;

function tableState(tab: Tab | undefined): { label: string; tone: string } {
  if (!tab) return { label: 'Libre', tone: 'text-muted' };
  if (tab.status === 'OPEN') return { label: `Abierta · ${formatMoney(tab.totalCents, tab.currency)}`, tone: 'text-sifon-dark' };
  return { label: `Esperando el pago · ${formatMoney(tab.amountDueCents, tab.currency)}`, tone: 'text-amber-ink' };
}

function Totals({ tab }: { tab: Tab }) {
  return (
    <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm">
      <dt className="text-muted">Total</dt>
      <dd className="text-right tabular-nums">{formatMoney(tab.totalCents, tab.currency)}</dd>
      {tab.depositCents > 0 && (
        <>
          <dt className="text-muted">Seña ya pagada</dt>
          <dd className="text-right tabular-nums">− {formatMoney(tab.depositCents, tab.currency)}</dd>
        </>
      )}
      <dt className="font-semibold">Falta pagar</dt>
      <dd className="text-right font-display text-lg font-semibold tabular-nums">{formatMoney(tab.amountDueCents, tab.currency)}</dd>
    </dl>
  );
}

/**
 * Mesa libre: se abre sin reserva o con una de las reservas de hoy en esa mesa (su seña se descuenta al cerrar).
 * Una mesa puede tener varias en el día (mediodía y noche), así que cada botón dice la hora.
 * Se ofrecen también las ya marcadas como "asistió" (el dueño puede marcarla antes de abrir la cuenta), salvo las
 * que ya tuvieron su cuenta: al pagarla, la reserva pasa sola a "asistió".
 */
function OpenTable({ restaurantId, tableNumber }: { restaurantId: string; tableNumber: number }) {
  const dispatch = useAppDispatch();
  const open = useOpenTab(restaurantId);
  const today = dateInputValue();
  const confirmed = useOwnerReservations({ restaurantId, date: today, status: 'CONFIRMED', page: 1 });
  const completed = useOwnerReservations({ restaurantId, date: today, status: 'COMPLETED', page: 1 });
  const paid = useOwnerPaidTabs(restaurantId);
  const used = new Set(paid.data?.map((tab) => tab.reservationId));
  const reservations = [...(confirmed.data?.data ?? []), ...(completed.data?.data ?? [])]
    .filter((r) => r.tableNumber === tableNumber && !used.has(r.id))
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  const opened = () => dispatch(toastActions.push('success', `Cuenta de la mesa ${tableNumber} abierta`));

  return (
    <div className="grid gap-3">
      <p className="text-sm text-muted">La mesa está libre. Abrí la cuenta para empezar a cargar lo que piden.</p>
      {open.error && <ErrorNotice error={open.error} title="No pudimos abrir la cuenta" />}
      {reservations.map((r) => (
        // En dos renglones a propósito: en un celular el texto no entra en uno, y así la hora queda arriba, a la vista
        <Button key={r.id} className="flex-col gap-0 py-2" busy={open.isPending} onClick={() => open.mutate({ reservationId: r.id }, { onSuccess: opened })}>
          <span>Abrir con la reserva de las {formatTime(r.startsAt)}</span>{' '}
          <span className="text-xs font-medium opacity-90">
            {r.customerName ?? 'Cliente'}
            {r.depositCents > 0 && ` · seña ${formatMoney(r.depositCents)}`}
          </span>
        </Button>
      ))}
      <Button variant={reservations.length > 0 ? 'secondary' : 'primary'} busy={open.isPending} onClick={() => open.mutate({ tableNumber }, { onSuccess: opened })}>
        {reservations.length > 0 ? 'Abrir cuenta sin reserva' : 'Abrir cuenta'}
      </Button>
    </div>
  );
}

const priceOf = (dish: MenuItem, variantName: string) =>
  dish.priceCents + (dish.variants.find((v) => v.name === variantName)?.priceDeltaCents ?? 0);

function AddItem({ tab }: { tab: Tab }) {
  const menu = useOwnerMenu(tab.restaurantId);
  const add = useAddTabItem();
  const [dishId, setDishId] = useState('');
  const [variantName, setVariantName] = useState('');
  const [quantity, setQuantity] = useState(1);

  const categories = (menu.data ?? [])
    .map((c) => ({ ...c, items: c.items.filter((item) => item.available && item.id) }))
    .filter((c) => c.items.length > 0);
  const dish = categories.flatMap((c) => c.items).find((item) => item.id === dishId);

  if (menu.isPending) return <p className="flex items-center gap-2 text-sm text-muted"><Spinner small /> Cargando la carta…</p>;
  if (menu.error) return <ErrorNotice error={menu.error} onRetry={() => void menu.refetch()} title="No pudimos cargar la carta" />;
  if (categories.length === 0) return <p className="text-sm text-muted">La carta no tiene platos disponibles. <Link to={`/panel/restaurantes/${tab.restaurantId}/carta`} className="font-semibold text-sifon-dark underline">Editar la carta</Link></p>;

  return (
    <form
      className="grid gap-3 rounded-xl border border-line p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!dish?.id) return;
        add.mutate(
          { tabId: tab.id, menuItemId: dish.id, variantName: variantName || undefined, quantity },
          { onSuccess: () => { setDishId(''); setVariantName(''); setQuantity(1); } },
        );
      }}
    >
      <Field label="Plato">
        <select className={inputClass} value={dishId} onChange={(e) => { setDishId(e.target.value); setVariantName(''); }}>
          <option value="">Elegí un plato…</option>
          {categories.map((c) => (
            <optgroup key={c.category} label={c.category}>
              {c.items.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · {formatMoney(item.priceCents)}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </Field>
      {dish && dish.variants.length > 0 && (
        <Field label="Variante">
          <select className={inputClass} value={variantName} onChange={(e) => setVariantName(e.target.value)}>
            <option value="">Sin variante</option>
            {dish.variants.map((v) => (
              <option key={v.name} value={v.name}>
                {v.name} · {formatMoney(priceOf(dish, v.name))}
              </option>
            ))}
          </select>
        </Field>
      )}
      <Stepper label="Cantidad" value={quantity} min={1} max={50} onChange={setQuantity} decreaseLabel="Uno menos" increaseLabel="Uno más" />
      {add.error && <ErrorNotice error={add.error} title="No pudimos agregar el plato" />}
      <Button type="submit" variant="secondary" busy={add.isPending} disabled={!dish}>
        Agregar{dish ? ` · ${formatMoney(priceOf(dish, variantName) * quantity)}` : ''}
      </Button>
    </form>
  );
}

function CancelTab({ tab }: { tab: Tab }) {
  const dispatch = useAppDispatch();
  const cancel = useCancelTab();
  const [confirming, setConfirming] = useState(false);

  if (!confirming) {
    return (
      <Button variant="ghost" onClick={() => setConfirming(true)}>
        Anular la cuenta
      </Button>
    );
  }
  return (
    <div className="grid gap-2 rounded-xl bg-danger-soft p-4">
      <p className="text-sm font-medium text-danger">
        ¿Anular la cuenta de la mesa {tab.tableNumber}? La mesa queda libre
        {tab.status === 'CLOSED' ? ' y el QR deja de servir (si alguien pagó justo antes, se le devuelve el dinero).' : '.'}
      </p>
      {cancel.error && <ErrorNotice error={cancel.error} title="No pudimos anular la cuenta" />}
      <div className="flex gap-2">
        <Button
          variant="danger"
          busy={cancel.isPending}
          onClick={() => cancel.mutate(tab.id, { onSuccess: () => dispatch(toastActions.push('success', `Cuenta de la mesa ${tab.tableNumber} anulada`)) })}
        >
          Sí, anular
        </Button>
        <Button variant="secondary" disabled={cancel.isPending} onClick={() => setConfirming(false)}>
          No
        </Button>
      </div>
    </div>
  );
}

function OpenTab({ tab }: { tab: Tab }) {
  const remove = useRemoveTabItem();
  const close = useCloseTab();

  return (
    <div className="grid gap-4">
      {tab.customerName && <p className="text-sm text-muted">Reserva de {tab.customerName}</p>}
      {tab.items.length === 0 ? (
        <p className="text-sm text-muted">Todavía no hay nada cargado.</p>
      ) : (
        <ul className="grid divide-y divide-line">
          {tab.items.map((item) => (
            <li key={item.id} className="flex items-center justify-between gap-3 py-2">
              <span className="min-w-0">
                <span className="font-medium">
                  {item.quantity} × {item.name}
                </span>
                {item.variantName && <span className="text-sm text-muted"> · {item.variantName}</span>}
                <span className="block text-sm tabular-nums text-muted">{formatMoney(item.unitPriceCents * item.quantity, tab.currency)}</span>
              </span>
              <Button
                variant="ghost"
                aria-label={`Quitar ${item.name}`}
                disabled={remove.isPending}
                onClick={() => remove.mutate({ tabId: tab.id, itemId: item.id })}
              >
                Quitar
              </Button>
            </li>
          ))}
        </ul>
      )}
      {remove.error && <ErrorNotice error={remove.error} title="No pudimos quitar el plato" />}
      <AddItem tab={tab} />
      <Totals tab={tab} />
      {close.error && <ErrorNotice error={close.error} title="No pudimos cerrar la cuenta" />}
      <Button busy={close.isPending} disabled={tab.items.length === 0} onClick={() => close.mutate(tab.id)}>
        Cerrar la cuenta y mostrar el QR
      </Button>
      <CancelTab tab={tab} />
    </div>
  );
}

/** Cuenta cerrada: el QR para que la mesa pague desde el celular. El panel se refresca solo y la mesa se libera cuando pagan. */
function ClosedTab({ tab }: { tab: Tab }) {
  const url = payUrl(tab.payToken ?? '');
  return (
    <div className="grid gap-4">
      <div className="grid justify-items-center gap-3 rounded-xl border border-line bg-white p-5 text-center text-ink">
        <QRCodeSVG value={url} size={208} marginSize={2} title={`QR para pagar la mesa ${tab.tableNumber}`} />
        <p className="font-display text-2xl font-semibold tabular-nums">{formatMoney(tab.amountDueCents, tab.currency)}</p>
        <p className="text-sm">Que la mesa escanee el código para pagar desde el celular.</p>
        <a href={url} target="_blank" rel="noreferrer" className="text-sm font-semibold text-sifon-dark underline">
          Abrir la página de pago
        </a>
      </div>
      <p role="status" className="flex items-center gap-2 text-sm text-muted">
        <Spinner small /> Esperando el pago. La mesa se libera sola cuando pagan.
      </p>
      <Totals tab={tab} />
      <CancelTab tab={tab} />
    </div>
  );
}

function TableDetail({ restaurantId, tableNumber, tab }: { restaurantId: string; tableNumber: number; tab: Tab | undefined }) {
  // En el celular el detalle queda debajo de la grilla: con muchas mesas, tocar una no mostraría nada sin scrollear.
  // Se monta de nuevo con cada mesa elegida (key), así que esto corre en cada elección. En pantallas anchas va al costado.
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (window.matchMedia?.('(max-width: 1023px)').matches) ref.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, []);

  return (
    <section ref={ref} aria-labelledby="table-detail" className="grid scroll-mt-4 content-start gap-4 rounded-2xl border border-line bg-surface p-5">
      <h2 id="table-detail" className="font-display text-2xl font-semibold">
        Mesa {tableNumber}
      </h2>
      {!tab && <OpenTable restaurantId={restaurantId} tableNumber={tableNumber} />}
      {tab?.status === 'OPEN' && <OpenTab tab={tab} />}
      {tab?.status === 'CLOSED' && <ClosedTab tab={tab} />}
    </section>
  );
}

function Tables({ restaurant }: { restaurant: Restaurant }) {
  const tabs = useOwnerTabs(restaurant.id);
  const [selected, setSelected] = useState<number | null>(null);

  if (tabs.isPending) return <p className="flex items-center gap-3 text-muted"><Spinner /> Cargando las mesas…</p>;
  if (tabs.error && !tabs.data) return <ErrorNotice error={tabs.error} onRetry={() => void tabs.refetch()} title="No pudimos cargar las cuentas" />;

  const byTable = new Map((tabs.data ?? []).map((tab) => [tab.tableNumber, tab]));
  // Una cuenta de una mesa que después se quitó del restaurante igual se muestra: hay que poder cobrarla
  const numbers = [...new Set([...restaurant.tables.map((t) => t.number), ...byTable.keys()])].sort((a, b) => a - b);
  if (numbers.length === 0) return <EmptyState title="Este restaurante no tiene mesas cargadas" />;

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_26rem] lg:items-start">
      <ul aria-label="Mesas" className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {numbers.map((number) => {
          const state = tableState(byTable.get(number));
          const active = selected === number;
          return (
            <li key={number}>
              <button
                type="button"
                aria-pressed={active}
                onClick={() => setSelected(number)}
                className={`grid min-h-20 w-full content-center justify-items-start gap-1 rounded-xl border px-3 py-2 text-left ${
                  active ? 'border-ink bg-ink text-white' : 'border-line bg-surface hover:border-sifon'
                }`}
              >
                <span className="font-display text-xl font-bold">Mesa {number}</span>
                <span className={`text-xs font-semibold ${active ? 'text-white/85' : state.tone}`}>{state.label}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {selected === null ? (
        <p className="text-sm text-muted">Elegí una mesa para abrir su cuenta, cargar lo que piden o mostrar el QR para pagar.</p>
      ) : (
        <TableDetail key={selected} restaurantId={restaurant.id} tableNumber={selected} tab={byTable.get(selected)} />
      )}
    </div>
  );
}

export function TablesPage() {
  const restaurants = useMyRestaurants();
  const [chosen, setChosen] = useState('');
  const list = restaurants.data ?? [];
  const restaurant = list.find((r) => r.id === chosen) ?? list[0];

  return (
    <div className="grid gap-6">
      <div className="grid gap-1">
        <Link to="/panel" className="text-sm font-semibold text-sifon-dark underline">
          ← Volver al panel
        </Link>
        <h1 className="text-3xl font-bold">Mesas y cuentas</h1>
      </div>

      {restaurants.isPending && (
        <p className="flex items-center gap-3 text-muted">
          <Spinner /> Cargando tus restaurantes…
        </p>
      )}
      {restaurants.error && <ErrorNotice error={restaurants.error} onRetry={() => void restaurants.refetch()} title="No pudimos cargar tus restaurantes" />}
      {restaurants.data && list.length === 0 && <EmptyState title="Todavía no tenés ningún restaurante" />}

      {list.length > 1 && (
        <Field label="Restaurante">
          <select className={inputClass} value={restaurant?.id} onChange={(e) => setChosen(e.target.value)}>
            {list.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      {restaurant && <Tables key={restaurant.id} restaurant={restaurant} />}
    </div>
  );
}
