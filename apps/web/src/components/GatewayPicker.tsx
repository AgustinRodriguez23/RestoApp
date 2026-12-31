import type { PaymentGateway } from '../api/types';

const LABELS: Record<string, { label: string; hint: string }> = {
  simulated: { label: 'Pasarela simulada', hint: 'Elegís qué pasa: aprobado, rechazado, lento o caído' },
  mercadopago: { label: 'Mercado Pago (modo prueba)', hint: 'El formulario real de Mercado Pago, con tarjetas de prueba' },
};

/** Elegir con qué pasarela pagar. Con una sola habilitada no hay nada que elegir y no se muestra. */
export function GatewayPicker({ gateways, value, onChange, disabled = false }: {
  gateways: PaymentGateway[];
  value: string;
  onChange: (name: string) => void;
  disabled?: boolean;
}) {
  if (gateways.length < 2) return null;
  return (
    <fieldset className="grid gap-2" disabled={disabled}>
      <legend className="mb-1 text-sm font-semibold">¿Cómo querés pagar?</legend>
      {gateways.map(({ name }) => (
        <label
          key={name}
          className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 ${value === name ? 'border-sifon bg-sifon-soft' : 'border-line hover:border-sifon'}`}
        >
          <input type="radio" name="gateway" className="mt-1 shrink-0 accent-sifon" value={name} checked={value === name} onChange={() => onChange(name)} />
          <span className="grid">
            <span className="font-medium">{LABELS[name]?.label ?? name}</span>
            {LABELS[name] && <span className="text-sm text-muted">{LABELS[name].hint}</span>}
          </span>
        </label>
      ))}
    </fieldset>
  );
}
