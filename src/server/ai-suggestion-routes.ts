import type { Express } from 'express';
import {
  AIArticleProposalSchema,
  SCHEMA_VERSION,
  type AIArticleProposal,
  type LayoutArchetype,
  type StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import { recommendArchetypes } from '../../packages/issue-planner/src/index.ts';
import {
  getAIProviderStatus,
  suggestArticleArchetypeWithGemini,
} from '../../packages/ai-provider/src/index.ts';
import type { AIConsentGrants } from './ai-consent.ts';
import type { ProjectRepository } from './repository.ts';

export interface AiSuggestionRouteDependencies {
  repository: ProjectRepository;
  aiConsentGrants: AIConsentGrants;
  aiSuggestionProvider?: (
    article: StructuredArticle,
    archetypes: LayoutArchetype[],
  ) => Promise<AIArticleProposal>;
}

function resolveProjectArticle(
  repository: ProjectRepository,
  projectId: unknown,
  articleId: unknown,
): { projectId: string; article: StructuredArticle } | null {
  const normalizedProjectId = String(projectId || '');
  const project = repository.getProject(normalizedProjectId);
  const candidateArticle = typeof articleId === 'string' ? repository.getArticle(articleId) : undefined;
  const sourceFile = candidateArticle ? repository.getFile(candidateArticle.sourceFileId) : undefined;
  const article = candidateArticle && sourceFile?.projectId === normalizedProjectId ? candidateArticle : undefined;
  if (!project || !article) return null;
  return { projectId: project.projectId, article };
}

export function registerAiSuggestionRoutes(app: Express, deps: AiSuggestionRouteDependencies): void {
  const { repository, aiConsentGrants, aiSuggestionProvider } = deps;
  const isAIProviderAvailable = () => Boolean(aiSuggestionProvider) || getAIProviderStatus().available;

  app.post('/api/ai/consent', (req, res) => {
    if (!isAIProviderAvailable()) return res.status(503).json({ error: 'AI_PROVIDER_UNAVAILABLE' });
    const { projectId, articleId, disclosureVersion, confirmed } = req.body ?? {};
    if (confirmed !== true || disclosureVersion !== 'gemini-minimized-v1') {
      return res.status(400).json({ error: 'AI_DISCLOSURE_CONFIRMATION_REQUIRED' });
    }
    const resolved = resolveProjectArticle(repository, projectId, articleId);
    if (!resolved) return res.status(404).json({ error: 'AI_ARTICLE_NOT_FOUND' });
    const grant = aiConsentGrants.issue(resolved.projectId, resolved.article.articleId, resolved.article.sourceSha256);
    return res.status(201).json({ grant, expiresInMs: 120000 });
  });

  app.post('/api/ai/consent/revoke', (req, res) => {
    const token = typeof req.body?.grant === 'string' ? req.body.grant : '';
    return res.json({ revoked: token ? aiConsentGrants.revoke(token) : false });
  });

  app.post('/api/ai/suggest-article', async (req, res) => {
    if (!isAIProviderAvailable()) return res.status(503).json({ error: 'AI_PROVIDER_UNAVAILABLE' });
    const { projectId, articleId, grant } = req.body ?? {};
    const resolved = resolveProjectArticle(repository, projectId, articleId);
    if (!resolved) return res.status(404).json({ error: 'AI_ARTICLE_NOT_FOUND' });
    if (
      typeof grant !== 'string' ||
      !aiConsentGrants.consume(grant, resolved.projectId, resolved.article.articleId, resolved.article.sourceSha256)
    ) {
      return res.status(403).json({ error: 'AI_CONSENT_REQUIRED_OR_EXPIRED' });
    }

    const controller = new AbortController();
    const handleClientClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', handleClientClose);
    try {
      const archetypes = repository.getProjectArchetypes(resolved.projectId);
      const proposal = aiSuggestionProvider
        ? await aiSuggestionProvider(resolved.article, archetypes)
        : await suggestArticleArchetypeWithGemini(resolved.article, archetypes, { signal: controller.signal });
      return res.json({ proposal });
    } catch {
      // Provider exceptions can contain request payloads, account identifiers, or credentials.
      return res.status(502).json({ error: 'AI_PROVIDER_REQUEST_FAILED' });
    } finally {
      res.off('close', handleClientClose);
    }
  });

  app.post('/api/ai/suggest-article-offline', (req, res) => {
    const { projectId, articleId, fallbackReason } = req.body ?? {};
    const resolved = resolveProjectArticle(repository, projectId, articleId);
    if (!resolved) return res.status(404).json({ error: 'AI_ARTICLE_NOT_FOUND' });

    const normalizedFallbackReason =
      typeof fallbackReason === 'string' && fallbackReason.trim().length > 0
        ? fallbackReason.trim().slice(0, 160)
        : undefined;

    const archetypes = repository.getProjectArchetypes(resolved.projectId);
    const recommendations = recommendArchetypes(resolved.article, archetypes, 3);

    if (recommendations.length === 0) {
      const noMatchProposal = AIArticleProposalSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        articleId: resolved.article.articleId,
        suggestedEditorialType: resolved.article.editorialType,
        recommendedArchetypeIds: [],
        rationale:
          'Projede reddedilmemiş kayıtlı mizanpaj arketipi bulunamadı. Tasarımcı incelemesi gerekir.',
        confidence: 0,
        unknowns: [
          'Reddedilmemiş arketip adayı bulunamadı; IDML arşivi veya Tasarım DNA\'sı incelemesi gerekir.',
        ],
        reviewRequired: true,
        source: 'deterministic-offline',
        matchStatus: 'no-match',
        ...(normalizedFallbackReason ? { fallbackReason: normalizedFallbackReason } : {}),
      });
      return res.json({ proposal: noMatchProposal });
    }

    const top = recommendations[0]!;
    const proposal = AIArticleProposalSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      articleId: resolved.article.articleId,
      suggestedEditorialType: resolved.article.editorialType,
      recommendedArchetypeIds: recommendations.map((item) => item.archetypeId),
      rationale: `Yerel deterministik yapısal sıralama (en yüksek puan ${top.score}; Gemini değildir). ${top.evidence.slice(0, 2).join(' · ')}. Tasarımcı doğrulaması gerekir.`,
      confidence: Math.max(0, Math.min(1, top.score)),
      unknowns: [
        'Yerel deterministik sıralama yalnızca yapısal rol ve yuva eşleşmesine dayanır; yerel dizgi/uyum ölçümü değildir.',
      ],
      reviewRequired: true,
      source: 'deterministic-offline',
      matchStatus: 'matched',
      ...(normalizedFallbackReason ? { fallbackReason: normalizedFallbackReason } : {}),
    });
    return res.json({ proposal });
  });
}
