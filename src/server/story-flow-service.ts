import crypto from 'node:crypto';
import { z } from 'zod';
import {
  digestIssueCompositionProposal,
  SCHEMA_VERSION,
  StoryContinuationPlanningResultSchema,
  type IdmlInspectionReport,
  type LockedArticleConstraint,
  type StoryContinuationPlanningResult,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { inspectIdmlBuffer } from '../../packages/idml-core/src/index.ts';
import { planWholeIssue, UNASSIGNED_ARCHETYPE_ID } from '../../packages/issue-planner/src/index.ts';
import { analyzeStoryFlows, planStoryContinuation } from '../../packages/story-flow/src/index.ts';
import {
  createProjectDesignDnaPlanningContext,
  findCrossEraArchetypeViolation,
} from './design-dna-state.ts';
import type { ProjectRepository } from './repository.ts';

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/i);
const idSchema = z.string().min(1).max(256);

export const StoryFlowAnalysisRequestSchema = z.object({
  planId: idSchema,
  articleId: idSchema,
  idmlFileId: idSchema,
  storyId: idSchema,
  expectedPlanVersion: z.number().int().positive(),
  expectedIdmlSha256: sha256Schema,
  expectedArticleSha256: sha256Schema,
  targetDesignEraId: idSchema.optional(),
  expectedDesignDnaBundleSha256: sha256Schema.optional(),
}).strict();

export const StoryFlowContinuationRequestSchema = StoryFlowAnalysisRequestSchema.extend({
  expectedPlanDigest: sha256Schema,
}).strict();

export type StoryFlowAnalysisRequest = z.infer<typeof StoryFlowAnalysisRequestSchema>;
export type StoryFlowContinuationRequest = z.infer<typeof StoryFlowContinuationRequestSchema>;

type WorkspaceSnapshot = NonNullable<ReturnType<ProjectRepository['getWorkspaceSnapshot']>>;

export class StoryFlowServiceError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
    this.name = 'StoryFlowServiceError';
  }
}

const digestBytes = (bytes: Buffer): string =>
  crypto.createHash('sha256').update(bytes).digest('hex');

function refusedResult(
  plan: VersionedIssuePlan,
  sourceIdmlSha256: string,
  code: 'whole-issue-schedule-required' | 'optimizer-infeasible',
  message: string,
): StoryContinuationPlanningResult {
  return StoryContinuationPlanningResultSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    status: 'refused',
    sourcePlanVersion: plan.version,
    sourceIdmlSha256,
    alternatives: [],
    diagnostics: [{ code, message }],
    nativeLayoutVerified: false,
  });
}

function buildLegacySectionDisplayMappings(
  plan: VersionedIssuePlan,
  unsectioned: ReturnType<typeof planWholeIssue>,
): {
  mappings?: Array<{
    sectionId: string;
    sectionLabel: string;
    sectionRole: ReturnType<typeof planWholeIssue>['sections'][number]['sectionRole'];
    orderIndex: number;
  }>;
  reason: string;
} {
  const labelsByRole = new Map<string, string>();
  const orderByRole = new Map<string, number>();
  for (const section of unsectioned.sections) {
    const savedLabels = new Set(
      section.articleIds
        .map((articleId) => plan.articles.find((item) => item.articleId === articleId)?.sectionLabel)
        .filter((label): label is string => Boolean(label)),
    );
    if (savedLabels.size !== 1) {
      return {
        reason: `Section ${section.sectionId} has no single saved editorial label to recompute deterministically.`,
      };
    }
    const label = [...savedLabels][0]!;
    const priorLabel = labelsByRole.get(section.sectionRole);
    if (priorLabel !== undefined && priorLabel !== label) {
      return {
        reason: `The current legacy plan has multiple saved labels for section role ${section.sectionRole}; its schedule cannot be reconstructed deterministically.`,
      };
    }
    labelsByRole.set(section.sectionRole, label);
    const earliestPosition = Math.min(
      ...section.articleIds.map(
        (articleId) =>
          plan.articles.find((item) => item.articleId === articleId)?.position ?? Number.MAX_SAFE_INTEGER,
      ),
    );
    orderByRole.set(section.sectionRole, Math.max(0, earliestPosition - 1));
  }

  const mappings = unsectioned.sections
    .filter(
      (section, index, values) =>
        values.findIndex((candidate) => candidate.sectionRole === section.sectionRole) === index,
    )
    .map((section) => ({
      sectionId: section.sectionId,
      sectionLabel: labelsByRole.get(section.sectionRole)!,
      sectionRole: section.sectionRole,
      orderIndex: orderByRole.get(section.sectionRole)!,
    }));

  return { mappings, reason: '' };
}

