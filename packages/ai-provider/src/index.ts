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

export const DEFAULT_AI_REQUEST_TIMEOUT_MS = 15_000;

const DEFAULT_MATCHED_RATIONALE =
  'Gemini yapısal özet üzerinden aday arketipleri sıraladı; nihai seçim editör incelemesi gerektirir.';
const DEFAULT_NO_MATCH_RATIONALE =
  'Gemini mevcut kayıtlı arketipler arasında uygun bir eşleşme bulamadı. Tasarım DNA’sı ve Sayı Planlayıcı üzerinden manuel inceleme önerilir.';

export interface AIProviderStatus {
  available: boolean;
  configuredModel: string;
  mode: 'server-side-opt-in';
  notice: string;
}

export interface SuggestArticleWithGeminiOptions {
  generateContent?: (request: Parameters<GoogleGenAI['models']['generateContent']>[0]) => Promise<{ text?: string }>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function stripMarkdownCodeFences(rawText: string): string {
  const trimmed = rawText.trim();
  const fenced = /^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i.exec(trimmed);
  return fenced ? fenced[1].trim() : trimmed;
}

function normalizeConfidence(value: unknown, fallback: number): number {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return fallback;
  }
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  return Math.max(0, Math.min(1, numeric));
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

const GEMINI_PROPOSAL_RESPONSE_SCHEMA = {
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

function resolveRequestTimeoutMs(timeoutMs?: number): number {
  const isValid = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0;
  return isValid ? Math.floor(timeoutMs) : DEFAULT_AI_REQUEST_TIMEOUT_MS;
}

function linkExternalAbortSignal(controller: AbortController, signal?: AbortSignal): () => void {
  if (!signal) {
    return () => undefined;
  }
  const onExternalAbort = () => {
    controller.abort(signal.reason ?? new Error('AI_REQUEST_ABORTED'));
  };
  if (signal.aborted) {
    onExternalAbort();
    return () => undefined;
  }
  signal.addEventListener('abort', onExternalAbort, { once: true });
  return () => signal.removeEventListener('abort', onExternalAbort);
}

function resolveAbortError(signal: AbortSignal, timedOut: boolean): Error {
  if (timedOut) {
    return new Error('AI_REQUEST_TIMEOUT');
  }
  return signal.reason instanceof Error ? signal.reason : new Error('AI_REQUEST_ABORTED');
}

function createAbortRacePromise(signal: AbortSignal, isTimedOut: () => boolean): Promise<never> {
  if (signal.aborted) {
    return Promise.reject(resolveAbortError(signal, isTimedOut()));
  }
  return new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(resolveAbortError(signal, isTimedOut())), { once: true });
  });
}

function buildGeminiRequest(
  article: StructuredArticle,
  eligibleArchetypes: ReadonlyArray<LayoutArchetype>,
  modelName: string,
  abortSignal: AbortSignal,
): Parameters<GoogleGenAI['models']['generateContent']>[0] {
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
      abortSignal,
      ...(isGemini3Or4 ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM } } : {}),
      responseMimeType: 'application/json',
      responseSchema: GEMINI_PROPOSAL_RESPONSE_SCHEMA,
    },
  } as Parameters<GoogleGenAI['models']['generateContent']>[0];
}

async function executeGeminiRequest(
  invoke: (request: Parameters<GoogleGenAI['models']['generateContent']>[0]) => Promise<{ text?: string }>,
  request: Parameters<GoogleGenAI['models']['generateContent']>[0],
  controller: AbortController,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<{ text?: string }> {
  let timedOut = false;
  const unlinkExternal = linkExternalAbortSignal(controller, externalSignal);
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('AI_REQUEST_TIMEOUT'));
  }, timeoutMs);
  try {
    const abortPromise = createAbortRacePromise(controller.signal, () => timedOut);
    const providerPromise = Promise.resolve().then(() => invoke(request));
    // Prevent unhandled rejection if abort wins the race before providerPromise settles.
    providerPromise.catch(() => undefined);
    return await Promise.race([providerPromise, abortPromise]);
  } catch (err) {
    throw timedOut ? new Error('AI_REQUEST_TIMEOUT') : err;
  } finally {
    clearTimeout(timeoutId);
    unlinkExternal();
  }
}

