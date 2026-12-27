import { randomBytes } from 'node:crypto';

export const AI_CONSENT_TTL_MS = 2 * 60 * 1000;
export const AI_CONSENT_DISCLOSURE_VERSION = 'gemini-minimized-v1';
export const AI_CONSENT_PURPOSE = 'En aza indirilmiş yapısal makale üst verilerinden uygun dergi mizanpaj arketipini önermek.';
export const AI_CONSENT_SCOPE = 'Gemini yalnızca editoryal tür, kelime/blok/tablo/dipnot/görsel sayıları, blok rolleri, arketip içerik rolleri ve FolioWeave izin listesiyle eşleşen yuva (slot) belirteçlerini (headline, subtitle, byline, heroImage, lead, heading, body, pullQuote, table, footnote, caption) alır. İzin listesi dışındaki etiketler çıkarılır; kaynak metin, başlık, yazar adı, dosya adı, kimlik, görsel veya SHA-256 özeti asla gönderilmez.';
export const AI_CONSENT_RETENTION = 'Google Gemini API koşulları faturalandırma durumuna ve bölgeye göre değişir. Ücretsiz hizmet içeriği Google ürünlerini iyileştirmek için kullanılabilir ve insan incelemesine tabi tutulabilir. Ücretli hizmet istemleri ürün iyileştirme için kullanılmaz; ancak Google kötüye kullanım izleme ve yasal yükümlülükler kapsamında sınırlı süreyle saklayabilir. Güncel resmi koşullar: https://ai.google.dev/gemini-api/terms ; https://ai.google.dev/gemini-api/docs/zdr';

const MAX_SCOPE_ID_LENGTH = 256;
const MAX_TOKEN_LENGTH = 256;
const MAX_ACTIVE_GRANTS = 1024;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const CONTROL_OR_WHITESPACE = /[\x00-\x1f\x7f\s]/;

export interface AIConsentOptIn {
  confirmed: boolean;
  disclosureVersion: string;
}

interface Grant {
  projectId: string;
  articleId: string;
  sourceSha256: string;
  expiresAt: number;
}

function isValidScopeId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_SCOPE_ID_LENGTH && !CONTROL_OR_WHITESPACE.test(value);
}

function isValidSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX.test(value);
}

function isValidToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TOKEN_LENGTH && !CONTROL_OR_WHITESPACE.test(value);
}

export function validateAIConsentOptIn(optIn: unknown): optIn is AIConsentOptIn {
  if (!optIn || typeof optIn !== 'object' || Array.isArray(optIn)) return false;
  const candidate = optIn as Record<string, unknown>;
  return candidate.confirmed === true && candidate.disclosureVersion === AI_CONSENT_DISCLOSURE_VERSION;
}

/**
 * Volatile, single-use-only AI consent grant registry.
 * Grants are intentionally process-local, never persisted, and never call external APIs.
 */
export class AIConsentGrants {
  private readonly grants = new Map<string, Grant>();
  constructor(private readonly now: () => number = Date.now) {}

  get activeGrantCount(): number {
    this.sweep();
    return this.grants.size;
  }

  issue(projectId: string, articleId: string, sourceSha256: string, optIn?: AIConsentOptIn): string {
    if (optIn !== undefined && !validateAIConsentOptIn(optIn)) {
      throw new Error('AI_DISCLOSURE_CONFIRMATION_REQUIRED');
    }
    if (!isValidScopeId(projectId) || !isValidScopeId(articleId) || !isValidSha256(sourceSha256)) {
      throw new Error('INVALID_AI_CONSENT_SCOPE');
    }
    const now = this.now();
    this.sweep(now);
    if (this.grants.size >= MAX_ACTIVE_GRANTS) {
      throw new Error('AI_CONSENT_CAPACITY_REACHED');
    }
    const token = randomBytes(32).toString('base64url');
    this.grants.set(token, { projectId, articleId, sourceSha256, expiresAt: now + AI_CONSENT_TTL_MS });
    return token;
  }

  revoke(token: string): boolean {
    this.sweep();
    if (!isValidToken(token)) return false;
    return this.grants.delete(token);
  }

  consume(token: string, projectId: string, articleId: string, sourceSha256: string): boolean {
    const now = this.now();
    if (!isValidToken(token)) {
      this.sweep(now);
      return false;
    }
    const grant = this.grants.get(token);
    this.grants.delete(token);
    this.sweep(now);
    return Boolean(
      grant &&
      grant.expiresAt > now &&
      isValidScopeId(projectId) &&
      isValidScopeId(articleId) &&
      isValidSha256(sourceSha256) &&
      grant.projectId === projectId &&
      grant.articleId === articleId &&
      grant.sourceSha256 === sourceSha256,
    );
  }

  private sweep(now: number = this.now()) {
    for (const [token, grant] of this.grants) {
      if (grant.expiresAt <= now) this.grants.delete(token);
    }
  }
}

export interface MappedAISuggestionErrorResponse {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Maps known AI provider error codes to safe typed HTTP responses without echoing
 * raw upstream exception strings, request payloads, account identifiers, or credentials.
 */
export function mapAISuggestionProviderError(
  error: unknown,
  articleId: string,
): MappedAISuggestionErrorResponse {
  const rawMessage = error instanceof Error ? error.message : '';
  if (rawMessage === 'AI_NO_MATCH' || rawMessage.startsWith('AI_NO_MATCH:')) {
    return {
      status: 200,
      body: {
        outcome: 'no-match',
        code: 'AI_NO_MATCH',
        articleId,
        message: 'Mevcut arketip kataloğunda bu makale için güvenilir bir eşleşme bulunamadı. Otomatik varsayılan arketip seçilmedi; lütfen Sayı Planlayıcıda manuel inceleme yapın.',
        reviewRequired: true,
      },
    };
  }
  if (rawMessage === 'ARKETIP_LISTESI_BOS' || rawMessage.startsWith('ARKETIP_LISTESI_BOS:')) {
    return {
      status: 409,
      body: {
        error: 'AI_ARCHETYPE_CATALOG_EMPTY',
        code: 'ARKETIP_LISTESI_BOS',
        message: 'Öneri üretilebilmesi için projede kayıtlı en az bir mizanpaj arketipi bulunmalıdır. Önce bir IDML dosyası içe aktarın.',
      },
    };
  }
  if (rawMessage === 'YAPAY_ZEKA_ANAHTARI_YOK' || rawMessage.startsWith('YAPAY_ZEKA_ANAHTARI_YOK:')) {
    return {
      status: 409,
      body: {
        error: 'AI_PROVIDER_NOT_CONFIGURED',
        code: 'YAPAY_ZEKA_ANAHTARI_YOK',
        message: 'Sunucu ortamında GEMINI_API_KEY yapılandırılmamış. Deterministik analiz ve manuel arketip seçimi kullanılabilir.',
      },
    };
  }
  if (rawMessage === 'YAPAY_ZEKA_BOS_YANIT' || rawMessage.startsWith('YAPAY_ZEKA_BOS_YANIT:')) {
    return {
      status: 422,
      body: {
        error: 'AI_PROVIDER_EMPTY_RESPONSE',
        code: 'YAPAY_ZEKA_BOS_YANIT',
        message: 'Gemini modeli geçerli bir yapısal öneri yanıtı döndürmedi. Lütfen isteği yineleyin veya manuel inceleme yapın.',
      },
    };
  }
  return {
    status: 502,
    body: { error: 'AI_PROVIDER_REQUEST_FAILED' },
  };
}
