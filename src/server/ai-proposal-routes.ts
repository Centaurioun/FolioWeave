import type { Express, RequestHandler } from 'express';
import {
  AIArticleProposalSchema,
  AIProposalDecisionRequestSchema,
  type AIArticleProposal,
  type LayoutArchetype,
  type StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import {
  buildMinimizedAIPayload,
  suggestArticleArchetypeWithGemini,
} from '../../packages/ai-provider/src/index.ts';
import {
  AI_CONSENT_PURPOSE,
  AI_CONSENT_RETENTION,
  AI_CONSENT_SCOPE,
  type AIConsentGrants,
} from './ai-consent.ts';
import type { ProjectRepository } from './repository.ts';
import { isProjectWriterAuthorityError } from './writer-authority.ts';

export interface AIProposalRouteDependencies {
  repository: ProjectRepository;
  aiConsentGrants: AIConsentGrants;
  wrapWriterRoute: (handler: RequestHandler) => RequestHandler;
  aiSuggestionProvider?: (
    article: StructuredArticle,
    availableArchetypes: LayoutArchetype[],
  ) => Promise<AIArticleProposal>;
}

export function registerAIProposalRoutes(app: Express, deps: AIProposalRouteDependencies): void {
  const { repository, aiConsentGrants, wrapWriterRoute, aiSuggestionProvider } = deps;

  app.get('/api/ai/payload-preview', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : '';
    const articleId = typeof req.query.articleId === 'string' ? req.query.articleId : '';
    const project = repository.getProject(projectId);
    const candidateArticle = articleId ? repository.getArticle(articleId) : undefined;
    const sourceFile = candidateArticle ? repository.getFile(candidateArticle.sourceFileId) : undefined;
    const article = candidateArticle && sourceFile?.projectId === projectId ? candidateArticle : undefined;
    if (!project || !article) return res.status(404).json({ error: 'AI_ARTICLE_NOT_FOUND' });
    const archetypes = repository.getProjectArchetypes(project.projectId);
    const minimizedPayload = buildMinimizedAIPayload(article, archetypes);
    return res.json({
      projectId: project.projectId,
      articleId: article.articleId,
      sourceDigest: article.sourceSha256,
      disclosure: {
        provider: 'Google Gemini API',
        purpose: AI_CONSENT_PURPOSE,
        scope: AI_CONSENT_SCOPE,
        retention: AI_CONSENT_RETENTION,
        disclosureVersion: 'gemini-minimized-v1',
      },
      minimizedPayload,
    });
  });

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

  app.post('/api/ai/suggest-article', wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const { projectId, articleId, grant } = req.body ?? {};
    const normalizedProjectId = String(projectId || '');
    const project = repository.getProject(normalizedProjectId);
    const candidateArticle = typeof articleId === 'string' ? repository.getArticle(articleId) : undefined;
    const sourceFile = candidateArticle ? repository.getFile(candidateArticle.sourceFileId) : undefined;
    const article = candidateArticle && sourceFile?.projectId === normalizedProjectId ? candidateArticle : undefined;
    if (!project || !article) return res.status(404).json({ error: 'AI_ARTICLE_NOT_FOUND' });
    const consumed = typeof grant === 'string'
      ? aiConsentGrants.consumeWithReference(grant, project.projectId, article.articleId, article.sourceSha256)
      : { consumed: false as const };
    if (!consumed.consumed) return res.status(403).json({ error: 'AI_CONSENT_REQUIRED_OR_EXPIRED' });
    try {
      const archetypes = repository.getProjectArchetypes(project.projectId);
      const proposal = await (aiSuggestionProvider ?? suggestArticleArchetypeWithGemini)(article, archetypes);
      const parsedProposal = AIArticleProposalSchema.safeParse(proposal);
      if (parsedProposal.success) {
        const record = repository.recordAIProposal({
          projectId: project.projectId,
          articleId: article.articleId,
          sourceDigest: article.sourceSha256,
          consentGrantId: consumed.consentGrantId,
          proposal: parsedProposal.data,
        });
        return res.json({
          proposal: parsedProposal.data,
          record,
          aiProposalAuditLog: repository.listAIProposals(project.projectId),
        });
      }
      return res.json({ proposal });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      const message = error instanceof Error ? error.message : '';
      if (message.startsWith('YAPAY_ZEKA_ANAHTARI_YOK')) {
        return res.status(503).json({
          error: 'YAPAY_ZEKA_ANAHTARI_YOK',
          code: 'YAPAY_ZEKA_ANAHTARI_YOK',
          message: 'Sunucu ortamında GEMINI_API_KEY yapılandırılmamış. Deterministik analiz kullanılabilir.',
        });
      }
      if (message.startsWith('ARKETIP_LISTESI_BOS')) {
        return res.status(422).json({
          error: 'ARKETIP_LISTESI_BOS',
          code: 'ARKETIP_LISTESI_BOS',
          message: 'Öneri yapılacak kayıtlı mizanpaj arketipi bulunamadı.',
        });
      }
      if (message === 'AI_NO_MATCH' || message.startsWith('AI_NO_MATCH:')) {
        return res.status(422).json({
          error: 'AI_NO_MATCH',
          code: 'AI_NO_MATCH',
          outcome: 'no-match',
          message: 'Mevcut kayıtlı arketipler arasında güvenilir bir eşleşme bulunamadı. İlk şablon otomatik seçilmedi; Sayı Planlayıcı üzerinden manuel inceleme yapın.',
        });
      }
      if (message.startsWith('YAPAY_ZEKA_BOS_YANIT')) {
        return res.status(422).json({
          error: 'YAPAY_ZEKA_BOS_YANIT',
          code: 'YAPAY_ZEKA_BOS_YANIT',
          message: 'Model geçerli bir yapısal JSON yanıtı döndürmedi.',
        });
      }
      // Provider exceptions can contain request payloads, account identifiers, or credentials.
      return res.status(502).json({ error: 'AI_PROVIDER_REQUEST_FAILED' });
    }
  }));

  app.post('/api/ai/proposals/:proposalId/decision', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const parsed = AIProposalDecisionRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'AI_PROPOSAL_DECISION_INVALID' });
    }
    try {
      const record = repository.recordAIProposalDecision({
        projectId: parsed.data.projectId,
        proposalId: req.params.proposalId,
        decision: parsed.data.decision,
        appliedArchetypeId: parsed.data.appliedArchetypeId,
      });
      return res.json({
        record,
        aiProposalAuditLog: repository.listAIProposals(parsed.data.projectId),
      });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      const code = error instanceof Error ? error.message : 'AI_PROPOSAL_DECISION_FAILED';
      if (code === 'AI_PROPOSAL_NOT_FOUND') return res.status(404).json({ error: code });
      if (code === 'AI_PROPOSAL_STALE') {
        return res.status(409).json({
          error: code,
          message: 'Makale kaynak özeti (SHA-256) değiştiği için bu öneri eski sürüm durumundadır. Yeni onay ile güncel öneri isteyin.',
        });
      }
      if (code === 'AI_PROPOSAL_ARCHETYPE_INVALID') return res.status(400).json({ error: code });
      return res.status(400).json({ error: 'AI_PROPOSAL_DECISION_FAILED' });
    }
  });
}
