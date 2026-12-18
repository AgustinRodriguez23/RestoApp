import { BadGatewayException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { currentCorrelationId } from '../observability/request-context';

/** Falla que vale la pena reintentar: red caída, timeout o error 5xx del otro servicio. */
class TransientError extends Error {}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface UpstreamOptions {
  /** Nombre del otro servicio, para los logs y los mensajes de error. */
  name: string;
  /** Qué se busca, para el 404 ("Restaurante no encontrado"). */
  notFound: string;
  baseUrl: string;
  timeoutMs: number;
  retryDelayMs: number;
}

/**
 * GET a otro servicio, con timeout (nunca esperar para siempre) y un reintento si falla la red o responde 5xx
 * (cubre un reinicio o un corte breve). Es la parte síncrona de la arquitectura: mientras el otro servicio no
 * responda, la operación no se puede hacer, y se avisa con un 503 claro.
 * Un 404 del otro lado es un 404 acá. Cualquier otra respuesta rara es un 502 (el error es del otro servicio).
 */
export async function getJson(options: UpstreamOptions, path: string, logger: Logger, authorization?: string): Promise<unknown> {
  const maxAttempts = 2;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchOnce(options, path, logger, authorization);
    } catch (error) {
      if (!(error instanceof TransientError)) throw error;
      logger.warn(`${options.name} falló (intento ${attempt}/${maxAttempts}): ${error.message}`);
      if (attempt >= maxAttempts) {
        throw new ServiceUnavailableException(`El servicio de ${options.name} no está disponible. Probá de nuevo en unos segundos.`);
      }
      await sleep(options.retryDelayMs);
    }
  }
}

async function fetchOnce(options: UpstreamOptions, path: string, logger: Logger, authorization?: string): Promise<unknown> {
  // El id de la request original viaja al otro servicio: sus logs se pueden cruzar con los de acá
  const headers: Record<string, string> = { Accept: 'application/json' };
  const correlationId = currentCorrelationId();
  if (correlationId) headers['x-correlation-id'] = correlationId;
  if (authorization) headers.authorization = authorization;

  const started = performance.now();
  const info = { upstream: options.name, method: 'GET', path };
  let response: Response;
  try {
    response = await fetch(`${options.baseUrl}${path}`, { signal: AbortSignal.timeout(options.timeoutMs), headers });
  } catch (error) {
    logger.warn({ message: 'upstream call failed', ...info, durationMs: Math.round(performance.now() - started) });
    throw new TransientError(error instanceof Error ? error.message : String(error));
  }
  const outcome = { message: 'upstream call', ...info, status: response.status, durationMs: Math.round(performance.now() - started) };
  if (response.status >= 500) logger.warn(outcome);
  else logger.log(outcome);

  if (response.status === 404) throw new NotFoundException(options.notFound);
  if (response.status >= 500) throw new TransientError(`HTTP ${response.status}`);
  if (!response.ok) throw new BadGatewayException(`El servicio de ${options.name} respondió con un error inesperado (HTTP ${response.status})`);

  try {
    return await response.json();
  } catch {
    throw new BadGatewayException(`El servicio de ${options.name} devolvió una respuesta inválida`);
  }
}

export const invalidShape = (service: string) =>
  new BadGatewayException(`El servicio de ${service} devolvió datos con un formato inesperado`);