function buildLockedArticleConstraints(plan: VersionedIssuePlan): LockedArticleConstraint[] {
  return plan.articles
    .filter((item) => item.locked)
    .map((item) => {
      const primaryArchetypeId = item.archetypeCandidates.find(
        (candidate) => candidate !== UNASSIGNED_ARCHETYPE_ID,
      );
      return {
        articleId: item.articleId,
        lockedPosition: item.position,
        lockedSectionLabel: item.sectionLabel,
        ...(primaryArchetypeId ? { lockedArchetypeId: primaryArchetypeId } : {}),
        ...(item.targetIssueFileId ? { targetIssueFileId: item.targetIssueFileId } : {}),
        ...(item.targetStoryId ? { targetStoryId: item.targetStoryId } : {}),
      };
    });
}

function shouldBypassDnaProviderForPreApprovalPlan(
  plan: VersionedIssuePlan,
  dnaContext: ReturnType<typeof createProjectDesignDnaPlanningContext>,
): boolean {
  if (!dnaContext.bundle) return false;
  const hasApprovedEraArchetypes = dnaContext.bundle.archetypes.some(
    (archetype) =>
      archetype.status === 'approved' &&
      archetype.provenance.reviewLifecycleStatus === 'approved',
  );
  if (hasApprovedEraArchetypes) return false;
  return plan.articles.some((item) =>
    item.archetypeCandidates.some((candidate) => candidate !== UNASSIGNED_ARCHETYPE_ID),
  );
}

function assertPlanEraCompatibility(
  plan: VersionedIssuePlan,
  dnaContext: ReturnType<typeof createProjectDesignDnaPlanningContext>,
): void {
  if (!dnaContext.bundle || !dnaContext.targetDesignEraId) return;
  for (const item of plan.articles) {
    dnaContext.designDnaProvider.assertEraCompatibility(
      dnaContext.targetDesignEraId,
      item.archetypeCandidates,
    );
  }
}

function recomputePlanWithSectionConstraints(
  plan: VersionedIssuePlan,
  baseInput: Parameters<typeof planWholeIssue>[0],
): { result?: ReturnType<typeof planWholeIssue>; reason: string } {
  if (!plan.sectionConstraints?.length) {
    const unsectioned = planWholeIssue(baseInput);
    const legacy = buildLegacySectionDisplayMappings(plan, unsectioned);
    if (!legacy.mappings) return { reason: legacy.reason };
    return { result: planWholeIssue({ ...baseInput, sectionConstraints: legacy.mappings }), reason: '' };
  }

  const sectionIdByArticleId = new Map(
    plan.articles
      .map((item) => [item.articleId, item.sectionId])
      .filter((entry): entry is [string, string] => Boolean(entry[1])),
  );
  const hasOrphanSection = plan.sectionConstraints.some(
    (constraint) => !plan.articles.some((item) => item.sectionId === constraint.sectionId),
  );
  if (hasOrphanSection) {
    return { reason: 'A persisted section constraint has no stable article membership in the current plan.' };
  }
  return {
    result: planWholeIssue({
      ...baseInput,
      sectionConstraints: plan.sectionConstraints,
      sectionIdByArticleId,
    }),
    reason: '',
  };
}

