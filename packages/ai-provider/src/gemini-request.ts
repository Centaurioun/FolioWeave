import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { LayoutArchetype, StructuredArticle } from '../../contracts/src/index.ts';

const STRUCTURAL_SLOT_ALLOWLIST = new Set([
  'headline', 'subtitle', 'byline', 'heroImage', 'lead', 'heading', 'body',
  'pullQuote', 'table', 'footnote', 'caption',
]);

export const DEFAULT_GEMINI_TIMEOUT_MS = 15_000;
const DEFAULT_GEMINI_MAX_RETRIES = 1;

export type GeminiGenerateContentRequest = Parameters<GoogleGenAI['models']['generateContent']>[0];
export type GeminiGenerateContentFn = (
  request: GeminiGenerateContentRequest
) => Promise<{ text?: string }>;

export interface SuggestArticleGeminiOptions {
  generateContent?: GeminiGenerateContentFn;
  timeoutMs?: number;
  maxRetries?: number;
  signal?: AbortSignal;
}

export function resolveGeminiTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== 'number') return DEFAULT_GEMINI_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs)) return DEFAULT_GEMINI_TIMEOUT_MS;
  return timeoutMs > 0 ? timeoutMs : DEFAULT_GEMINI_TIMEOUT_MS;
}

export function resolveGeminiMaxRetries(maxRetries?: number): number {
  if (typeof maxRetries !== 'number') return DEFAULT_GEMINI_MAX_RETRIES;
  if (!Number.isInteger(maxRetries)) return DEFAULT_GEMINI_MAX_RETRIES;
  if (maxRetries < 0) return DEFAULT_GEMINI_MAX_RETRIES;
  return Math.min(maxRetries, 1);
}

const GEMINI_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    suggestedEditorialType: {
      type: Type.STRING,
      enum: ['essay', 'interview', 'poetry', 'review', 'dossier', 'photo-essay', 'column', 'other'],
    },
    recommendedArchetypeIds: {
      type: Type.ARRAY,
      items: { type: Type.NUMBER },
    },
    rationale: {
      type: Type.STRING,
    },
    confidence: {
      type: Type.NUMBER,
    },
    unknowns: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    },
  },
  required: [
    'suggestedEditorialType',
    'recommendedArchetypeIds',
    'rationale',
    'confidence',
    'unknowns',
  ],
};

function getHttpErrorStatus(error: Error): unknown {
  const statusHolder = error as { status?: unknown; statusCode?: unknown };
  return statusHolder.status ?? statusHolder.statusCode;
}

function isServerErrorStatus(status: unknown): boolean {
  if (typeof status !== 'number') return false;
  return status >= 500 && status < 600;
}

function isTransientProviderError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.message === 'AI_PROVIDER_TIMEOUT') return true;
  if (isServerErrorStatus(getHttpErrorStatus(error))) return true;
  return /\b5\d\d\b|timeout|timed out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|UNAVAILABLE|Service Unavailable/i.test(
    error.message
  );
}

function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function linkAttemptCallerSignal(
  attemptController: AbortController,
  callerSignal?: AbortSignal
): () => void {
  if (!callerSignal) return () => {};
  const onCallerAbort = () => {
    attemptController.abort(createAbortError('AI_PROVIDER_ABORTED'));
  };
  callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  return () => callerSignal.removeEventListener('abort', onCallerAbort);
}

function createAttemptAbortGuard(
  attemptController: AbortController,
  timeoutMs: number
): { abortPromise: Promise<never>; cleanupTimer: () => void } {
  let timedOut = false;
  const rejectCode = () => (timedOut ? 'AI_PROVIDER_TIMEOUT' : 'AI_PROVIDER_ABORTED');
  const timer = setTimeout(() => {
    timedOut = true;
    attemptController.abort(createAbortError('AI_PROVIDER_TIMEOUT'));
  }, timeoutMs);

  const abortPromise = new Promise<never>((_, reject) => {
    const onAbort = () => reject(createAbortError(rejectCode()));
    if (attemptController.signal.aborted) {
      onAbort();
      return;
    }
    attemptController.signal.addEventListener('abort', onAbort, { once: true });
  });

  return { abortPromise, cleanupTimer: () => clearTimeout(timer) };
}

