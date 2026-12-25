import { randomBytes, randomUUID } from 'node:crypto';

export const AI_CONSENT_TTL_MS = 2 * 60 * 1000;
export const AI_CONSENT_DISCLOSURE_VERSION = 'gemini-minimized-v1';
export const AI_CONSENT_PURPOSE = 'Minimize edilmiş yapısal makale üstverisinden uygun mizanpaj arketipi adaylarını önermek.';
export const AI_CONSENT_SCOPE = 'Gemini yalnızca editoryal rol, kelime/bölüm/tablo/dipnot/görsel sayıları, bölüm rolleri, arketip içerik rolleri ve sabit FolioWeave izin listesiyle eşleşen mizanpaj yuva belirteçlerini (headline, subtitle, byline, heroImage, lead, heading, body, pullQuote, table, footnote, caption) alır. Bilinmeyen yuva etiketleri çıkarılır. Kaynak metin, yazar/kişi adları, dosya adları, kimlikler, medya veya kaynak özetleri (SHA-256) gönderilmez.';
export const AI_CONSENT_RETENTION = 'Google Gemini API koşulları faturalandırma durumuna ve bölgeye göre değişir. Ücretsiz hizmet içeriği Google ürünlerini geliştirmek için kullanılabilir ve insan incelemesine tabi tutulabilir. Ücretli hizmet istemleri ürün geliştirme için kullanılmaz; ancak Google kötüye kullanım izleme ve yasal yükümlülükler kapsamında istem ve yanıtları sınırlı süre saklayabilir. Güncel resmi koşullar: https://ai.google.dev/gemini-api/terms ; https://ai.google.dev/gemini-api/docs/zdr';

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
  grantId: string;
  projectId: string;
  articleId: string;
  sourceSha256: string;
  expiresAt: number;
}

export type AIConsentConsumeResult =
  | { consumed: true; consentGrantId: string }
  | { consumed: false };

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
    const grantId = `grant-${randomUUID()}`;
    this.grants.set(token, { grantId, projectId, articleId, sourceSha256, expiresAt: now + AI_CONSENT_TTL_MS });
    return token;
  }

  revoke(token: string): boolean {
    this.sweep();
    if (!isValidToken(token)) return false;
    return this.grants.delete(token);
  }

  consumeWithReference(token: string, projectId: string, articleId: string, sourceSha256: string): AIConsentConsumeResult {
    const now = this.now();
    if (!isValidToken(token)) {
      this.sweep(now);
      return { consumed: false };
    }
    const grant = this.grants.get(token);
    this.grants.delete(token);
    this.sweep(now);
    const matched = Boolean(
      grant &&
      grant.expiresAt > now &&
      isValidScopeId(projectId) &&
      isValidScopeId(articleId) &&
      isValidSha256(sourceSha256) &&
      grant.projectId === projectId &&
      grant.articleId === articleId &&
      grant.sourceSha256 === sourceSha256,
    );
    return matched && grant ? { consumed: true, consentGrantId: grant.grantId } : { consumed: false };
  }

  consume(token: string, projectId: string, articleId: string, sourceSha256: string): boolean {
    return this.consumeWithReference(token, projectId, articleId, sourceSha256).consumed;
  }

  private sweep(now: number = this.now()) {
    for (const [token, grant] of this.grants) {
      if (grant.expiresAt <= now) this.grants.delete(token);
    }
  }
}
