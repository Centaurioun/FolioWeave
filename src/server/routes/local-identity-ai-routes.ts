import type express from 'express';
import { suggestArticleArchetypeWithGemini } from '../../../packages/ai-provider/src/index.ts';
import { AI_CONSENT_PURPOSE, AI_CONSENT_RETENTION, AI_CONSENT_SCOPE, type AIConsentGrants } from '../ai-consent.ts';
import type { LocalPairing } from '../local-pairing.ts';
import type { ProjectRepository } from '../repository.ts';
import { getCookie, hasSameOriginLoopbackRequest } from './shared.ts';

export interface LocalIdentityAndAiRouteDependencies {
  repository: ProjectRepository;
  localPairing: LocalPairing;
  aiConsentGrants: AIConsentGrants;
  discoveryEndpointOrigin: string;
  discoveryHost: string;
  aiSuggestionProvider?: typeof suggestArticleArchetypeWithGemini;
  now?: () => number;
}

export function registerLocalIdentityAndAiRoutes(
  app: express.Express,
  deps: LocalIdentityAndAiRouteDependencies
): void {
  const { repository, localPairing, aiConsentGrants, discoveryEndpointOrigin, discoveryHost } = deps;

  app.get('/api/ai/disclosure', (_req, res) =>
    res.json({
      provider: 'Google Gemini API',
      purpose: AI_CONSENT_PURPOSE,
      scope: AI_CONSENT_SCOPE,
      retention: AI_CONSENT_RETENTION,
      disclosureVersion: 'gemini-minimized-v1',
    })
  );

  // Local pairing authenticates possession of a configured workstation secret, not an OS account.
  app.get('/api/local-identity/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.get('host') !== discoveryHost || req.get('sec-fetch-site') !== 'same-origin' ||
        (req.get('origin') !== undefined && req.get('origin') !== discoveryEndpointOrigin)) {
      return res.status(403).json({ error: 'LOCAL_PAIRING_ORIGIN_REQUIRED' });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    return res.json({ pairingConfigured: localPairing.enabled, paired: Boolean(identity), expiresAt: identity?.expiresAt ?? null });
  });

  app.post('/api/local-identity/pair', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!hasSameOriginLoopbackRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_PAIRING_ORIGIN_REQUIRED' });
    }
    if (!localPairing.enabled) {
      return res.status(503).json({ error: 'LOCAL_PAIRING_NOT_CONFIGURED', nativeMutationEnabled: false });
    }
    const candidateSecret = req.body?.pairingSecret;
    if (typeof candidateSecret !== 'string') {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REJECTED' });
    }
    const paired = localPairing.pair(candidateSecret);
    if (!paired) return res.status(401).json({ error: 'LOCAL_PAIRING_REJECTED' });
    const maxAge = Math.max(1, Math.floor((Date.parse(paired.identity.expiresAt) - (deps.now ?? Date.now)()) / 1000));
    res.setHeader(
      'Set-Cookie',
      `folio_local_session=${encodeURIComponent(paired.sessionToken)}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=${maxAge}`
    );
    return res.json({ paired: true, actorId: paired.identity.actorId, expiresAt: paired.identity.expiresAt });
  });

  app.post('/api/local-identity/unpair', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!hasSameOriginLoopbackRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_PAIRING_ORIGIN_REQUIRED' });
    }
    const sessionToken = getCookie(req, 'folio_local_session');
    if (sessionToken) localPairing.revokeSession(sessionToken);
    res.setHeader('Set-Cookie', 'folio_local_session=; HttpOnly; SameSite=Strict; Path=/api; Max-Age=0');
    return res.json({ paired: false });
  });

  // 16. Explicit, short-lived consent and single-use Gemini request.
  app.post('/api/ai/consent', (req, res) => {
    const { projectId, articleId, disclosureVersion, confirmed } = req.body ?? {};
    if (confirmed !== true || disclosureVersion !== 'gemini-minimized-v1') return res.status(400).json({ error: 'AI_DISCLOSURE_CONFIRMATION_REQUIRED' });
    const normalizedProjectId = String(projectId || '');
    const project = repository.getProject(normalizedProjectId);
    const candidateArticle = typeof articleId === 'string' ? repository.getArticle(articleId) : undefined;
    const sourceFile = candidateArticle ? repository.getFile(candidateArticle.sourceFileId) : undefined;
    const article = candidateArticle && sourceFile?.projectId === normalizedProjectId ? candidateArticle : undefined;
    if (!project || !article) return res.status(404).json({ error: 'AI_ARTICLE_NOT_FOUND' });
    const grant = aiConsentGrants.issue(project.projectId, article.articleId, article.sourceSha256);
    return res.status(201).json({ grant, expiresInMs: 120000 });
  });

  app.post('/api/ai/consent/revoke', (req, res) => {
    const token = typeof req.body?.grant === 'string' ? req.body.grant : '';
    return res.json({ revoked: token ? aiConsentGrants.revoke(token) : false });
  });

  app.post('/api/ai/suggest-article', async (req, res) => {
    const { projectId, articleId, grant } = req.body ?? {};
    const normalizedProjectId = String(projectId || '');
    const project = repository.getProject(normalizedProjectId);
    const candidateArticle = typeof articleId === 'string' ? repository.getArticle(articleId) : undefined;
    const sourceFile = candidateArticle ? repository.getFile(candidateArticle.sourceFileId) : undefined;
    const article = candidateArticle && sourceFile?.projectId === normalizedProjectId ? candidateArticle : undefined;
    if (!project || !article) return res.status(404).json({ error: 'AI_ARTICLE_NOT_FOUND' });
    if (typeof grant !== 'string' || !aiConsentGrants.consume(grant, project.projectId, article.articleId, article.sourceSha256)) return res.status(403).json({ error: 'AI_CONSENT_REQUIRED_OR_EXPIRED' });
    try {
      const archetypes = repository.getProjectArchetypes(project.projectId);
      const proposal = await (deps.aiSuggestionProvider ?? suggestArticleArchetypeWithGemini)(article, archetypes);
      return res.json({ proposal });
    } catch {
      // Provider exceptions can contain request payloads, account identifiers, or credentials.
      return res.status(502).json({ error: 'AI_PROVIDER_REQUEST_FAILED' });
    }
  });
}