async function callGenerateContentWithTimeout(
  invoke: GeminiGenerateContentFn,
  baseRequest: GeminiGenerateContentRequest,
  timeoutMs: number,
  callerSignal?: AbortSignal
): Promise<{ text?: string }> {
  if (callerSignal?.aborted) {
    throw createAbortError('AI_PROVIDER_ABORTED');
  }

  const attemptController = new AbortController();
  const unlinkCallerSignal = linkAttemptCallerSignal(attemptController, callerSignal);
  const { abortPromise, cleanupTimer } = createAttemptAbortGuard(attemptController, timeoutMs);

  const requestWithSignal = {
    ...baseRequest,
    config: {
      ...baseRequest.config,
      abortSignal: attemptController.signal,
    },
  } as GeminiGenerateContentRequest;

  try {
    return await Promise.race([invoke(requestWithSignal), abortPromise]);
  } finally {
    cleanupTimer();
    unlinkCallerSignal();
  }
}

function shouldRetryAttempt(
  error: unknown,
  attempt: number,
  maxRetries: number,
  callerSignal?: AbortSignal
): boolean {
  if (callerSignal?.aborted) return false;
  if (attempt >= maxRetries) return false;
  return isTransientProviderError(error);
}

export async function executeGeminiWithRetry(
  invoke: GeminiGenerateContentFn,
  request: GeminiGenerateContentRequest,
  timeoutMs: number,
  maxRetries: number,
  callerSignal?: AbortSignal
): Promise<{ text?: string }> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await callGenerateContentWithTimeout(invoke, request, timeoutMs, callerSignal);
    } catch (error) {
      lastError = error;
      if (!shouldRetryAttempt(error, attempt, maxRetries, callerSignal)) {
        throw error;
      }
    }
  }

  throw lastError;
}

export function buildGeminiSuggestionRequest(
  article: StructuredArticle,
  eligibleArchetypes: ReadonlyArray<LayoutArchetype>,
  modelName: string
): GeminiGenerateContentRequest {
  // Send only coarse structural metadata. Names, text, file/article identifiers,
  // image references, and source digests remain local.
  const boundedSummary = {
    deterministicRole: article.editorialType,
    totalWords: article.lossAccounting.totalWordsExtracted,
    segmentCount: article.segments.length,
    tablesCount: article.lossAccounting.tablesDetected,
    footnotesCount: article.lossAccounting.footnotesDetected,
    imagesCount: article.images.length,
    segmentRoles: [...new Set(article.segments.map((s) => s.role))].sort(),
  };

  const archetypeCatalog = eligibleArchetypes.map((a, index) => ({
    // IDs and user-authored labels may identify a publication or contain names.
    // Send stable ordinal choices and safe structural attributes only.
    option: index + 1,
    contentRole: a.contentRole,
    expectedSlots: a.expectedSlots.filter((slot) => STRUCTURAL_SLOT_ALLOWLIST.has(slot)),
  }));

  const isGemini3Or4 = modelName.includes('gemini-3') || modelName.includes('gemini-4');

  return {
    model: modelName,
    contents: `Sen profesyonel bir dergi sanat yönetmeni yardımcısısın. Kaynak metni asla değiştirme.
Verilen makale yapısal özetini incele ve yalnızca mevcut arketip listesinden uygun mizanpaj arketiplerini sırala.
Makale Özeti: ${JSON.stringify(boundedSummary)}
Kayıtlı Arketipler: ${JSON.stringify(archetypeCatalog)}`,
    config: {
      ...(isGemini3Or4 ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM } } : {}),
      responseMimeType: 'application/json',
      responseSchema: GEMINI_RESPONSE_SCHEMA,
    },
  } as GeminiGenerateContentRequest;
}