function parseGeminiProposalRecord(rawText: string | undefined): Record<string, unknown> {
  if (!rawText) {
    throw new Error('YAPAY_ZEKA_BOS_YANIT: Model geçerli bir JSON yanıtı döndürmedi.');
  }
  const sanitizedJsonText = stripMarkdownCodeFences(rawText);
  const parsedJson: unknown = JSON.parse(sanitizedJsonText);
  if (typeof parsedJson !== 'object' || parsedJson === null || Array.isArray(parsedJson)) {
    throw new Error('YAPAY_ZEKA_GECERSIZ_JSON: Model yanıtı düz bir JSON nesnesi olmalıdır.');
  }
  return parsedJson as Record<string, unknown>;
}

function mapArchetypeOption(option: unknown, validArchetypeIds: readonly string[]): string | null {
  const isValidOrdinal =
    typeof option === 'number' && Number.isInteger(option) && option >= 1 && option <= validArchetypeIds.length;
  if (isValidOrdinal) {
    return validArchetypeIds[option - 1];
  }
  return typeof option === 'string' ? option : null;
}

function extractValidArchetypeIds(rawIds: unknown, validArchetypeIds: readonly string[]): string[] {
  if (!Array.isArray(rawIds)) {
    return [];
  }
  const knownSet = new Set(validArchetypeIds);
  const mappedIds = rawIds
    .map((option) => mapArchetypeOption(option, validArchetypeIds))
    .filter((id): id is string => id !== null && knownSet.has(id));
  return [...new Set(mappedIds)];
}

function extractUnknowns(rawUnknowns: unknown): string[] {
  if (!Array.isArray(rawUnknowns)) {
    return [];
  }
  return rawUnknowns.map((u: unknown) => String(u)).filter((u) => u.trim().length > 0);
}

function buildValidatedProposal(
  article: StructuredArticle,
  record: Record<string, unknown>,
  filteredIds: string[],
): AIArticleProposal {
  const parsedRole = EditorialContentRoleSchema.safeParse(record.suggestedEditorialType);
  const suggestedEditorialType = parsedRole.success ? parsedRole.data : article.editorialType;
  const rawRationale = typeof record.rationale === 'string' ? record.rationale.trim() : '';
  const isNoMatch = filteredIds.length === 0;
  const fallbackRationale = isNoMatch ? DEFAULT_NO_MATCH_RATIONALE : DEFAULT_MATCHED_RATIONALE;
  const proposal: AIArticleProposal = {
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    matchStatus: isNoMatch ? 'no-match' : 'matched',
    suggestedEditorialType,
    recommendedArchetypeIds: filteredIds,
    rationale: rawRationale || fallbackRationale,
    confidence: normalizeConfidence(record.confidence, isNoMatch ? 0 : 0.5),
    unknowns: extractUnknowns(record.unknowns),
    reviewRequired: true,
  };
  return AIArticleProposalSchema.parse(proposal);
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

  const eligibleArchetypes = availableArchetypes.filter((a) => a.status !== 'rejected');
  const validArchetypeIds = eligibleArchetypes.map((a) => a.archetypeId);
  if (validArchetypeIds.length === 0) {
    throw new Error('ARKETIP_LISTESI_BOS: Öneri yapılacak kayıtlı mizanpaj arketipi bulunamadı.');
  }

  const timeoutMs = resolveRequestTimeoutMs(options.timeoutMs);
  const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: {
      timeout: timeoutMs,
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const controller = new AbortController();
  const request = buildGeminiRequest(article, eligibleArchetypes, status.configuredModel, controller.signal);
  const invoke = options.generateContent ?? ((payload) => ai.models.generateContent(payload));
  const response = await executeGeminiRequest(invoke, request, controller, timeoutMs, options.signal);

  const record = parseGeminiProposalRecord(response.text);
  const filteredIds = extractValidArchetypeIds(record.recommendedArchetypeIds, validArchetypeIds);
  return buildValidatedProposal(article, record, filteredIds);
}
