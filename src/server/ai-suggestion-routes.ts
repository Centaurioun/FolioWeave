import type express from 'express';
import {
  getAIProviderStatus,
  suggestArticleArchetypeWithGemini,
} from '../../packages/ai-provider/src/index.ts';
import type { AIConsentGrants } from './ai-consent.ts';
import { AISuggestionJobManager } from './ai-suggestion-jobs.ts';
import type { ProjectRepository } from './repository.ts';

export interface RegisterAiSuggestionRoutesOptions {
  app: express.Express;
  repository: ProjectRepository;
  aiConsentGrants: AIConsentGrants;
  now?: () => number;
  aiSuggestionProvider?: typeof suggestArticleArchetypeWithGemini;
  aiSuggestionTimeoutMs?: number;
}

export function registerAiSuggestionRoutes(options: RegisterAiSuggestionRoutesOptions): void {
  const { app, repository, aiConsentGrants } = options;
  const aiSuggestionJobs = new AISuggestionJobManager({
    now: options.now,
    ...(options.aiSuggestionTimeoutMs !== undefined
      ? { defaultTimeoutMs: options.aiSuggestionTimeoutMs }
      : {}),
  });

  const isAiProviderAvailable = () =>
    Boolean(options.aiSuggestionProvider) || getAIProviderStatus().available;

  const resolveProjectArticle = (projectId: unknown, articleId: unknown) => {
    const normalizedProjectId = String(projectId || '');
    const project = repository.getProject(normalizedProjectId);
    const candidateArticle = typeof articleId === 'string' ? repository.getArticle(articleId) : undefined;
    const sourceFile = candidateArticle ? repository.getFile(candidateArticle.sourceFileId) : undefined;
    const article = candidateArticle && sourceFile?.projectId === normalizedProjectId ? candidateArticle : undefined;
    return project && article ? { project, article } : undefined;
  };

  app.post('/api/ai/consent', (req, res) => {
    const { projectId, articleId, disclosureVersion, confirmed } = req.body ?? {};
    if (confirmed !== true || disclosureVersion !== 'gemini-minimized-v1') {
      return res.status(400).json({ error: 'AI_DISCLOSURE_CONFIRMATION_REQUIRED' });
    }
    const resolved = resolveProjectArticle(projectId, articleId);
    if (!resolved) return res.status(404).json({ error: 'AI_ARTICLE_NOT_FOUND' });
    if (!isAiProviderAvailable()) {
      return res.status(503).json({ error: 'AI_PROVIDER_UNAVAILABLE', offlineFallbackAvailable: true });
    }
    const grant = aiConsentGrants.issue(
      resolved.project.projectId,
      resolved.article.articleId,
      resolved.article.sourceSha256,
    );
    return res.status(201).json({ grant, expiresInMs: 120000 });
  });

  app.post('/api/ai/consent/revoke', (req, res) => {
    const token = typeof req.body?.grant === 'string' ? req.body.grant : '';
    return res.json({ revoked: token ? aiConsentGrants.revoke(token) : false });
  });

  app.post('/api/ai/suggest-article', async (req, res) => {
    const { projectId, articleId, grant } = req.body ?? {};
    const resolved = resolveProjectArticle(projectId, articleId);
    if (!resolved) return res.status(404).json({ error: 'AI_ARTICLE_NOT_FOUND' });
    if (
      typeof grant !== 'string' ||
      !aiConsentGrants.consume(grant, resolved.project.projectId, resolved.article.articleId, resolved.article.sourceSha256)
    ) {
      return res.status(403).json({ error: 'AI_CONSENT_REQUIRED_OR_EXPIRED' });
    }
    if (!isAiProviderAvailable()) {
      return res.status(503).json({ error: 'AI_PROVIDER_UNAVAILABLE', offlineFallbackAvailable: true });
    }
    try {
      const archetypes = repository.getProjectArchetypes(resolved.project.projectId);
      const proposal = await (options.aiSuggestionProvider ?? suggestArticleArchetypeWithGemini)(
        resolved.article,
        archetypes,
        options.aiSuggestionTimeoutMs !== undefined ? { timeoutMs: options.aiSuggestionTimeoutMs } : undefined,
      );
      return res.json({ proposal });
    } catch {
      // Provider exceptions can contain request payloads, account identifiers, or credentials.
      return res.status(502).json({ error: 'AI_PROVIDER_REQUEST_FAILED' });
    }
  });

  app.post('/api/ai/suggestion-jobs', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { projectId, articleId, mode, grant, allowFallback } = req.body ?? {};
    const resolved = resolveProjectArticle(projectId, articleId);
    if (!resolved) return res.status(404).json({ error: 'AI_ARTICLE_NOT_FOUND' });
    if (mode !== undefined && mode !== 'gemini' && mode !== 'offline') {
      return res.status(400).json({ error: 'AI_SUGGESTION_MODE_INVALID' });
    }
    const effectiveMode: 'gemini' | 'offline' = mode ?? (isAiProviderAvailable() ? 'gemini' : 'offline');
    const archetypes = repository.getProjectArchetypes(resolved.project.projectId);
    if (effectiveMode === 'offline') {
      const job = aiSuggestionJobs.startJob({
        projectId: resolved.project.projectId,
        article: resolved.article,
        archetypes,
        mode: 'offline',
        allowFallback: true,
      });
      return res.status(202).json({ job });
    }
    if (!isAiProviderAvailable()) {
      return res.status(503).json({ error: 'AI_PROVIDER_UNAVAILABLE', offlineFallbackAvailable: true });
    }
    if (
      typeof grant !== 'string' ||
      !aiConsentGrants.consume(grant, resolved.project.projectId, resolved.article.articleId, resolved.article.sourceSha256)
    ) {
      return res.status(403).json({ error: 'AI_CONSENT_REQUIRED_OR_EXPIRED' });
    }
    const job = aiSuggestionJobs.startJob({
      projectId: resolved.project.projectId,
      article: resolved.article,
      archetypes,
      mode: 'gemini',
      allowFallback: allowFallback !== false,
      timeoutMs: options.aiSuggestionTimeoutMs,
      provider: options.aiSuggestionProvider ?? suggestArticleArchetypeWithGemini,
    });
    return res.status(202).json({ job });
  });

  app.get('/api/ai/suggestion-jobs/:jobId', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const projectId = typeof req.query.projectId === 'string' && req.query.projectId ? req.query.projectId : undefined;
    const job = aiSuggestionJobs.getJob(req.params.jobId, projectId);
    if (!job) return res.status(404).json({ error: 'AI_SUGGESTION_JOB_NOT_FOUND' });
    return res.json({ job });
  });

  app.post('/api/ai/suggestion-jobs/:jobId/cancel', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const projectId = typeof req.body?.projectId === 'string' && req.body.projectId
      ? req.body.projectId
      : typeof req.query.projectId === 'string' && req.query.projectId
        ? req.query.projectId
        : undefined;
    const result = aiSuggestionJobs.cancelJob(req.params.jobId, projectId);
    if (!result) return res.status(404).json({ error: 'AI_SUGGESTION_JOB_NOT_FOUND' });
    return res.json(result);
  });
}
