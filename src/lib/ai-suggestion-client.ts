import type { AIArticleProposal } from '../../packages/contracts/src/index.ts';
import { apiFetch } from './local-api-token.ts';

export const AI_SUGGESTION_CLIENT_TIMEOUT_MS = 20_000;

export interface AiSuggestionRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SuggestArticleWithAIPayload {
  projectId: string;
  articleId: string;
  grant: string;
}

export interface SuggestArticleOfflinePayload {
  projectId: string;
  articleId: string;
  fallbackReason?: string;
}

async function parseSuggestionResponse(res: Response): Promise<{ proposal: AIArticleProposal }> {
  const data = (await res.json().catch(() => ({}))) as { proposal?: AIArticleProposal; error?: string };
  if (!res.ok) {
    throw new Error(data.error || `İstek başarısız oldu (HTTP ${res.status})`);
  }
  return data as { proposal: AIArticleProposal };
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

async function postAiSuggestionRequest(
  url: string,
  payload: unknown,
  options: AiSuggestionRequestOptions = {}
): Promise<{ proposal: AIArticleProposal }> {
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
    return await parseSuggestionResponse(response);
  } catch (error) {
    return mapAiRequestError(error, timedOut, options.signal);
  } finally {
    clearTimeout(timer);
    unlinkCallerSignal();
  }
}

export const suggestArticleWithAI = (
  payload: SuggestArticleWithAIPayload,
  options: AiSuggestionRequestOptions = {}
): Promise<{ proposal: AIArticleProposal }> =>
  postAiSuggestionRequest('/api/ai/suggest-article', payload, options);

export const suggestArticleOffline = (
  payload: SuggestArticleOfflinePayload,
  options: AiSuggestionRequestOptions = {}
): Promise<{ proposal: AIArticleProposal }> =>
  postAiSuggestionRequest('/api/ai/suggest-article-offline', payload, options);