function buildRecomputeWholeIssueInput(
  snapshot: WorkspaceSnapshot,
  plan: VersionedIssuePlan,
  planArticles: WorkspaceSnapshot['articles'],
  reports: Map<string, IdmlInspectionReport>,
  dnaContext: ReturnType<typeof createProjectDesignDnaPlanningContext>,
): Parameters<typeof planWholeIssue>[0] {
  const bypassDnaProvider = shouldBypassDnaProviderForPreApprovalPlan(plan, dnaContext);
  return {
    planId: plan.planId,
    projectId: plan.projectId,
    publicationId: plan.publicationId,
    issueTitle: plan.issueTitle,
    issueNumber: plan.issueNumber,
    targetPageBudget: plan.targetPageBudget,
    articles: planArticles,
    version: plan.version,
    expectedVersion: plan.version,
    existingPlanVersion: plan.version,
    updatedAt: plan.updatedAt,
    isSampleData: plan.isSampleData,
    ...(bypassDnaProvider ? {} : { designDnaProvider: dnaContext.designDnaProvider }),
    targetDesignEraId: dnaContext.targetDesignEraId,
    fallbackArchetypes: snapshot.archetypes,
    knownArticleIds: new Set(snapshot.articles.map((article) => article.articleId)),
    knownArchetypeIds: new Set<string>([
      ...snapshot.archetypes.map((archetype) => archetype.archetypeId),
      ...(dnaContext.bundle?.archetypes.map((archetype) => archetype.archetypeId) ?? []),
    ]),
    inspectedIdmlByFileId: reports,
    lockedArticles: buildLockedArticleConstraints(plan),
    requireAllKnownArticles: false,
  };
}

function formatRecomputeWholeIssueError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('CROSS_ERA_CONTAMINATION_PREVENTED')) {
    return message;
  }
  return 'The current Whole-Issue Planner could not recompute a feasible schedule from validated project data.';
}

export class StoryFlowReviewService {
  constructor(private readonly repository: ProjectRepository) {}

  async analyze(projectId: string, requestInput: unknown) {
    const parsed = StoryFlowAnalysisRequestSchema.safeParse(requestInput);
    if (!parsed.success) throw new StoryFlowServiceError(400, 'STORY_FLOW_REQUEST_INVALID');
    const request = parsed.data;
    const state = await this.resolveCurrentState(projectId, request);
    const flow = analyzeStoryFlows(state.idmlReport).find((c) => c.storyId === request.storyId);
    if (!flow) throw new StoryFlowServiceError(404, 'STORY_FLOW_STORY_NOT_FOUND');
    const binding = state.plan.articles.find((item) => item.articleId === state.article.articleId);
    if (!binding) throw new StoryFlowServiceError(409, 'STORY_FLOW_ARTICLE_NOT_IN_PLAN');
    const planDigest = await digestIssueCompositionProposal(state.plan);

    return {
      projectId,
      planId: state.plan.planId,
      planVersion: state.plan.version,
      planDigest,
      articleId: state.article.articleId,
      articleSha256: state.article.sourceSha256,
      sourceFileId: state.idmlFile.fileId,
      sourceIdmlSha256: state.idmlFile.sha256,
      targetStoryId: request.storyId,
      bindingStatus: binding.bindingStatus,
      bindingMatchesSelection:
        binding.targetIssueFileId === state.idmlFile.fileId && binding.targetStoryId === request.storyId,
      analysis: flow,
    };
  }

