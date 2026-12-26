import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  AIArticleProposal,
  AIArticleProposalSchema,
  EditorialContentRoleSchema,
  LayoutArchetype,
  SCHEMA_VERSION,
  StructuredArticle,
} from '../../contracts/src/index.ts';

const STRUCTURAL_SLOT_ALLOWLIST = new Set([
  'headline', 'subtitle', 'byline', 'heroImage', 'lead', 'heading', 'body',
  'pullQuote', 'table', 'footnote', 'caption',
]);

export const DEFAULT_GEMINI_TIMEOUT_MS = 15_000;
const DEFAULT_GEMINI_MAX_RETRIES = 1;

const NO_MATCH_RATIONALE_TR =
  'Mevcut reddedilmemiş mizanpaj arketipleri arasında güvenilir bir yapısal eşleşme bulunamadı. Tasarımcı incelemesi gerekir.';
const EMPTY_RATIONALE_FALLBACK_TR =
  'Model gerekçe metni döndürmedi; önerilen arketip adayları tasarımcı incelemesi gerektirir.';
const MALFORMED_RESPONSE_RATIONALE_TR =
  'Model yapısal arketip önerisi için geçerli bir JSON yanıtı döndürmedi. Tasarımcı incelemesi gerekir.';
const NO_ELIGIBLE_ARCHETYPES_RATIONALE_TR =
  'Projede reddedilmemiş uygun mizanpaj arketipi bulunmadığı için yapısal eşleşme yapılamadı. Tasarımcı incelemesi gerekir.';

export interface AIProviderStatus {
  available: boolean;
  configuredModel: string;
  mode: 'server-side-opt-in';
  notice: string;
}

export interface SuggestArticleGeminiOptions {
  generateContent?: (
    request: Parameters<GoogleGenAI['models']['generateContent']>[0]
  ) => Promise<{ text?: string }>;
  timeoutMs?: number;
  maxRetries?: number;
  signal?: AbortSignal;
}

export function getAIProviderStatus(): AIProviderStatus {
  const hasKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim() !== '' && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY');
  const configuredModel = process.env.GEMINI_MODEL || 'gemini-4-argon';
  return {
    available: hasKey,
    configuredModel,
    mode: 'server-side-opt-in',
    notice: hasKey
      ? `Sunucu taraflı Gemini sağlayıcısı hazır (${configuredModel}). Yalnızca kullanıcı isteğiyle (opt-in) çalışır.`
      : 'Sunucu ortamında GEMINI_API_KEY tanımlı değil. Deterministik IDML ve DOCX inceleme iş akışları anahtarsız tam kapasite çalışır; yapay zekâ mizanpaj önerisi için AI Studio Secrets panelinden anahtar yapılandırılmalıdır.',
  };
}

function stripMarkdownCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:[a-zA-Z0-9_-]+)?\s*\r?\n?([\s\S]*?)\r?\n?```$/u.exec(trimmed);
  return fenced ? fenced[1].trim() : trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTransientProviderError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.message === 'AI_PROVIDER_TIMEOUT') return true;
  const status = (error as { status?: unknown; statusCode?: unknown }).status ??
    (error as { status?: unknown; statusCode?: unknown }).statusCode;
  if (typeof status === 'number' && status >= 500 && status < 600) return true;
  return /\b5\d\d\b|timeout|timed out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|UNAVAILABLE|Service Unavailable/i.test(
    error.message
  );
}

function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function buildNoMatchProposal(
  article: StructuredArticle,
  rationale: string,
  unknowns: string[],
  suggestedEditorialType: StructuredArticle['editorialType'] = article.editorialType
): AIArticleProposal {
  return AIArticleProposalSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    suggestedEditorialType,
    recommendedArchetypeIds: [],
    rationale: rationale.trim() || NO_MATCH_RATIONALE_TR,
    confidence: 0,
    unknowns: unknowns.length > 0 ? unknowns : ['Uygun arketip eşleşmesi bulunamadı; tasarımcı incelemesi gerekir.'],
    reviewRequired: true,
    source: 'gemini',
    matchStatus: 'no-match',
  });
}

async function callGenerateContentWithTimeout(
  invoke: (request: Parameters<GoogleGenAI['models']['generateContent']>[0]) => Promise<{ text?: string }>,
  baseRequest: Parameters<GoogleGenAI['models']['generateContent']>[0],
  timeoutMs: number,
  callerSignal?: AbortSignal
): Promise<{ text?: string }> {
  if (callerSignal?.aborted) {
    throw createAbortError('AI_PROVIDER_ABORTED');
  }

  const attemptController = new AbortController();
  let timedOut = false;

  const onCallerAbort = () => {
    attemptController.abort(createAbortError('AI_PROVIDER_ABORTED'));
  };

  if (callerSignal) {
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;

  const abortPromise = new Promise<never>((_, reject) => {
    const rejectFromAbort = () => {
      reject(timedOut ? createAbortError('AI_PROVIDER_TIMEOUT') : createAbortError('AI_PROVIDER_ABORTED'));
    };

    if (attemptController.signal.aborted) {
      rejectFromAbort();
      return;
    }

    attemptController.signal.addEventListener('abort', rejectFromAbort, { once: true });

    timer = setTimeout(() => {
      timedOut = true;
      attemptController.abort(createAbortError('AI_PROVIDER_TIMEOUT'));
    }, timeoutMs);
  });

  const requestWithSignal = {
    ...baseRequest,
    config: {
      ...baseRequest.config,
      abortSignal: attemptController.signal,
    },
  } as Parameters<GoogleGenAI['models']['generateContent']>[0];

  try {
    return await Promise.race([invoke(requestWithSignal), abortPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
  }
}

export async function suggestArticleArchetypeWithGemini(
  article: StructuredArticle,
  availableArchetypes: ReadonlyArray<LayoutArchetype>,
  options: SuggestArticleGeminiOptions = {},
): Promise<AIArticleProposal> {
  const status = getAIProviderStatus();
  if (!status.available) {
    throw new Error(
      'YAPAY_ZEKA_ANAHTARI_YOK: Sunucu ortamında GEMINI_API_KEY yapılandırılmamış. Deterministik analiz kullanılabilir.'
    );
  }

  const eligibleArchetypes = availableArchetypes.filter((a) => a.status !== 'rejected');
  const validArchetypeIds = eligibleArchetypes.map((a) => a.archetypeId);
  if (validArchetypeIds.length === 0) {
    return buildNoMatchProposal(
      article,
      NO_ELIGIBLE_ARCHETYPES_RATIONALE_TR,
      ['Reddedilmemiş arketip adayı bulunamadı.'],
    );
  }

  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_GEMINI_TIMEOUT_MS;
  const maxRetries =
    typeof options.maxRetries === 'number' && Number.isInteger(options.maxRetries) && options.maxRetries >= 0
      ? Math.min(options.maxRetries, 1)
      : DEFAULT_GEMINI_MAX_RETRIES;

  const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: {
      timeout: timeoutMs,
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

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

  const modelName = status.configuredModel;
  const isGemini3Or4 = modelName.includes('gemini-3') || modelName.includes('gemini-4');

  const request = {
    model: modelName,
    contents: `Sen profesyonel bir dergi sanat yönetmeni yardımcısısın. Kaynak metni asla değiştirme.
