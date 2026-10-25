import { randomBytes } from 'node:crypto';

export const AI_CONSENT_TTL_MS = 2 * 60 * 1000;
export const AI_CONSENT_PURPOSE = 'Suggest a layout archetype from minimized structural article metadata.';
export const AI_CONSENT_SCOPE = 'Gemini receives editorial role, word/segment/table/footnote/image counts, segment roles, archetype content roles, and expected layout slot tokens only when they match a fixed FolioWeave allowlist (headline, subtitle, byline, heroImage, lead, heading, body, pullQuote, table, footnote, caption). Unknown slot labels are omitted. It does not receive source text, names, filenames, IDs, media, or source hashes.';
export const AI_CONSENT_RETENTION = 'Google Gemini API terms vary by billing status and region. Unpaid service content may be used to improve Google products and reviewed by humans. Paid service prompts are not used for product improvement, but Google may retain prompts/responses for a limited period for abuse monitoring and legal requirements. Current official terms: https://ai.google.dev/gemini-api/terms ; https://ai.google.dev/gemini-api/docs/zdr';

interface Grant { projectId: string; articleId: string; sourceSha256: string; expiresAt: number; }

/** Volatile, single use only. Grants are intentionally process-local and never persisted. */
export class AIConsentGrants {
  private readonly grants = new Map<string, Grant>();
  constructor(private readonly now: () => number = Date.now) {}

  issue(projectId: string, articleId: string, sourceSha256: string): string {
    this.sweep();
    const token = randomBytes(32).toString('base64url');
    this.grants.set(token, { projectId, articleId, sourceSha256, expiresAt: this.now() + AI_CONSENT_TTL_MS });
    return token;
  }

  revoke(token: string): boolean { return this.grants.delete(token); }

  consume(token: string, projectId: string, articleId: string, sourceSha256: string): boolean {
    const grant = this.grants.get(token);
    this.grants.delete(token);
    return Boolean(grant && grant.expiresAt > this.now() && grant.projectId === projectId && grant.articleId === articleId && grant.sourceSha256 === sourceSha256);
  }

  private sweep() { for (const [token, grant] of this.grants) if (grant.expiresAt <= this.now()) this.grants.delete(token); }
}