  async continuation(projectId: string, requestInput: unknown): Promise<{
    projectId: string;
    planId: string;
    planVersion: number;
    planDigest: string;
    articleId: string;
    articleSha256: string;
    sourceFileId: string;
    sourceIdmlSha256: string;
    targetStoryId: string;
    result: StoryContinuationPlanningResult;
  }> {
    const parsed = StoryFlowContinuationRequestSchema.safeParse(requestInput);
    if (!parsed.success) throw new StoryFlowServiceError(400, 'STORY_FLOW_CONTINUATION_REQUEST_INVALID');
    const request = parsed.data;
    const state = await this.resolveCurrentState(projectId, request);
    const planDigest = await digestIssueCompositionProposal(state.plan);
    if (request.expectedPlanDigest !== planDigest) {
      throw new StoryFlowServiceError(409, 'STORY_FLOW_PLAN_DIGEST_STALE');
    }

    const dnaContext = this.resolveDnaContextOrThrow(state.snapshot, state.plan, request);
    const articles = state.plan.articles.map(
      (item) => state.snapshot.articles.find((candidate) => candidate.articleId === item.articleId)!,
    );
    const schedule = await this.recomputeWholeIssue(
      state.snapshot,
      state.plan,
      articles,
      state.idmlReport,
      dnaContext,
    );

    const result: StoryContinuationPlanningResult = !schedule.result
      ? refusedResult(state.plan, state.idmlFile.sha256, 'whole-issue-schedule-required', schedule.reason)
      : await planStoryContinuation({
          report: state.idmlReport,
          article: state.article,
          expectedArticleSha256: state.article.sourceSha256,
          plan: state.plan,
          expectedPlanDigest: planDigest,
          expectedPlanVersion: state.plan.version,
          expectedSourceIdmlSha256: state.idmlFile.sha256,
          expectedTargetStoryId: request.storyId,
          wholeIssueResult: { ...schedule.result, plan: state.plan },
        });

    return {
      projectId,
      planId: state.plan.planId,
      planVersion: state.plan.version,
      planDigest,
      articleId: state.article.articleId,
      articleSha256: state.article.sourceSha256,
      sourceFileId: state.idmlFile.fileId,
      sourceIdmlSha256: state.idmlFile.sha256,
      targetStoryId: request.storyId,
      result,
    };
  }

  private resolveDnaContextOrThrow(
    snapshot: WorkspaceSnapshot,
    plan: VersionedIssuePlan,
    request: StoryFlowAnalysisRequest,
  ) {
    const requestedEraId =
      request.targetDesignEraId ??
      plan.publicationTemplate?.eraId ??
      snapshot.designDna?.activeEraId;
    const dnaContext = createProjectDesignDnaPlanningContext({
      projectId: plan.projectId,
      publicationName: snapshot.project.publicationTitle,
      state: snapshot.designDna,
      targetDesignEraId: requestedEraId,
      idmlReports: Object.values(snapshot.idmlReports),
    });

    if (
      request.expectedDesignDnaBundleSha256 &&
      dnaContext.designDnaBundleSha256?.toLowerCase() !== request.expectedDesignDnaBundleSha256.toLowerCase()
    ) {
      throw new StoryFlowServiceError(409, 'STORY_FLOW_DESIGN_DNA_BUNDLE_STALE');
    }
    return dnaContext;
  }

  private async resolveVerifiedArticle(
    snapshot: WorkspaceSnapshot,
    projectId: string,
    request: StoryFlowAnalysisRequest,
  ) {
    const article = snapshot.articles.find((candidate) => candidate.articleId === request.articleId);
    if (!article) throw new StoryFlowServiceError(404, 'STORY_FLOW_ARTICLE_NOT_FOUND');
    const articleFile = snapshot.files.find(
      (candidate) => candidate.fileId === article.sourceFileId && candidate.kind === 'docx',
    );
    const articleBytes = articleFile ? this.repository.getFileBuffer(articleFile.fileId) : undefined;
    const isConsistent =
      articleFile &&
      articleBytes &&
      articleFile.projectId === projectId &&
      article.sourceSha256 === articleFile.sha256 &&
      articleBytes.byteLength === articleFile.sizeBytes &&
      digestBytes(articleBytes) === articleFile.sha256 &&
      request.expectedArticleSha256 === articleFile.sha256;
    if (!isConsistent) {
      throw new StoryFlowServiceError(409, 'STORY_FLOW_ARTICLE_SOURCE_STALE');
    }
    return { article, articleFile, articleBytes };
  }

