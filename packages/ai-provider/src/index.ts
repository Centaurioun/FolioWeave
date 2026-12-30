import { GoogleGenAI } from '@google/genai';
import {
  AIArticleProposal,
  LayoutArchetype,
  StructuredArticle,
} from '../../contracts/src/index.ts';
import {
  buildGeminiSuggestionRequest,
  DEFAULT_GEMINI_TIMEOUT_MS,
  executeGeminiWithRetry,
  resolveGeminiMaxRetries,
  resolveGeminiTimeoutMs,
  type SuggestArticleGeminiOptions,
} from './gemini-request.ts';
import {
  buildNoMatchProposal,
  NO_ELIGIBLE_ARCHETYPES_RATIONALE_TR,
  parseGeminiProposalResponse,
} from './proposal-parser.ts';

export { DEFAULT_GEMINI_TIMEOUT_MS, type SuggestArticleGeminiOptions };

export interface AIProviderStatus {
  available: boolean;
  configuredModel: string;
  mode: 'server-side-opt-in';
  notice: string;
}

export function getAIProviderStatus(): AIProviderStatus {
  const apiKey = process.env.GEMINI_API_KEY?.trim() ?? '';
  const hasKey = apiKey !== '' && apiKey !== 'MY_GEMINI_API_KEY';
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

  const timeoutMs = resolveGeminiTimeoutMs(options.timeoutMs);
  const maxRetries = resolveGeminiMaxRetries(options.maxRetries);
  const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: {
      timeout: timeoutMs,
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const request = buildGeminiSuggestionRequest(article, eligibleArchetypes, status.configuredModel);
  const invoke = options.generateContent ?? ((payload) => ai.models.generateContent(payload));
  const response = await executeGeminiWithRetry(invoke, request, timeoutMs, maxRetries, options.signal);

  return parseGeminiProposalResponse(article, validArchetypeIds, response?.text);
}
