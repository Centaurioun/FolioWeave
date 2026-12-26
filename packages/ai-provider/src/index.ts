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

export const DEFAULT_GEMINI_TIMEOUT_MS = 30_000;
const MAX_GEMINI_TIMEOUT_MS = 120_000;

export class AIProviderTimeoutError extends Error {
  readonly code = 'AI_PROVIDER_TIMEOUT' as const;
  constructor(timeoutMs: number) {
    super(`AI_PROVIDER_TIMEOUT: Gemini isteği ${timeoutMs} ms içinde tamamlanamadı.`);
    this.name = 'AIProviderTimeoutError';
  }
}

export class AIProviderAbortedError extends Error {
  readonly code = 'AI_PROVIDER_ABORTED' as const;
  constructor() {
    super('AI_PROVIDER_ABORTED: Gemini isteği iptal edildi.');
    this.name = 'AIProviderAbortedError';
  }
}

export interface AIProviderStatus {
  available: boolean;
  configuredModel: string;
  mode: 'server-side-opt-in';
  notice: string;
}

export interface SuggestArticleWithGeminiOptions {
  generateContent?: (
    request: Parameters<GoogleGenAI['models']['generateContent']>[0],
    context?: { signal?: AbortSignal },
  ) => Promise<{ text?: string }>;
  signal?: AbortSignal;
  timeoutMs?: number;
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
  const fenced = trimmed.match(/^```(?:json|JSON)?\s*\r?\n?([\s\S]*?)\r?\n?```$/);
  return fenced ? fenced[1].trim() : trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildNoMatchProposal(
  article: StructuredArticle,
  rationale: string,
  unknowns: string[],
  suggestedEditorialType: AIArticleProposal['suggestedEditorialType'] = article.editorialType,
  confidence = 0,
): AIArticleProposal {
  const clampedConfidence = Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0;
  return AIArticleProposalSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    suggestedEditorialType,
    recommendedArchetypeIds: [],
    rationale: rationale.trim() || 'Yapısal özet mevcut onaylı/aday arketiplerle güvenilir biçimde eşleşmedi; tasarımcı incelemesi gerekir.',
    confidence: clampedConfidence,
    unknowns: unknowns.length > 0 ? [...new Set(unknowns)] : ['no-matching-archetype'],
    reviewRequired: true,
    source: 'gemini',
    matchStatus: 'no-match',
  });
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  getAbortError: () => Error,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(getAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(getAbortError());
    };
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(signal.aborted ? getAbortError() : error);
      },
    );
  });
}