  private async resolveVerifiedIdml(
    snapshot: WorkspaceSnapshot,
    projectId: string,
    request: StoryFlowAnalysisRequest,
  ) {
    const idmlFile = snapshot.files.find(
      (candidate) => candidate.fileId === request.idmlFileId && candidate.kind === 'idml',
    );
    const idmlBytes = idmlFile ? this.repository.getFileBuffer(idmlFile.fileId) : undefined;
    const storedReport = snapshot.idmlReports[request.idmlFileId];
    if (!idmlFile || !idmlBytes || idmlFile.projectId !== projectId || !storedReport) {
      throw new StoryFlowServiceError(404, 'STORY_FLOW_IDML_NOT_FOUND');
    }
    const bytesMatch =
      idmlBytes.byteLength === idmlFile.sizeBytes &&
      digestBytes(idmlBytes) === idmlFile.sha256 &&
      storedReport.fileId === idmlFile.fileId &&
      storedReport.sha256 === idmlFile.sha256 &&
      request.expectedIdmlSha256 === idmlFile.sha256;
    if (!bytesMatch) {
      throw new StoryFlowServiceError(409, 'STORY_FLOW_IDML_SOURCE_STALE');
    }
    let idmlReport: IdmlInspectionReport;
    try {
      idmlReport = await inspectIdmlBuffer(idmlBytes, {
        fileId: idmlFile.fileId,
        fileName: idmlFile.sanitizedName,
        isSampleData: idmlFile.isSampleData,
      });
    } catch {
      throw new StoryFlowServiceError(422, 'STORY_FLOW_IDML_UNSUPPORTED');
    }
    if (idmlReport.sha256 !== idmlFile.sha256 || idmlReport.fileId !== idmlFile.fileId) {
      throw new StoryFlowServiceError(409, 'STORY_FLOW_IDML_REPORT_STALE');
    }
    return { idmlFile, idmlBytes, idmlReport };
  }

  private async resolveCurrentState(projectId: string, request: StoryFlowAnalysisRequest) {
    const snapshot = this.repository.getWorkspaceSnapshot(projectId);
    if (!snapshot) throw new StoryFlowServiceError(404, 'STORY_FLOW_PROJECT_NOT_FOUND');

    const plan = snapshot.issuePlans.find((candidate) => candidate.planId === request.planId);
    if (!plan || plan.projectId !== projectId) throw new StoryFlowServiceError(404, 'STORY_FLOW_PLAN_NOT_FOUND');
    if (plan.version !== request.expectedPlanVersion) {
      throw new StoryFlowServiceError(409, 'STORY_FLOW_PLAN_VERSION_STALE');
    }

    const { article, articleFile, articleBytes } = await this.resolveVerifiedArticle(snapshot, projectId, request);
    const { idmlFile, idmlBytes, idmlReport } = await this.resolveVerifiedIdml(snapshot, projectId, request);

    if (!plan.articles.some((item) => item.articleId === article.articleId)) {
      throw new StoryFlowServiceError(409, 'STORY_FLOW_ARTICLE_NOT_IN_PLAN');
    }
    return { snapshot, plan, article, articleFile, articleBytes, idmlFile, idmlBytes, idmlReport };
  }

  private verifyPlanArticlesForRecompute(
    snapshot: WorkspaceSnapshot,
    plan: VersionedIssuePlan,
    articles: WorkspaceSnapshot['articles'],
  ): { planArticles?: WorkspaceSnapshot['articles']; reason: string } {
    const articleById = new Map(articles.map((article) => [article.articleId, article]));
    const resolved: WorkspaceSnapshot['articles'] = [];
    for (const item of plan.articles) {
      const article = articleById.get(item.articleId);
      if (!article) {
        return { reason: 'One or more current plan articles cannot be resolved from this project.' };
      }
      const source = snapshot.files.find((file) => file.fileId === article.sourceFileId && file.kind === 'docx');
      const bytes = source ? this.repository.getFileBuffer(source.fileId) : undefined;
      const valid =
        source &&
        source.projectId === plan.projectId &&
        bytes &&
        source.sha256 === article.sourceSha256 &&
        bytes.byteLength === source.sizeBytes &&
        digestBytes(bytes) === source.sha256;
      if (!valid) {
        return {
          reason: `The DOCX source for article ${article.articleId} is missing or no longer matches its project record.`,
        };
      }
      resolved.push(article);
    }
    return { planArticles: resolved, reason: '' };
  }