Verilen makale yapısal özetini incele ve yalnızca mevcut arketip listesinden uygun mizanpaj arketiplerini sırala.
Makale Özeti: ${JSON.stringify(boundedSummary)}
Kayıtlı Arketipler: ${JSON.stringify(archetypeCatalog)}`,
    config: {
      ...(isGemini3Or4 ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM } } : {}),
      responseMimeType: 'application/json',
      responseSchema: {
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
      },
    },
  } as Parameters<GoogleGenAI['models']['generateContent']>[0];

  const invoke = options.generateContent ?? ((payload) => ai.models.generateContent(payload));
  let response: { text?: string } | undefined;
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      response = await callGenerateContentWithTimeout(invoke, request, timeoutMs, options.signal);
      lastError = undefined;
      break;
    } catch (error) {
      lastError = error;
      if (options.signal?.aborted || attempt >= maxRetries || !isTransientProviderError(error)) {
        throw error;
      }
    }
  }

  if (lastError !== undefined) {
    throw lastError;
  }

  const rawText = typeof response?.text === 'string' ? stripMarkdownCodeFences(response.text) : '';
  if (!rawText) {
    return buildNoMatchProposal(article, MALFORMED_RESPONSE_RATIONALE_TR, ['Model boş yanıt döndürdü.']);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return buildNoMatchProposal(article, MALFORMED_RESPONSE_RATIONALE_TR, ['Model yanıtı geçerli JSON olarak ayrıştırılamadı.']);
  }

  if (!isPlainObject(parsedJson)) {
    return buildNoMatchProposal(article, MALFORMED_RESPONSE_RATIONALE_TR, ['Model yanıtının kök değeri geçerli bir JSON nesnesi değil.']);
  }

  const parsedRole = EditorialContentRoleSchema.safeParse(parsedJson.suggestedEditorialType);
  const suggestedEditorialType = parsedRole.success ? parsedRole.data : article.editorialType;

  // Semantic check: map 1-based ordinals to known non-rejected IDs and deduplicate in rank order
  const knownSet = new Set(validArchetypeIds);
  const dedupedIds: string[] = [];
  const seenIds = new Set<string>();
  if (Array.isArray(parsedJson.recommendedArchetypeIds)) {
    for (const option of parsedJson.recommendedArchetypeIds) {
      const resolvedId =
        typeof option === 'number' &&
        Number.isInteger(option) &&
        option >= 1 &&
        option <= validArchetypeIds.length
          ? validArchetypeIds[option - 1]
          : typeof option === 'string'
            ? option
            : undefined;
      if (resolvedId && knownSet.has(resolvedId) && !seenIds.has(resolvedId)) {
        seenIds.add(resolvedId);
        dedupedIds.push(resolvedId);
      }
    }
  }

  const unknowns = Array.isArray(parsedJson.unknowns)
    ? parsedJson.unknowns
        .map((u: unknown) => String(u ?? '').trim())
        .filter((u: string) => u.length > 0)
    : [];

  const rawRationale = typeof parsedJson.rationale === 'string' ? parsedJson.rationale.trim() : '';

  if (dedupedIds.length === 0) {
    return buildNoMatchProposal(
      article,
      rawRationale || NO_MATCH_RATIONALE_TR,
      unknowns,
      suggestedEditorialType,
    );
  }

  const hasNumericConfidence =
    typeof parsedJson.confidence === 'number' ||
    (typeof parsedJson.confidence === 'string' && parsedJson.confidence.trim() !== '');
  const numericConfidence = hasNumericConfidence ? Number(parsedJson.confidence) : Number.NaN;
  const confidence = Number.isFinite(numericConfidence)
    ? Math.max(0, Math.min(1, numericConfidence))
    : 0.5;

  const proposal: AIArticleProposal = {
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    suggestedEditorialType,
    recommendedArchetypeIds: dedupedIds,
    rationale: rawRationale || EMPTY_RATIONALE_FALLBACK_TR,
    confidence,
    unknowns,
    reviewRequired: true,
    source: 'gemini',
    matchStatus: 'matched',
  };

  return AIArticleProposalSchema.parse(proposal);
}
