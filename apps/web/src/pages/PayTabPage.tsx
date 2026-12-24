import { useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { isTabSettling, usePayTab, usePublicTab } from '../api/hooks';
import type { PublicTab } from '../api/types';
import { Button, ErrorNotice, Spinner } from '../components/ui';
import { ApiError } from '../lib/api';
import { failureReasonLabel, formatMoney, newIdempotencyKey } from '../lib/format';

/** Medios de prueba de la pasarela simulada. Un rechazo no anula nada: se puede probar con otro. */
const TEST_CARDS = [
  { token: 'tok_approved', label: 'Tarjeta aprobada', hint: 'El pago se aprueba al instante' },
  { token: 'tok_declined', label: 'Tarjeta rechazada', hint: 'El banco rechaza el pago: podés probar con otra' },
  { token: 'tok_insufficient_funds', label: 'Sin fondos', hint: 'Rechazo por fondos insuficientes' },
  { token: 'tok_slow', label: 'Pago lento', hint: 'La pasarela tarda unos segundos y avisa después' },
  { token: 'tok_error', label: 'Pasarela caída', hint: 'No se cobra nada: se puede reintentar' },
] as const;

function Bill({ tab }: { tab: PublicTab }) {
  return (
    <article aria-label="Detalle de la cuenta" className="grid gap-4 rounded-2xl border border-line bg-surface p-5">
      <ul className="grid divide-y divide-line">
        {tab.items.map((item, index) => (
          <li key={index} className="flex justify-between gap-3 py-2">
            <span className="min-w-0">
              {item.quantity} × {item.name}
              {item.variantName && <span className="text-sm text-muted"> · {item.variantName}</span>}
            </span>
            <span className="tabular-nums">{formatMoney(item.unitPriceCents * item.quantity, tab.currency)}</span>
          </li>
        ))}
      </ul>
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 border-t border-line pt-3 text-sm">
        <dt className="text-muted">Total</dt>
        <dd className="text-right tabular-nums">{formatMoney(tab.totalCents, tab.currency)}</dd>
        {tab.depositCents > 0 && (
          <>
            <dt className="text-muted">Seña que ya pagaste al reservar</dt>
            <dd className="text-right tabular-nums">− {formatMoney(tab.depositCents, tab.currency)}</dd>
          </>
        )}
        <dt className="font-semibold">A pagar</dt>
        <dd className="text-right font-display text-xl font-semibold tabular-nums">{formatMoney(tab.amountDueCents, tab.currency)}</dd>
      </dl>
    </article>
  );
}

export function PayTabPage() {
  const { code = '' } = useParams();
  const { data, error, isPending, refetch } = usePublicTab(code);
  const pay = usePayTab(code);
  const [token, setToken] = useState<string>(TEST_CARDS[0].token);

  // Igual que al pagar la seña: la clave identifica "este intento" y se conserva mientras no cambie el medio de pago,
  // así reintentar tras un corte no cobra dos veces. Después de un rechazo hace falta una clave nueva.
  const attempt = useRef<{ token: string; key: string } | null>(null);
  function keyFor(selected: string): string {
    if (attempt.current?.token !== selected) attempt.current = { token: selected, key: newIdempotencyKey() };
    return attempt.current.key;
  }

  if (isPending) {
    return (
      <div className="flex items-center gap-3 text-muted">
        <Spinner /> Cargando la cuenta…
      </div>
    );
  }
  if (error instanceof ApiError && error.status === 404) {
    return (
      <div className="mx-auto grid max-w-xl gap-3">
        <h1 className="text-3xl font-bold">No encontramos esta cuenta</h1>
        <p className="text-muted">Puede que el código esté mal o que el local la haya anulado. Pedile al mozo que te muestre el QR de nuevo.</p>
      </div>
    );
  }
  if (error || !data) return <ErrorNotice error={error} onRetry={() => void refetch()} title="No pudimos cargar la cuenta" />;

  const { tab, payment, warnings } = data;
  const paid = tab.status === 'PAID';
  const settling = isTabSettling(data);
  const processing = pay.data?.processing || payment?.status === 'PROCESSING';
  const amount = formatMoney(tab.amountDueCents, tab.currency);
  const retryable = pay.error instanceof ApiError && (pay.error.status === 0 || pay.error.status >= 500);
  const canPay = tab.status === 'CLOSED' && payment?.status === 'PENDING';

  return (
    <div className="mx-auto grid max-w-xl gap-6">
      <div className="grid gap-1">
        <p className="text-sm font-semibold text-muted">
          {tab.restaurantName} · Mesa {tab.tableNumber}
        </p>
        <h1 className="text-3xl font-bold">{paid ? '¡Listo, la cuenta está paga!' : 'Tu cuenta'}</h1>
      </div>

      <Bill tab={tab} />

      {paid && (
        <div role="status" className="rounded-xl bg-ok-soft p-5 text-ok">
          <p className="font-semibold">Gracias. Le avisamos al local que la mesa ya pagó.</p>
        </div>
      )}

      {!paid && settling && (
        <div role="status" className="flex items-center gap-3 rounded-xl bg-sifon-soft p-5 text-sifon-dark">
          <Spinner />
          <p className="font-medium">
            {payment === null
              ? 'Estamos preparando el cobro. Esto tarda un instante…'
              : processing
                ? 'La pasarela está procesando tu pago. Esto tarda unos segundos…'
                : 'Pago aprobado. Estamos cerrando la cuenta…'}
          </p>
        </div>
      )}

      {warnings.length > 0 && <ErrorNotice error={new Error(warnings[0]?.message)} onRetry={() => void refetch()} title="No pudimos consultar el pago" />}

      {canPay && (
        <form
          className="grid gap-5 rounded-2xl border border-line bg-surface p-5 sm:p-6"
          onSubmit={(e) => {
            e.preventDefault();
            pay.mutate(
              { token, idempotencyKey: keyFor(token) },
              // Rechazado (PENDING con motivo): ese intento terminó. El próximo es otro pedido y lleva otra clave
              { onSuccess: (result) => { if (!result.processing && result.payment.status === 'PENDING') attempt.current = null; } },
            );
          }}
        >
          <fieldset className="grid gap-2">
            <legend className="mb-1 text-sm font-semibold">Medio de pago de prueba</legend>
            <p className="mb-1 text-xs text-muted">Es una pasarela simulada: elegí qué querés que pase. No se cobra dinero real.</p>
            {TEST_CARDS.map((card) => (
              <label
                key={card.token}
                className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 ${token === card.token ? 'border-sifon bg-sifon-soft' : 'border-line hover:border-sifon'}`}
              >
                <input type="radio" name="token" className="mt-1 shrink-0 accent-sifon" value={card.token} checked={token === card.token} onChange={() => setToken(card.token)} />
                <span className="grid">
                  <span className="font-medium">{card.label}</span>
                  <span className="text-sm text-muted">{card.hint}</span>
                </span>
              </label>
            ))}
          </fieldset>

          {payment.failureReason && (
            <ErrorNotice error={new Error(failureReasonLabel(payment.failureReason))} title="El último intento se rechazó. Podés probar con otro medio de pago." />
          )}
          {pay.error && (
            <ErrorNotice
              error={pay.error}
              title={retryable ? 'No se pudo completar el pago. No se cobró nada: podés reintentar.' : 'No se pudo procesar el pago'}
            />
          )}

          <Button type="submit" busy={pay.isPending}>
            Pagar {amount}
          </Button>
        </form>
      )}
    </div>
  );
}