export async function suggestArticleArchetypeWithGemini(
  article: StructuredArticle,
  availableArchetypes: ReadonlyArray<LayoutArchetype>,
  options: SuggestArticleWithGeminiOptions = {},
): Promise<AIArticleProposal> {
  const status = getAIProviderStatus();
  if (!status.available) {
    throw new Error(
      'YAPAY_ZEKA_ANAHTARI_YOK: Sunucu ortamında GEMINI_API_KEY yapılandırılmamış. Deterministik analiz kullanılabilir.'
    );
  }

  if (options.signal?.aborted) {
    throw new AIProviderAbortedError();
  }

  const eligibleArchetypes = availableArchetypes.filter((archetype) => archetype.status !== 'rejected');
  const validArchetypeIds = eligibleArchetypes.map((a) => a.archetypeId);
  if (validArchetypeIds.length === 0) {
    return buildNoMatchProposal(
      article,
      'Öneri yapılabilecek uygun (reddedilmemiş) kayıtlı mizanpaj arketipi bulunamadı; tasarımcı incelemesi gerekir.',
      ['no-eligible-archetypes'],
    );
  }

  const requestedTimeout = options.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;
  const effectiveTimeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
    ? Math.min(MAX_GEMINI_TIMEOUT_MS, Math.max(1, Math.floor(requestedTimeout)))
    : DEFAULT_GEMINI_TIMEOUT_MS;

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

  const combinedController = new AbortController();
  let timedOut = false;

  const onCallerAbort = () => {
    combinedController.abort();
  };
  options.signal?.addEventListener('abort', onCallerAbort, { once: true });

  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    combinedController.abort();
  }, effectiveTimeoutMs);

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
      abortSignal: combinedController.signal,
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

  let response: { text?: string };
  try {
    const invoke = options.generateContent
      ? (payload: Parameters<GoogleGenAI['models']['generateContent']>[0]) =>
        options.generateContent!(payload, { signal: combinedController.signal })
      : (payload: Parameters<GoogleGenAI['models']['generateContent']>[0]) => {
        const ai = new GoogleGenAI({
          apiKey: process.env.GEMINI_API_KEY,
          httpOptions: {
            timeout: effectiveTimeoutMs,
            headers: {
              'User-Agent': 'aistudio-build',
            },
          },
        });
        return ai.models.generateContent(payload);
      };

    response = await raceWithAbort(
      invoke(request),
      combinedController.signal,
      () => (timedOut ? new AIProviderTimeoutError(effectiveTimeoutMs) : new AIProviderAbortedError()),
    );
  } finally {
    clearTimeout(timeoutHandle);
    options.signal?.removeEventListener('abort', onCallerAbort);
  }

  const rawText = typeof response?.text === 'string' ? response.text : '';
  const cleanedText = stripMarkdownCodeFences(rawText);
  if (!cleanedText) {
    return buildNoMatchProposal(
      article,
      'Model boş yanıt döndürdü; güvenilir bir arketip eşleşmesi üretilemedi. Tasarımcı incelemesi gerekir.',
      ['empty-model-response'],
    );
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(cleanedText);
  } catch {
    return buildNoMatchProposal(
      article,
      'Model yanıtı geçerli JSON biçiminde ayrıştırılamadı; güvenilir arketip eşleşmesi üretilemedi. Tasarımcı incelemesi gerekir.',
      ['malformed-model-response'],
    );
  }

  if (!isPlainObject(parsedJson)) {
    return buildNoMatchProposal(
      article,
      'Model yanıtı beklenen yapısal nesne biçiminde değil; tasarımcı incelemesi gerekir.',
      ['non-object-model-response'],
    );
  }

  const parsedRole = EditorialContentRoleSchema.safeParse(parsedJson.suggestedEditorialType);
  const suggestedEditorialType = parsedRole.success ? parsedRole.data : article.editorialType;

  // Semantic check: filter recommendedArchetypeIds to known eligible IDs only and deduplicate
  const knownSet = new Set(validArchetypeIds);
  const filteredIds = Array.isArray(parsedJson.recommendedArchetypeIds)
    ? parsedJson.recommendedArchetypeIds
      .map((option: unknown) =>
        Number.isInteger(option) && Number(option) >= 1 && Number(option) <= eligibleArchetypes.length
          ? validArchetypeIds[Number(option) - 1]
          : option,
      )
      .filter((id: unknown): id is string => typeof id === 'string' && knownSet.has(id))
    : [];
  const dedupedIds = [...new Set(filteredIds)];

  const rawConfidence = typeof parsedJson.confidence === 'number' || typeof parsedJson.confidence === 'string'
    ? Number(parsedJson.confidence)
    : Number.NaN;
  const confidence = Number.isFinite(rawConfidence)
    ? Math.max(0, Math.min(1, rawConfidence))
    : dedupedIds.length > 0 ? 0.5 : 0;

  const unknowns = Array.isArray(parsedJson.unknowns)
    ? parsedJson.unknowns.map((u: unknown) => String(u).trim()).filter((u) => u.length > 0)
    : [];
  if (!parsedRole.success) {
    unknowns.push('drifted-editorial-type');
  }

  const rawRationale = typeof parsedJson.rationale === 'string' ? parsedJson.rationale.trim() : '';

  if (dedupedIds.length === 0) {
    return buildNoMatchProposal(
      article,
      rawRationale || 'Yapısal özet mevcut onaylı/aday arketiplerle güvenilir biçimde eşleşmedi; tasarımcı incelemesi gerekir.',
      [...unknowns, 'no-matching-archetype'],
      suggestedEditorialType,
      confidence,
    );
  }

  const rationale = rawRationale || 'Yapısal özet üzerinden aday arketipler sıralandı; tasarımcı doğrulaması gerekir.';

  const proposal: AIArticleProposal = {
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    suggestedEditorialType,
    recommendedArchetypeIds: dedupedIds,
    rationale,
    confidence,
    unknowns: [...new Set(unknowns)],
    reviewRequired: true,
    source: 'gemini',
    matchStatus: 'matched',
  };

  return AIArticleProposalSchema.parse(proposal);
}
