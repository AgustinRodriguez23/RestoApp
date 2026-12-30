import { createHmac, timingSafeEqual } from 'node:crypto';
import { InvalidWebhookError } from './payment-gateway';

export interface MercadoPagoSignatureInput {
  /** Header `x-signature`: `ts=<unix>,v1=<hex>`. */
  signature?: string;
  /** Header `x-request-id`. */
  requestId?: string;
  /** `data.id` de la QUERY (no del cuerpo): es lo que firma Mercado Pago. */
  dataId?: string;
}

/**
 * Lo que firma Mercado Pago: `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`. Si falta un valor, su par no va.
 * Es lo mismo que hace el validador del SDK oficial de Node (mercadopago, utils/webhook).
 */
function manifest({ dataId, requestId }: MercadoPagoSignatureInput, ts: string): string {
  return `${dataId ? `id:${dataId};` : ''}${requestId ? `request-id:${requestId};` : ''}ts:${ts};`;
}

/**
 * Verifica la firma de un webhook de Mercado Pago: HMAC-SHA256 (hex) del manifiesto con la clave secreta de la app.
 *
 * A diferencia de la simulada, **no firma el cuerpo**: firma el id del pago, el id del pedido y la hora. Por eso el
 * cuerpo no se usa para nada que importe: el resultado del pago se le pregunta a Mercado Pago con ese id firmado.
 *
 * Tampoco se rechazan firmas viejas por la hora (la simulada tolera 5 min): Mercado Pago reintenta los avisos cada
 * 15 minutos y no está documentado si vuelve a firmar. Repetir un aviso viejo no le sirve a nadie: solo hace que
 * consultemos el estado real del pago, y el resultado se aplica una sola vez.
 */
export function verifyMercadoPagoSignature(secret: string, input: MercadoPagoSignatureInput): void {
  if (!input.signature) throw new InvalidWebhookError('falta la firma del webhook (x-signature)');

  const parts = new Map(
    input.signature.split(',').map((part) => {
      const [key, ...rest] = part.trim().split('=');
      return [key.trim().toLowerCase(), rest.join('=').trim()] as const;
    }),
  );
  const ts = parts.get('ts');
  const received = parts.get('v1');
  if (!ts || !/^\d+$/.test(ts) || !received) throw new InvalidWebhookError('la firma del webhook tiene un formato inválido');

  const expected = createHmac('sha256', secret).update(manifest(input, ts)).digest();
  const actual = Buffer.from(received, 'hex');
  // timingSafeEqual: no revela cuántos bytes coinciden; exige el mismo largo, por eso se compara antes
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new InvalidWebhookError('la firma del webhook no coincide');
  }
}

/** Firma como lo haría Mercado Pago. Solo para tests. */
export function signMercadoPago(secret: string, input: Omit<MercadoPagoSignatureInput, 'signature'>, ts = Math.floor(Date.now() / 1000)): string {
  const v1 = createHmac('sha256', secret).update(manifest(input, String(ts))).digest('hex');
  return `ts=${ts},v1=${v1}`;
}
