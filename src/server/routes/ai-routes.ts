import type express from 'express';
import { suggestArticleArchetypeWithGemini } from '../../../packages/ai-provider/src/index.ts';
import { AI_CONSENT_PURPOSE, AI_CONSENT_RETENTION, AI_CONSENT_SCOPE } from '../ai-consent.ts';
import type { ServerRuntimeContext } from '../services/server-context.ts';

export function registerAiRoutes(app: express.Express, ctx: ServerRuntimeContext): void {
  const { repository, aiConsentGrants, options } = ctx;

  app.get('/api/ai/disclosure', (_req, res) =>
    res.json({
      provider: 'Google Gemini API',
      purpose: AI_CONSENT_PURPOSE,
      scope: AI_CONSENT_SCOPE,
      retention: AI_CONSENT_RETENTION,
      disclosureVersion: 'gemini-minimized-v1',
    }),
  );

  // 16. Explicit, short-lived consent and single-use Gemini request.
  app.post('/api/ai/consent', (req, res) => {
    const { projectId, articleId, disclosureVersion, confirmed } = req.body ?? {};
    if (confirmed !== true || disclosureVersion !== 'gemini-minimized-v1') {
      return res.status(400).json({ error: 'AI_DISCLOSURE_CONFIRMATION_REQUIRED' });
    }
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
    if (typeof grant !== 'string' || !aiConsentGrants.consume(grant, project.projectId, article.articleId, article.sourceSha256)) {
      return res.status(403).json({ error: 'AI_CONSENT_REQUIRED_OR_EXPIRED' });
    }
    try {
      const archetypes = repository.getProjectArchetypes(project.projectId);
      const proposal = await (options.aiSuggestionProvider ?? suggestArticleArchetypeWithGemini)(article, archetypes);
      return res.json({ proposal });
    } catch {
      // Provider exceptions can contain request payloads, account identifiers, or credentials.
      return res.status(502).json({ error: 'AI_PROVIDER_REQUEST_FAILED' });
    }
  });
}
