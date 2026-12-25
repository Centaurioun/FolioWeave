import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  AIArticleProposalSchema,
  SCHEMA_VERSION,
  type AIArticleProposal,
  type LayoutArchetype,
} from '../../contracts/src/common.ts';
import type { StructuredArticle } from '../../contracts/src/docx.ts';

const STRUCTURAL_SLOT_ALLOWLIST = new Set([
  'headline', 'subtitle', 'byline', 'heroImage', 'lead', 'heading', 'body',
  'pullQuote', 'table', 'footnote', 'caption',
]);

export interface AIProviderStatus {
  available: boolean;
  configuredModel: string;
  mode: 'server-side-opt-in';
  notice: string;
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
  options: { generateContent?: (request: Parameters<GoogleGenAI['models']['generateContent']>[0]) => Promise<{ text?: string }> } = {},
): Promise<AIArticleProposal> {
  const status = getAIProviderStatus();
  if (!status.available) {
    throw new Error(
      'YAPAY_ZEKA_ANAHTARI_YOK: Sunucu ortamında GEMINI_API_KEY yapılandırılmamış. Deterministik analiz kullanılabilir.'
    );
  }

  const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const validArchetypeIds = availableArchetypes.map((a) => a.archetypeId);
  if (validArchetypeIds.length === 0) {
    throw new Error('ARKETIP_LISTESI_BOS: Öneri yapılacak kayıtlı mizanpaj arketipi bulunamadı.');
  }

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

  const archetypeCatalog = availableArchetypes.map((a) => ({
    // IDs and user-authored labels may identify a publication or contain names.
    // Send stable ordinal choices and safe structural attributes only.
    option: availableArchetypes.indexOf(a) + 1,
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
  const response = await (options.generateContent ?? ((payload) => ai.models.generateContent(payload)))(request);

  const rawText = response.text;
  if (!rawText) {
    throw new Error('YAPAY_ZEKA_BOS_YANIT: Model geçerli bir JSON yanıtı döndürmedi.');
  }

  const parsedJson = JSON.parse(rawText.trim());

  // Semantic check: filter recommendedArchetypeIds to known IDs only
  const knownSet = new Set(validArchetypeIds);
  const filteredIds = Array.isArray(parsedJson.recommendedArchetypeIds)
    ? parsedJson.recommendedArchetypeIds.map((option: unknown) => Number.isInteger(option) && Number(option) >= 1 && Number(option) <= availableArchetypes.length ? validArchetypeIds[Number(option) - 1] : option)
      .filter((id: unknown) => typeof id === 'string' && knownSet.has(id))
    : [];

  if (filteredIds.length === 0) {
    throw new Error('AI_NO_MATCH');
  }

  const proposal: AIArticleProposal = {
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    suggestedEditorialType: parsedJson.suggestedEditorialType,
    recommendedArchetypeIds: filteredIds,
    rationale: String(parsedJson.rationale || ''),
    confidence: Math.max(0, Math.min(1, Number(parsedJson.confidence ?? 0.5))),
    unknowns: Array.isArray(parsedJson.unknowns)
      ? parsedJson.unknowns.map((u: unknown) => String(u))
      : [],
    reviewRequired: true,
  };

  return AIArticleProposalSchema.parse(proposal);
}
