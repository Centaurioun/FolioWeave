import crypto from 'node:crypto';
import type { Express } from 'express';
import type {
  CompositionProfileRef,
  IssueCompositionRequest,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import { composeIdmlStoriesWithSessions } from '../../packages/idml-core/src/composer/index.ts';
import type { LocalArtifactStore } from './artifact-store.ts';
import {
  validateAndResolveCompiledArticle,
  type ValidatedCompiledArticle,
} from './compiled-manuscript-composition.ts';
import { IssueCompositionService } from './issue-composition-service.ts';
import { validateIssueCompositionOutput } from './issue-composition-qc.ts';
import { reconcileEditorialContent } from './editorial-reconciliation.ts';
import type { NativeJobStore } from './native-job-store.ts';
import {
  composeOverflowSafeDnaV3,
  composeOverflowSafeV1,
  CompositionRefusalError,
  isOverflowSafeDnaV3ProfileRef,
  listCompositionProfiles,
  resolveOverflowSafeProfile,
  resolvePublicationCompositionProfile,
  type ResolvedPublicationCompositionProfile,
} from './overflow-composition-profile.ts';
import { requireCurrentProfile } from './production/profile-identity.ts';
import type { ProjectRepository } from './repository.ts';

export interface CompositionProfileResolveOpts {
  planId?: string;
  sourceIdmlFileId?: string;
  targetPageBudget?: number;
  preferredBodyStyleIds?: string[];
}

export function createServerCompositionProfileRuntime(repository: ProjectRepository) {
  const resolveProjectCompositionProfile = (
    projectId: string,
    opts?: CompositionProfileResolveOpts,
  ): ResolvedPublicationCompositionProfile | null => {
    const project = repository.getProject(projectId);
    const snap = repository.getWorkspaceSnapshot(projectId);
    if (!project || !snap) return null;
    const plan = opts?.planId ? repository.getIssuePlan(opts.planId) : undefined;
    const designDna = repository.getDesignDnaSummary(projectId);
    const idmlFiles = snap.files.filter((file) => file.kind === 'idml');
    const verifiedSourceIdmlFiles = idmlFiles.map((file) => {
      const bytes = repository.getFileBuffer(file.fileId);
      const bytesExistAndMatch =
        !!bytes &&
        bytes.byteLength === file.sizeBytes &&
        crypto.createHash('sha256').update(bytes).digest('hex') === file.sha256;
      return {
        fileId: file.fileId,
        sha256: file.sha256,
        isSampleData: file.isSampleData,
        status: file.status,
        bytesExistAndMatch,
      };
    });
    const preferredIdmlFileId =
      opts?.sourceIdmlFileId ||
      plan?.articles.find((article) => article.bindingStatus === 'confirmed' && article.targetIssueFileId)?.targetIssueFileId ||
      idmlFiles.find((file) => !file.isSampleData && file.status === 'parsed')?.fileId ||
      idmlFiles[0]?.fileId;
    const sourceIdmlStyles = preferredIdmlFileId ? (snap.idmlReports[preferredIdmlFileId]?.styles ?? []) : [];
    return resolvePublicationCompositionProfile({
      project,
      archetypes: designDna?.archetypes ?? [],
      verifiedSourceIdmlFiles,
      sourceIdmlStyles,
      preferredBodyStyleIds: opts?.preferredBodyStyleIds,
      targetPageBudget: opts?.targetPageBudget ?? plan?.targetPageBudget,
    });
  };

  const validatePlanCompositionProfileRef = (
    projectId: string,
    profileRef: CompositionProfileRef,
    opts?: { planId?: string; sourceIdmlFileId?: string; targetPageBudget?: number },
  ): void => {
    if (isOverflowSafeDnaV3ProfileRef(profileRef)) {
      const resolved = resolveProjectCompositionProfile(projectId, opts);
      if (!resolved || JSON.stringify(resolved.profileRef) !== JSON.stringify(profileRef)) {
        throw new CompositionRefusalError('COMPOSITION_PROFILE_UNKNOWN_OR_CHANGED');
      }
      return;
    }
    resolveOverflowSafeProfile(profileRef);
  };

  const composeOverflowSafeForServer = async (input: {
    request: IssueCompositionRequest;
    sourceIdmlBytes: Buffer;
    articles: Array<{ article: StructuredArticle; sourceDocxBytes: Buffer }>;
    compiledArticles?: ValidatedCompiledArticle[];
    resolvedProfile?: ResolvedPublicationCompositionProfile;
  }) => {
    const { request, sourceIdmlBytes, articles, compiledArticles, resolvedProfile } = input;
    if (isOverflowSafeDnaV3ProfileRef(request.profileRef)) {
      const profile =
        resolvedProfile ??
        resolveProjectCompositionProfile(request.projectId, {
          planId: request.planId,
          sourceIdmlFileId: request.idmlSourceFileId,
        });
      if (!profile) {
        throw new CompositionRefusalError('COMPOSITION_PROFILE_UNKNOWN_OR_CHANGED');
      }
      const result = await composeOverflowSafeDnaV3({
        request,
        resolvedProfile: profile,
        sourceIdmlBytes,
        articles,
        compiledArticles,
      });
      return {
        bytes: result.buffer,
        warnings: result.warnings,
        overset: 'not-measured' as const,
        nativeLayoutVerified: false as const,
        classification: 'structurally-composed' as const,
        structuralValidationReport: result.structuralValidationReport,
        editorialReconciliation: result.editorialReconciliation,
        producerBinding: result.producerBinding,
        overflowLayoutJson: result.overflowLayoutJson,
      };
    }
    if (articles.length !== 1) throw new Error('OVERFLOW_PROFILE_SINGLE_ARTICLE_ONLY');
    const result = await composeOverflowSafeV1({
      request,
      sourceIdmlBytes,
      article: articles[0]!.article,
      sourceDocxBytes: articles[0]!.sourceDocxBytes,
    });
    return {
      bytes: result.buffer,
      warnings: result.warnings,
      overset: 'not-measured' as const,
      nativeLayoutVerified: false as const,
      classification: 'structurally-composed' as const,
      structuralValidationReport: result.structuralValidationReport,
      editorialReconciliation: result.editorialReconciliation,
      producerBinding: result.producerBinding,
      overflowLayoutJson: result.overflowLayoutJson,
    };
  };

  const registerCompositionProfileRoutes = (app: Express) => {
    app.get('/api/composition-profiles', (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      return res.json({
        profiles: listCompositionProfiles(),
        nativeLayoutVerified: false,
        proofLabel: 'approximate-structural-idml',
      });
    });

    app.get('/api/projects/:id/composition-profiles/resolved', (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const planId = typeof req.query.planId === 'string' && req.query.planId.trim().length > 0
        ? req.query.planId.trim()
        : undefined;
      const sourceIdmlFileId = typeof req.query.sourceIdmlFileId === 'string' && req.query.sourceIdmlFileId.trim().length > 0
        ? req.query.sourceIdmlFileId.trim()
        : undefined;
      const targetPageBudgetRaw = typeof req.query.targetPageBudget === 'string' ? Number(req.query.targetPageBudget) : undefined;
      const targetPageBudget =
        typeof targetPageBudgetRaw === 'number' && Number.isFinite(targetPageBudgetRaw) && targetPageBudgetRaw >= 2
          ? Math.floor(targetPageBudgetRaw)
          : undefined;
      const resolved = resolveProjectCompositionProfile(req.params.id, {
        planId,
        sourceIdmlFileId,
        targetPageBudget,
      });
      if (!resolved) {
        return res.status(404).json({ error: 'Proje bulunamadı.' });
      }
      return res.json({
        projectId: req.params.id,
        resolved,
        profiles: listCompositionProfiles(),
        nativeLayoutVerified: false,
        proofLabel: 'approximate-structural-idml',
      });
    });
  };

  const createIssueCompositionService = (deps: {
    artifactStore: LocalArtifactStore;
    jobStore: NativeJobStore;
    now?: () => number;
  }) =>
    new IssueCompositionService({
      repository: {
        resolve: (request) => {
          const project = repository.getProject(request.projectId);
          const rawSourceIdml = repository.getFile(request.idmlSourceFileId);
          const sourceIdml = rawSourceIdml?.projectId === request.projectId ? rawSourceIdml : undefined;
          const sourceIdmlBytes = repository.getFileBuffer(request.idmlSourceFileId);
          const plan = repository.getIssuePlan(request.planId);
          if (!project || !sourceIdml || !sourceIdmlBytes || !plan) return undefined;
          requireCurrentProfile(repository, plan);
          const articles = request.articles.map((item) => {
            const rawSourceDocx = repository.getFile(item.docxFileId);
            const sourceDocx = rawSourceDocx?.projectId === request.projectId ? rawSourceDocx : undefined;
            const article = repository.getArticle(item.articleId);
            const sourceDocxBytes = repository.getFileBuffer(item.docxFileId);
            return sourceDocx && article && sourceDocxBytes ? { article, sourceDocx, sourceDocxBytes } : undefined;
          });
          const resolvedArticles = articles.filter((item): item is NonNullable<typeof item> => item !== undefined);
          if (resolvedArticles.length !== articles.length) return undefined;
          return { project, sourceIdml, sourceIdmlBytes, articles: resolvedArticles, plan };
        },
        findCompositionByRequestDigest: (projectId, requestDigest) =>
          repository.findCompositionByRequestDigest(projectId, requestDigest),
        findCompositionByJobId: (jobId) => repository.findCompositionByJobId(jobId),
        saveIssueComposition: (record) => repository.saveIssueComposition(record),
      },
      artifacts: deps.artifactStore,
      jobs: deps.jobStore,
      resolveCompositionProfile: ({ projectId, plan, sourceIdmlFileId }) => {
        const resolved = resolveProjectCompositionProfile(projectId, {
          planId: plan.planId,
          sourceIdmlFileId,
          targetPageBudget: plan.targetPageBudget,
        });
        if (!resolved) {
          throw new CompositionRefusalError('COMPOSITION_PROFILE_PROJECT_NOT_FOUND');
        }
        return resolved;
      },
      compose: async ({ request, sourceIdmlBytes, articles, compiledArticles, resolvedProfile }) => {
        if (request.producer === 'overflow-safe-v1') {
          return composeOverflowSafeForServer({ request, sourceIdmlBytes, articles, compiledArticles, resolvedProfile });
        }
        const resolvedCompiled =
          compiledArticles ??
          (await Promise.all(
            articles.map(({ article, sourceDocxBytes }, index) =>
              validateAndResolveCompiledArticle({
                article,
                sourceDocxBytes,
                requested: request.articles[index]!,
                capabilities: request.capabilities,
              }),
            ),
          ));
        const replacements = resolvedCompiled.map((item) => ({
          storyId: item.targetStoryId,
          paragraphs: item.paragraphs,
        }));
        const { result, sourceSession, outputSession } = await composeIdmlStoriesWithSessions({
          source: sourceIdmlBytes,
          replacements,
        });
        const qc = await validateIssueCompositionOutput(sourceIdmlBytes, result.buffer, replacements, {
          sourceSession,
          outputSession,
        });
        return {
          bytes: result.buffer,
          warnings: result.warnings,
          overset: result.overset,
          nativeLayoutVerified: result.nativeLayoutVerified,
          classification: qc.status === 'passed' ? 'structurally-composed' : 'composition-incomplete',
          structuralValidationReport: qc,
          editorialReconciliation: reconcileEditorialContent(resolvedCompiled, outputSession),
        };
      },
      now: deps.now ? () => new Date(deps.now!()) : undefined,
    });

  return {
    resolveProjectCompositionProfile,
    validatePlanCompositionProfileRef,
    composeOverflowSafeForServer,
    registerCompositionProfileRoutes,
    createIssueCompositionService,
  };
}
