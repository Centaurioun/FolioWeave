import type { AIArticleProposal } from '../../packages/contracts/src/index.ts';

export interface AISuggestionStatusBanner {
  type: 'info' | 'success' | 'error';
  text: string;
}

export function buildAISuggestionSuccessBanner(
  proposal: AIArticleProposal,
  configuredModel: string | undefined,
): AISuggestionStatusBanner {
  const isNoMatch =
    proposal.matchStatus === 'no-match' || proposal.recommendedArchetypeIds.length === 0;
  if (isNoMatch) {
    return {
      type: 'info',
      text: 'Gemini bu makale için uygun kayıtlı arketip eşleşmesi bulamadı. Hiçbir şablon otomatik seçilmedi; Tasarım DNA’sı ve Sayı Planlayıcı üzerinden manuel inceleme yapın.',
    };
  }
  return {
    type: 'success',
    text: `Gemini (${configuredModel}) makale için mizanpaj arketipi önerisini üretti.`,
  };
}

export function buildAISuggestionErrorBanner(err: unknown): AISuggestionStatusBanner {
  const message = (err as Error).message;
  if (message === 'AI_CONSENT_CANCELLED') {
    return {
      type: 'info',
      text: 'Gemini isteği iptal edildi; hiçbir makale verisi gönderilmedi.',
    };
  }
  if (message === 'AI_REQUEST_TIMEOUT' || message === 'AI_PROVIDER_TIMEOUT') {
    return {
      type: 'error',
      text: 'Gemini öneri isteği zaman aşımına uğradı ve iptal edildi. Çalışma alanı kilidi serbest bırakıldı; dilerseniz yeniden deneyebilirsiniz.',
    };
  }
  if (message === 'AI_PROVIDER_UNAVAILABLE') {
    return {
      type: 'info',
      text: 'Gemini sağlayıcısı yapılandırılmadığı için deterministik mod aktif (GEMINI_API_KEY yok). Yerel arketip sıralamaları için Tasarım DNA’sı ve Sayı Planlayıcı bölümlerini kullanın.',
    };
  }
  return {
    type: 'info',
    text: message,
  };
}
