import type { ProjectRepository } from '../src/server/repository.ts';
import type { LocalArtifactStore } from '../src/server/artifact-store.ts';
import type { NativeJobStore } from '../src/server/native-job-store.ts';
import { requireCurrentProfile } from '../src/server/production/profile-identity.ts';
import { IssueCompositionService } from '../src/server/issue-composition-service.ts';
import { composeOverflowSafeV1 } from '../src/server/overflow-composition-profile.ts';
import { validateAndResolveCompiledArticle } from '../src/server/compiled-manuscript-composition.ts';
import { composeIdmlStoriesWithSessions } from '../packages/idml-core/src/composer/index.ts';
import { validateIssueCompositionOutput } from '../src/server/issue-composition-qc.ts';
import { reconcileEditorialContent } from '../src/server/editorial-reconciliation.ts';

type IssueComposeParams = Parameters<ConstructorParameters<typeof IssueCompositionService>[0]['compose']>[0];
type IssueComposeResult = Awaited<ReturnType<ConstructorParameters<typeof IssueCompositionService>[0]['compose']>>;

function resolveCompositionArticle(
  repository: ProjectRepository,
  projectId: string,
  item: { articleId: string; docxFileId: string },
) {
  const sourceDocx = repository.getFile(item.docxFileId);
  if (!sourceDocx) return undefined;
  if (sourceDocx.projectId !== projectId) return undefined;
  const article = repository.getArticle(item.articleId);
  if (!article) return undefined;
  const sourceDocxBytes = repository.getFileBuffer(item.docxFileId);
  if (!sourceDocxBytes) return undefined;
  return { article, sourceDocx, sourceDocxBytes };
}

function resolveCompositionArticles(
  repository: ProjectRepository,
  projectId: string,
  items: ReadonlyArray<{ articleId: string; docxFileId: string }>,
) {
  const resolved = [];
  for (const item of items) {
    const entry = resolveCompositionArticle(repository, projectId, item);
    if (!entry) return undefined;
    resolved.push(entry);
  }
  return resolved;
}

function resolveCompositionRequest(
  repository: ProjectRepository,
  request: {
    projectId: string;
    idmlSourceFileId: string;
    planId: string;
    articles: ReadonlyArray<{ articleId: string; docxFileId: string }>;
  },
) {
  const project = repository.getProject(request.projectId);
  if (!project) return undefined;
  const sourceIdml = repository.getFile(request.idmlSourceFileId);
  if (!sourceIdml) return undefined;
  if (sourceIdml.projectId !== request.projectId) return undefined;
  const sourceIdmlBytes = repository.getFileBuffer(request.idmlSourceFileId);
  if (!sourceIdmlBytes) return undefined;
  const plan = repository.getIssuePlan(request.planId);
  if (!plan) return undefined;
  requireCurrentProfile(repository, plan);
  const articles = resolveCompositionArticles(repository, request.projectId, request.articles);
  if (!articles) return undefined;
  return { project, sourceIdml, sourceIdmlBytes, articles, plan };
}

async function composeOverflowSafeResult(params: IssueComposeParams): Promise<IssueComposeResult> {
  if (params.articles.length !== 1) throw new Error('OVERFLOW_PROFILE_SINGLE_ARTICLE_ONLY');
  const first = params.articles[0]!;
  const result = await composeOverflowSafeV1({
    request: params.request,
    sourceIdmlBytes: params.sourceIdmlBytes,
    article: first.article,
    sourceDocxBytes: first.sourceDocxBytes,
  });
  return {
    bytes: result.buffer,
    warnings: result.warnings,
    overset: 'not-measured',
    nativeLayoutVerified: false,
    classification: 'structurally-composed',
    structuralValidationReport: result.structuralValidationReport,
    editorialReconciliation: result.editorialReconciliation,
    producerBinding: result.producerBinding,
    overflowLayoutJson: result.overflowLayoutJson,
  };
}

async function composeStandardIssueResult(params: IssueComposeParams): Promise<IssueComposeResult> {
  const resolvedCompiled = params.compiledArticles ?? await Promise.all(
    params.articles.map(({ article, sourceDocxBytes }, index) =>
      validateAndResolveCompiledArticle({
        article,
        sourceDocxBytes,
        requested: params.request.articles[index]!,
        capabilities: params.request.capabilities,
      }),
    ),
  );
  const replacements = resolvedCompiled.map((item) => ({
    storyId: item.targetStoryId,
    paragraphs: item.paragraphs,
  }));
  const { result, sourceSession, outputSession } = await composeIdmlStoriesWithSessions({
    source: params.sourceIdmlBytes,
    replacements,
  });
  const qc = await validateIssueCompositionOutput(params.sourceIdmlBytes, result.buffer, replacements, {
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
}

export function createIssueCompositionService(
  repository: ProjectRepository,
  artifactStore: LocalArtifactStore,
  jobStore: NativeJobStore,
  now?: () => number,
): IssueCompositionService {
  return new IssueCompositionService({
    repository: {
      resolve: (request) => resolveCompositionRequest(repository, request),
      findCompositionByRequestDigest: (projectId, requestDigest) =>
        repository.findCompositionByRequestDigest(projectId, requestDigest),
      findCompositionByJobId: (jobId) => repository.findCompositionByJobId(jobId),
      saveIssueComposition: (record) => repository.saveIssueComposition(record),
    },
    artifacts: artifactStore,
    jobs: jobStore,
    compose: async (params) =>
      params.request.producer === 'overflow-safe-v1'
        ? composeOverflowSafeResult(params)
        : composeStandardIssueResult(params),
    now: now ? () => new Date(now()) : undefined,
  });
}
