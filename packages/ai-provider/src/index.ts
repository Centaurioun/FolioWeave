import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  AIArticleProposal,
  AIArticleProposalSchema,
  LayoutArchetype,
  SCHEMA_VERSION,
  StructuredArticle,
} from '../../contracts/src/index.ts';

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
  availableArchetypes: ReadonlyArray<LayoutArchetype>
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

  // Send only bounded structural metadata and short excerpts — never rewrite manuscript text
  const boundedSummary = {
    articleId: article.articleId,
    title: article.title,
    bylineCandidate: article.bylineCandidate,
    subtitleCandidate: article.subtitleCandidate,
    deterministicRole: article.editorialType,
    totalWords: article.lossAccounting.totalWordsExtracted,
    segmentCount: article.segments.length,
    tablesCount: article.lossAccounting.tablesDetected,
    footnotesCount: article.lossAccounting.footnotesDetected,
    imagesCount: article.images.length,
    sampleHeadings: article.segments
      .filter((s) => s.role === 'headline' || s.role === 'heading' || s.role === 'pullQuote')
      .slice(0, 6)
      .map((s) => ({ id: s.sourceBlockId, role: s.role, text: s.text.slice(0, 140) })),
  };

  const archetypeCatalog = availableArchetypes.map((a) => ({
    archetypeId: a.archetypeId,
    label: a.label,
    contentRole: a.contentRole,
    expectedSlots: a.expectedSlots,
  }));

  const modelName = status.configuredModel;
  const isGemini3Or4 = modelName.includes('gemini-3') || modelName.includes('gemini-4');

  const response = await ai.models.generateContent({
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
            items: { type: Type.STRING },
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
  });

  const rawText = response.text;
  if (!rawText) {
    throw new Error('YAPAY_ZEKA_BOS_YANIT: Model geçerli bir JSON yanıtı döndürmedi.');
  }

  const parsedJson = JSON.parse(rawText.trim());

  // Semantic check: filter recommendedArchetypeIds to known IDs only
  const knownSet = new Set(validArchetypeIds);
  const filteredIds = Array.isArray(parsedJson.recommendedArchetypeIds)
    ? parsedJson.recommendedArchetypeIds.filter((id: unknown) => typeof id === 'string' && knownSet.has(id))
    : [];

  if (filteredIds.length === 0) {
    filteredIds.push(validArchetypeIds[0]);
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
