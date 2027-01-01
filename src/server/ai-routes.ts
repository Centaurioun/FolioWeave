import type { Express, RequestHandler } from 'express';
import type { AIArticleProposal, DesignProfile, StructuredArticle } from '../../packages/contracts/src/index.ts';
import type { ProjectRepository } from './repository.ts';

export interface AIConsentGrantStore {
  issue(projectId: string, articleId: string, sourceSha256: string): string;
  revoke(token: string): boolean;
  consume(token: string, projectId: string, articleId: string, sourceSha256: string): boolean;
}

export interface AiRouteDependencies {
  repository: ProjectRepository;
  aiConsentGrants: AIConsentGrantStore;
  registerRoute?: (
    method: 'post',
    path: string,
    options: { readOnly: boolean },
    ...handlers: RequestHandler[]
  ) => void;
  isAIProviderAvailable: () => boolean;
  suggestArticle: (
    article: StructuredArticle,
    archetypes: DesignProfile['archetypes'],
  ) => Promise<AIArticleProposal>;
}

function resolveProjectArticle(
  repository: ProjectRepository,
  projectId: unknown,
  articleId: unknown,
) {
  const normalizedProjectId = String(projectId || '');
  const project = repository.getProject(normalizedProjectId);
  const candidateArticle = typeof articleId === 'string' ? repository.getArticle(articleId) : undefined;
  const sourceFile = candidateArticle ? repository.getFile(candidateArticle.sourceFileId) : undefined;
  const article = candidateArticle && sourceFile?.projectId === normalizedProjectId ? candidateArticle : undefined;
  return { project, article };
}

export function registerAiRoutes(app: Express, deps: AiRouteDependencies): void {
  const { repository, aiConsentGrants, registerRoute, isAIProviderAvailable, suggestArticle } = deps;
  const registerPost = (routePath: string, handler: RequestHandler): void => {
    if (registerRoute) {
      registerRoute('post', routePath, { readOnly: false }, handler);
      return;
    }
    app.post(routePath, handler);
  };

  registerPost('/api/ai/consent', (req, res) => {
    if (!isAIProviderAvailable()) return res.status(503).json({ error: 'AI_PROVIDER_UNAVAILABLE' });
    const { projectId, articleId, disclosureVersion, confirmed } = req.body ?? {};
    if (confirmed !== true || disclosureVersion !== 'gemini-minimized-v1') {
      return res.status(400).json({ error: 'AI_DISCLOSURE_CONFIRMATION_REQUIRED' });
    }
    const { project, article } = resolveProjectArticle(repository, projectId, articleId);
    if (!project || !article) return res.status(404).json({ error: 'AI_ARTICLE_NOT_FOUND' });
    const grant = aiConsentGrants.issue(project.projectId, article.articleId, article.sourceSha256);
    return res.status(201).json({ grant, expiresInMs: 120000 });
  });

  registerPost('/api/ai/consent/revoke', (req, res) => {
    const token = typeof req.body?.grant === 'string' ? req.body.grant : '';
    return res.json({ revoked: token ? aiConsentGrants.revoke(token) : false });
  });

  registerPost('/api/ai/suggest-article', async (req, res) => {
    if (!isAIProviderAvailable()) return res.status(503).json({ error: 'AI_PROVIDER_UNAVAILABLE' });
    const { projectId, articleId, grant } = req.body ?? {};
    const { project, article } = resolveProjectArticle(repository, projectId, articleId);
    if (!project || !article) return res.status(404).json({ error: 'AI_ARTICLE_NOT_FOUND' });
    if (
      typeof grant !== 'string' ||
      !aiConsentGrants.consume(grant, project.projectId, article.articleId, article.sourceSha256)
    ) {
      return res.status(403).json({ error: 'AI_CONSENT_REQUIRED_OR_EXPIRED' });
    }
    try {
      const archetypes = repository.getProjectArchetypes(project.projectId);
      const proposal = await suggestArticle(article, archetypes);
      return res.json({ proposal });
    } catch (err) {
      // Provider exceptions can contain request payloads, account identifiers, or credentials.
      if (err instanceof Error && err.message === 'AI_REQUEST_TIMEOUT') {
        return res.status(504).json({ error: 'AI_PROVIDER_TIMEOUT' });
      }
      return res.status(502).json({ error: 'AI_PROVIDER_REQUEST_FAILED' });
    }
  });
}
