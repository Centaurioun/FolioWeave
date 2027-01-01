import { apiFetch } from './local-api-token.ts';

export interface TimedFetchOptions {
  timeoutMs?: number;
  defaultTimeoutMs: number;
  signal?: AbortSignal;
  timeoutErrorCode: string;
}

function resolveFetchTimeoutMs(timeoutMs: number | undefined, fallbackMs: number): number {
  const isValid = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0;
  return isValid ? Math.floor(timeoutMs) : fallbackMs;
}

function linkAbortSignal(controller: AbortController, signal?: AbortSignal): () => void {
  if (!signal) {
    return () => undefined;
  }
  const onExternalAbort = () => controller.abort(signal.reason);
  if (signal.aborted) {
    onExternalAbort();
    return () => undefined;
  }
  signal.addEventListener('abort', onExternalAbort, { once: true });
  return () => signal.removeEventListener('abort', onExternalAbort);
}

export async function fetchWithTimeout<T>(
  input: string,
  init: RequestInit,
  parseResponse: (response: Response) => Promise<T>,
  options: TimedFetchOptions,
): Promise<T> {
  const timeoutMs = resolveFetchTimeoutMs(options.timeoutMs, options.defaultTimeoutMs);
  const controller = new AbortController();
  let timedOut = false;
  const unlinkExternal = linkAbortSignal(controller, options.signal);
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await apiFetch(input, { ...init, signal: controller.signal });
    return await parseResponse(response);
  } catch (err) {
    throw timedOut ? new Error(options.timeoutErrorCode) : err;
  } finally {
    clearTimeout(timeoutId);
    unlinkExternal();
  }
}
