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

  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_AI_REQUEST_TIMEOUT_MS;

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

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => {
    controller.abort(options.signal?.reason ?? new Error('AI_REQUEST_ABORTED'));
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onExternalAbort();
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const request = {
    model: modelName,
    contents: `Sen profesyonel bir dergi sanat yönetmeni yardımcısısın. Kaynak metni asla değiştirme.
Verilen makale yapısal özetini incele ve yalnızca mevcut arketip listesinden uygun mizanpaj arketiplerini sırala.
Makale Özeti: ${JSON.stringify(boundedSummary)}
Kayıtlı Arketipler: ${JSON.stringify(archetypeCatalog)}`,
    config: {
      abortSignal: controller.signal,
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

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let response: { text?: string };
  try {
    const abortPromise = new Promise<never>((_resolve, reject) => {
      const rejectWithAbort = () => {
        if (timedOut) {
          reject(new Error('AI_REQUEST_TIMEOUT'));
          return;
        }
        const reason = controller.signal.reason;
        reject(reason instanceof Error ? reason : new Error('AI_REQUEST_ABORTED'));
      };
      if (controller.signal.aborted) {
        rejectWithAbort();
        return;
      }
      controller.signal.addEventListener('abort', rejectWithAbort, { once: true });
    });

    timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('AI_REQUEST_TIMEOUT'));
    }, timeoutMs);

    const invoke = options.generateContent ?? ((payload) => ai.models.generateContent(payload));
    const providerPromise = Promise.resolve().then(() => invoke(request));
    // Prevent unhandled rejection if abort wins the race before providerPromise settles.
    providerPromise.catch(() => undefined);

    response = await Promise.race([providerPromise, abortPromise]);
  } catch (err) {
    if (timedOut) {
      throw new Error('AI_REQUEST_TIMEOUT');
    }
    throw err;
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
    options.signal?.removeEventListener('abort', onExternalAbort);
  }

  const rawText = response.text;
  if (!rawText) {
    throw new Error('YAPAY_ZEKA_BOS_YANIT: Model geçerli bir JSON yanıtı döndürmedi.');
  }

  const sanitizedJsonText = stripMarkdownCodeFences(rawText);
  const parsedJson: unknown = JSON.parse(sanitizedJsonText);
  if (typeof parsedJson !== 'object' || parsedJson === null || Array.isArray(parsedJson)) {
    throw new Error('YAPAY_ZEKA_GECERSIZ_JSON: Model yanıtı düz bir JSON nesnesi olmalıdır.');
  }
  const record = parsedJson as Record<string, unknown>;

  // Semantic check: map ordinal options to known non-rejected IDs and deduplicate while preserving order
  const knownSet = new Set(validArchetypeIds);
  const seenIds = new Set<string>();
  const filteredIds: string[] = [];
  if (Array.isArray(record.recommendedArchetypeIds)) {
    for (const option of record.recommendedArchetypeIds) {
      const mapped =
        typeof option === 'number' && Number.isInteger(option) && option >= 1 && option <= eligibleArchetypes.length
          ? validArchetypeIds[option - 1]
          : option;
      if (typeof mapped === 'string' && knownSet.has(mapped) && !seenIds.has(mapped)) {
        seenIds.add(mapped);
        filteredIds.push(mapped);
      }
    }
  }

  const parsedRole = EditorialContentRoleSchema.safeParse(record.suggestedEditorialType);
  const suggestedEditorialType = parsedRole.success ? parsedRole.data : article.editorialType;
  const rawRationale = typeof record.rationale === 'string' ? record.rationale.trim() : '';
  const unknowns = Array.isArray(record.unknowns)
    ? record.unknowns.map((u: unknown) => String(u)).filter((u) => u.trim().length > 0)
    : [];

  const isNoMatch = filteredIds.length === 0;
  const proposal: AIArticleProposal = {
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    matchStatus: isNoMatch ? 'no-match' : 'matched',
    suggestedEditorialType,
    recommendedArchetypeIds: filteredIds,
    rationale: rawRationale || (isNoMatch ? DEFAULT_NO_MATCH_RATIONALE : DEFAULT_MATCHED_RATIONALE),
    confidence: normalizeConfidence(record.confidence, isNoMatch ? 0 : 0.5),
    unknowns,
    reviewRequired: true,
  };

  return AIArticleProposalSchema.parse(proposal);
}