  private async collectPlanIdmlReports(
    snapshot: WorkspaceSnapshot,
    plan: VersionedIssuePlan,
    selectedIdmlReport: IdmlInspectionReport,
  ): Promise<{ reports?: Map<string, IdmlInspectionReport>; reason: string }> {
    const reports = new Map<string, IdmlInspectionReport>();
    for (const item of plan.articles) {
      if (!item.targetIssueFileId || reports.has(item.targetIssueFileId)) continue;
      const file = snapshot.files.find((c) => c.fileId === item.targetIssueFileId && c.kind === 'idml');
      const stored = snapshot.idmlReports[item.targetIssueFileId];
      const bytes = file ? this.repository.getFileBuffer(file.fileId) : undefined;
      const valid =
        file &&
        file.projectId === plan.projectId &&
        stored &&
        bytes &&
        stored.fileId === file.fileId &&
        stored.sha256 === file.sha256 &&
        bytes.byteLength === file.sizeBytes &&
        digestBytes(bytes) === file.sha256;
      if (!valid) {
        return { reason: 'A plan-bound IDML source or its inspection report is no longer current in this project.' };
      }
      if (file.fileId === selectedIdmlReport.fileId) {
        reports.set(file.fileId, selectedIdmlReport);
        continue;
      }
      try {
        const fresh = await inspectIdmlBuffer(bytes, {
          fileId: file.fileId,
          fileName: file.sanitizedName,
          isSampleData: file.isSampleData,
        });
        if (fresh.sha256 !== file.sha256) {
          return { reason: 'A plan-bound IDML report does not match the current source bytes.' };
        }
        reports.set(file.fileId, fresh);
      } catch {
        return { reason: 'A plan-bound IDML source cannot be safely inspected.' };
      }
    }
    return { reports, reason: '' };
  }

  private async recomputeWholeIssue(
    snapshot: WorkspaceSnapshot,
    plan: VersionedIssuePlan,
    articles: WorkspaceSnapshot['articles'],
    selectedIdmlReport: IdmlInspectionReport,
    dnaContext: ReturnType<typeof createProjectDesignDnaPlanningContext>,
  ): Promise<{ result?: ReturnType<typeof planWholeIssue>; reason: string }> {
    if (plan.articles.length === 0 || plan.articles.length > 250) {
      return { reason: 'The current issue plan has no articles or exceeds the bounded schedule recomputation limit.' };
    }
    const verifiedArticles = this.verifyPlanArticlesForRecompute(snapshot, plan, articles);
    if (!verifiedArticles.planArticles) return { reason: verifiedArticles.reason };

    const collectedReports = await this.collectPlanIdmlReports(snapshot, plan, selectedIdmlReport);
    if (!collectedReports.reports) return { reason: collectedReports.reason };

    const crossEraViolation = findCrossEraArchetypeViolation(
      dnaContext.targetDesignEraId,
      plan.articles.flatMap((a) => a.archetypeCandidates),
      dnaContext.allArchetypes,
    );
    if (crossEraViolation) {
      return {
        reason: `CROSS_ERA_CONTAMINATION_PREVENTED: "${crossEraViolation.archetypeId}" arketipi "${crossEraViolation.actualEraId}" dönemine ait; hedef dönem ("${crossEraViolation.targetEraId}") ile karıştırılamaz.`,
      };
    }

    const baseInput = buildRecomputeWholeIssueInput(
      snapshot,
      plan,
      verifiedArticles.planArticles,
      collectedReports.reports,
      dnaContext,
    );

    try {
      assertPlanEraCompatibility(plan, dnaContext);
      return recomputePlanWithSectionConstraints(plan, baseInput);
    } catch (error) {
      return { reason: formatRecomputeWholeIssueError(error) };
    }
  }
}
