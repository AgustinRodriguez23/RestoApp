import { CardPayment, initMercadoPago } from '@mercadopago/sdk-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CardDetails, CardPaymentType } from '../api/types';
import { ErrorNotice, Spinner } from './ui';

type CardPaymentProps = Parameters<typeof CardPayment>[0];
type BrickSubmit = CardPaymentProps['onSubmit'];
type BrickError = Parameters<NonNullable<CardPaymentProps['onError']>>[0];

export interface CardPaymentInput {
  token: string;
  card: CardDetails;
}

const CARD_TYPES: readonly string[] = ['credit_card', 'debit_card', 'prepaid_card'] satisfies CardPaymentType[];

// Constantes fuera del componente a propósito: <CardPayment> destruye y vuelve a crear el formulario cada vez que
// recibe un objeto o una función distinta, y la pantalla de pago se redibuja cada segundo (la cuenta regresiva).
// Una seña no se paga en cuotas: así el formulario ni las ofrece.
const CUSTOMIZATION: CardPaymentProps['customization'] = { paymentMethods: { maxInstallments: 1 } };
// Sin esto, el SDK escribe en la consola los primeros dígitos de cada tarjeta que se tipea
const ignoreBin = () => {};

/**
 * Traduce lo que entrega el formulario de Mercado Pago al cuerpo que acepta el BFF. El importe no viaja: lo decide el
 * servidor. null si MP no informó el tipo de tarjeta (sin él no se puede crear la orden).
 */
function toCardPayment(formData: Parameters<BrickSubmit>[0], additionalData: Parameters<BrickSubmit>[1]): CardPaymentInput | null {
  const paymentTypeId = additionalData?.paymentTypeId;
  if (!paymentTypeId || !CARD_TYPES.includes(paymentTypeId)) return null;
  const identification = formData.payer.identification;
  return {
    token: formData.token,
    card: {
      paymentMethodId: formData.payment_method_id,
      paymentTypeId: paymentTypeId as CardPaymentType,
      installments: formData.installments,
      payerEmail: formData.payer.email ?? '',
      ...(identification?.number ? { payerIdentification: { type: identification.type, number: identification.number } } : {}),
    },
  };
}

/**
 * Formulario de tarjeta de Mercado Pago (Card Payment Brick). Los datos de la tarjeta se escriben en iframes de MP y
 * la app solo recibe un token de un solo uso: el número nunca pasa por nuestro código ni por nuestros servidores.
 */
export function MercadoPagoCardForm({ publicKey, amountCents, onPay }: {
  publicKey: string;
  amountCents: number;
  /** Cobra con el token. Si la promesa falla, el formulario se vuelve a habilitar para corregir y reintentar. */
  onPay: (input: CardPaymentInput) => Promise<void>;
}) {
  // Idempotente: el SDK solo crea otra instancia si cambia la clave. Tiene que correr antes de que el formulario se monte.
  // advancedFraudPrevention inyecta un script inline distinto en cada carga (la "huella" del dispositivo) y la CSP lo
  // bloquea: habilitarlo pediría 'unsafe-inline' o un nonce por pedido en nginx. En modo prueba no aporta; en una
  // tienda real convendría el nonce, porque mejora la tasa de aprobación.
  initMercadoPago(publicKey, { locale: 'es-AR', trackingDisabled: true, advancedFraudPrevention: false });

  const [status, setStatus] = useState<'loading' | 'ready' | 'broken'>('loading');
  const [cardError, setCardError] = useState(false);
  const initialization = useMemo(() => ({ amount: amountCents / 100 }), [amountCents]);

  // Los callbacks del formulario tienen que ser siempre los mismos (ver arriba): la última versión de onPay se lee de una ref
  const onPayRef = useRef(onPay);
  useEffect(() => {
    onPayRef.current = onPay;
  }, [onPay]);

  const onSubmit = useCallback<BrickSubmit>(async (formData, additionalData) => {
    const input = toCardPayment(formData, additionalData);
    setCardError(!input);
    if (!input) throw new Error('Mercado Pago no informó el tipo de tarjeta');
    await onPayRef.current(input);
  }, []);
  const onReady = useCallback(() => setStatus('ready'), []);
  // Los errores "non_critical" son de validación y el formulario ya los muestra junto al campo
  const onError = useCallback((error: BrickError) => {
    if (error.type === 'critical') setStatus('broken');
  }, []);

  return (
    <div className="grid gap-3">
      <div className="grid gap-1 rounded-lg bg-sifon-soft p-3 text-sm text-sifon-dark">
        <p className="font-semibold">Modo prueba: no se cobra dinero real.</p>
        <p>
          Tarjeta <span className="whitespace-nowrap font-mono">5031 7557 3453 0604</span>, vencimiento 11/30, código 123 y DNI 12345678.
        </p>
        <p>
          Como titular escribí <strong>APRO</strong> para que se apruebe u <strong>OTHE</strong> para que se rechace.
        </p>
      </div>

      {status === 'loading' && (
        <p className="flex items-center gap-3 text-sm text-muted">
          <Spinner small /> Cargando el formulario de Mercado Pago…
        </p>
      )}
      {status === 'broken' && (
        <ErrorNotice error={new Error('Probá de nuevo en unos minutos o elegí la pasarela simulada.')} title="No se pudo cargar el formulario de Mercado Pago" />
      )}
      {cardError && <ErrorNotice error={new Error('Probá con otra tarjeta.')} title="No pudimos identificar el tipo de tarjeta" />}

      <div className={status === 'broken' ? 'hidden' : undefined}>
        <CardPayment
          initialization={initialization}
          customization={CUSTOMIZATION}
          locale="es-AR"
          onSubmit={onSubmit}
          onReady={onReady}
          onError={onError}
          onBinChange={ignoreBin}
        />
      </div>
    </div>
  );
}
