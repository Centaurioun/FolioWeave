import { apiFetch } from './local-api-token.ts';

export const AI_SUGGESTION_CLIENT_TIMEOUT_MS = 20_000;

export interface AiSuggestionRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

function resolveClientTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== 'number') return AI_SUGGESTION_CLIENT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs)) return AI_SUGGESTION_CLIENT_TIMEOUT_MS;
  return timeoutMs > 0 ? timeoutMs : AI_SUGGESTION_CLIENT_TIMEOUT_MS;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function mapAiRequestError(error: unknown, timedOut: boolean, callerSignal?: AbortSignal): never {
  if (timedOut) {
    throw new Error('AI_REQUEST_TIMEOUT');
  }
  if (callerSignal?.aborted || isAbortError(error)) {
    throw new Error('AI_REQUEST_CANCELLED');
  }
  throw error;
}

function linkCallerSignal(
  controller: AbortController,
  callerSignal?: AbortSignal
): () => void {
  if (!callerSignal) return () => {};
  if (callerSignal.aborted) {
    throw new Error('AI_REQUEST_CANCELLED');
  }
  const onAbort = () => controller.abort();
  callerSignal.addEventListener('abort', onAbort, { once: true });
  return () => callerSignal.removeEventListener('abort', onAbort);
}

export async function postAiSuggestionRequest<T>(
  url: string,
  payload: unknown,
  parseResponse: (response: Response) => Promise<T>,
  options: AiSuggestionRequestOptions = {}
): Promise<T> {
  const timeoutMs = resolveClientTimeoutMs(options.timeoutMs);
  const controller = new AbortController();
  const unlinkCallerSignal = linkCallerSignal(controller, options.signal);
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await apiFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return await parseResponse(response);
  } catch (error) {
    return mapAiRequestError(error, timedOut, options.signal);
  } finally {
    clearTimeout(timer);
    unlinkCallerSignal();
  }
}
