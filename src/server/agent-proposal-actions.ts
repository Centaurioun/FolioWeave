import { profileDraft } from './publication-template.ts';
import { prepareReferenceEra } from './reference-era.ts';
import { continuationDraft } from './continuation-draft.ts';
import { prepareImagePlan } from './issue-image-plan.ts';
import { prepareRevision } from './issue-revision.ts';
import type { IssueCompositionService } from './issue-composition-service.ts';
import { prepareBindings, prepareComposition } from './agent-layout.ts';
import {
  VersionedIssuePlanSchema,
  type IssueCompositionRecord,
  type IssueCompositionRecordV2,
  type StructuredArticle,
  type UploadedFileRecord,
} from '../../packages/contracts/src/index.ts';
import type { AgentProposal, ProposalAction, ProposalReceipt } from '../../packages/contracts/src/agent-proposals.ts';
import { estimateHeuristicPageRange, UNASSIGNED_ARCHETYPE_ID, validateIssuePlanProposal } from '../../packages/issue-planner/src/index.ts';
import type { ProjectRepository } from './repository.ts';
import { readInboxSelection } from './agent-inbox-source.ts';
import {
  claimProposal,
  finishProposal,
  fingerprint,
  lifetime,
  loadProposal,
  proposalStatus,
} from './agent-proposal-store.ts';
import { withProjectWriterOperation } from './writer-authority.ts';

export function proposalBaseline(repo: ProjectRepository, action: ProposalAction) {
  if (action.kind === 'create_project') {
    return fingerprint(repo.listProjects().map(p => [p.projectId, p.name, p.publicationTitle]).sort());
  }
  const state = repo.getProjectOverview(action.projectId);
  if (!state || state.project.isSampleData) throw new Error('REAL_PROJECT_REQUIRED');
  return fingerprint({
    project: state.project,
    files: state.files.map(f => [f.fileId, f.sha256, f.status]).sort(),
    plans: state.issuePlans.map(p => [p.planId, p.version]).sort(),
  });
}

function isUsableFileStatus(status: UploadedFileRecord['status']): boolean {
  return status === 'parsed' || status === 'partially-parsed';
}

function isValidIssueManuscriptFile(
  file: UploadedFileRecord | undefined,
  projectId: string,
  sourceSha256: string,
): file is UploadedFileRecord {
  if (!file || file.isSampleData) return false;
  if (file.projectId !== projectId) return false;
  if (file.kind !== 'docx') return false;
  if (!isUsableFileStatus(file.status)) return false;
  return file.sha256 === sourceSha256;
}

function isValidIssueManuscriptArticle(
  article: StructuredArticle | undefined,
  sha256: string,
): article is StructuredArticle {
  if (!article || article.isSampleData) return false;
  return article.sourceSha256 === sha256;
}

function resolveValidatedManuscript(
  repo: ProjectRepository,
  projectId: string,
  item: Extract<ProposalAction, { kind: 'create_issue' }>['manuscripts'][number],
  seen: Set<string>,
): { file: UploadedFileRecord; article: StructuredArticle } {
  const file = repo.getFile(item.fileId);
  const article = repo.getArticleByFileId(item.fileId);
  if (!isValidIssueManuscriptFile(file, projectId, item.sourceSha256)) {
    throw new Error('INVALID_ISSUE_SOURCE');
  }
  if (!isValidIssueManuscriptArticle(article, file.sha256) || seen.has(file.sha256)) {
    throw new Error('INVALID_ISSUE_SOURCE');
  }
  seen.add(file.sha256);
  return { file, article };
}

export function buildIssueDraft(repo: ProjectRepository, action: Extract<ProposalAction, { kind: 'create_issue' }>) {
  const seen = new Set<string>();
  const titles: string[] = [];
  const articles = action.manuscripts.map((item, index) => {
    const { file, article } = resolveValidatedManuscript(repo, action.projectId, item, seen);
    titles.push(file.sanitizedName.slice(0, 160));
    return {
      articleId: article.articleId,
      position: index + 1,
      sectionLabel: item.section,
      archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
      estimatedPages: estimateHeuristicPageRange(article),
      bindingStatus: 'unassigned' as const,
      locked: false,
      reviewRequired: true,
    };
  });
  const plan = VersionedIssuePlanSchema.parse({
    schemaVersion: '1.0.0',
    planId: 'plan-' + fingerprint([action.projectId, action.issueNumber]).slice(0, 24),
    projectId: action.projectId,
    publicationId: 'pub-' + action.projectId,
    issueNumber: action.issueNumber,
    issueTitle: action.issueTitle,
    targetPageBudget: action.targetPageBudget,
    version: 1,
    updatedAt: new Date().toISOString(),
    status: 'proposed',
    articles,
    createdBy: 'user-or-ai-proposal',
    nativeLayoutVerified: false,
    isSampleData: false,
  });
  validateIssuePlanProposal(plan, repo.getValidationContextForProject(action.projectId));
  return {
    plan,
    titles,
    minPages: articles.reduce((sum, item) => sum + item.estimatedPages.min, 0),
    maxPages: articles.reduce((sum, item) => sum + item.estimatedPages.max, 0),
  };
}

export type ArchiveSource = (projectId: string, file: UploadedFileRecord, bytes: Buffer) =>
  Promise<{ artifactStorage: { status: 'stored' | 'failed' } }>;

interface ProposalExecutionContext {
  repo: ProjectRepository;
  root: string;
  inbox: string | undefined;
  archive: ArchiveSource;
  requestId: string;
  proposal: AgentProposal;
  composition: IssueCompositionService;
  actorId?: string;
}

function isProposalExpired(proposal: AgentProposal): boolean {
  return Date.now() >= proposal.created + lifetime;
}

function isDigestOrProposalStale(
  ctx: ProposalExecutionContext,
  actualDigest: string,
  expectedDigest: string,
): boolean {
  return actualDigest !== expectedDigest || isProposalExpired(ctx.proposal);
}

function isAsyncActionStale(
  ctx: ProposalExecutionContext,
  action: ProposalAction,
  actualDigest: string,
  expectedDigest: string,
): boolean {
  if (actualDigest !== expectedDigest) return true;
  if (proposalBaseline(ctx.repo, action) !== ctx.proposal.before) return true;
  return isProposalExpired(ctx.proposal);
}

function applyCreateProjectAction(
  ctx: ProposalExecutionContext,
  action: Extract<ProposalAction, { kind: 'create_project' }>,
): ProposalReceipt {
  const duplicate = ctx.repo.listProjects().some(
    (p) => p.name === action.name && p.publicationTitle === action.publicationTitle,
  );
  if (duplicate) return { requestId: ctx.requestId, state: 'stale' };
  const project = ctx.repo.createProject({ name: action.name, publicationTitle: action.publicationTitle });
  return { requestId: ctx.requestId, state: 'applied', projectId: project.projectId };
}

function applyProfileTemplateAction(
  ctx: ProposalExecutionContext,
  action: Extract<ProposalAction, { kind: 'profile_template' }>,
): ProposalReceipt {
  const draft = profileDraft(ctx.repo, action);
  if (isDigestOrProposalStale(ctx, draft.digest, action.digest)) {
    return { requestId: ctx.requestId, state: 'stale' };
  }
  ctx.repo.saveIssuePlan(draft.plan);
  return {
    requestId: ctx.requestId,
    projectId: action.projectId,
    state: 'applied',
    planId: draft.plan.planId,
    planVersion: 1,
    nativeLayoutVerified: false,
    overset: 'not-measured',
    needsReview: draft.matched,
  };
}

function applyReferenceEraAction(
  ctx: ProposalExecutionContext,
  action: Extract<ProposalAction, { kind: 'reference_era' }>,
): ProposalReceipt {
  const selection = prepareReferenceEra(ctx.repo, action);
  if (isDigestOrProposalStale(ctx, selection.digest, action.digest)) {
    return { requestId: ctx.requestId, state: 'stale' };
  }
  const { designDna } = ctx.repo.extractDesignDna(action.projectId, {
    eraId: selection.eraId,
    eraLabel: action.label,
    selectedReferences: action.references,
    expectedStateVersion: action.expectedStateVersion,
  });
  return {
    requestId: ctx.requestId,
    projectId: action.projectId,
    state: 'applied',
    eraId: designDna.activeEraId,
    designVersion: designDna.stateVersion,
  };
}

function applyContinuationOrImagePlanAction(
  ctx: ProposalExecutionContext,
  action: Extract<ProposalAction, { kind: 'continuation_draft' | 'plan_images' }>,
): ProposalReceipt {
  const prepared = action.kind === 'continuation_draft'
    ? continuationDraft(ctx.repo, action)
    : prepareImagePlan(ctx.repo, action);
  if (isDigestOrProposalStale(ctx, prepared.digest, action.digest)) {
    return { requestId: ctx.requestId, state: 'stale' };
  }
  ctx.repo.saveIssuePlan(prepared.plan);
  return {
    requestId: ctx.requestId,
    projectId: action.projectId,
    state: 'applied',
    planId: prepared.plan.planId,
    planVersion: action.kind === 'continuation_draft' ? 1 : prepared.plan.version,
    nativeLayoutVerified: false,
  };
}

async function applyReviseIssueAction(
  ctx: ProposalExecutionContext,
  action: Extract<ProposalAction, { kind: 'revise_issue' }>,
): Promise<ProposalReceipt> {
  const { plan, digest } = await prepareRevision(ctx.repo, action);
  if (isAsyncActionStale(ctx, action, digest, action.digest) || ctx.repo.getIssuePlan(plan.planId)) {
    return { requestId: ctx.requestId, state: 'stale' };
  }
  ctx.repo.saveIssuePlan(plan);
  return {
    requestId: ctx.requestId,
    projectId: action.projectId,
    state: 'applied',
    planId: plan.planId,
    planVersion: plan.version,
    nativeLayoutVerified: false,
    overset: 'not-measured',
  };
}

function hasCompletedCompositionArtifacts(
  record: IssueCompositionRecord,
): record is IssueCompositionRecordV2 {
  if (!('lifecycleStatus' in record) || record.lifecycleStatus !== 'completed') return false;
  if (!record.derivativeSha256) return false;
  if (!record.derivativeArtifactId) return false;
  return Boolean(record.qcArtifactId);
}

function matchesCompositionAction(
  record: IssueCompositionRecordV2,
  action: Extract<ProposalAction, { kind: 'compose_idml' }>,
): boolean {
  if (record.requestDigest !== action.digest || record.projectId !== action.projectId) return false;
  if (record.planId !== action.planId || record.planVersion !== action.expectedVersion) return false;
  return record.idmlSourceSha256 === action.layoutSha256;
}

function isVerifiedCompletedComposition(
  record: IssueCompositionRecord,
  action: Extract<ProposalAction, { kind: 'compose_idml' }>,
): boolean {
  return hasCompletedCompositionArtifacts(record) && matchesCompositionAction(record, action);
}

async function applyComposeIdmlAction(
  ctx: ProposalExecutionContext,
  action: Extract<ProposalAction, { kind: 'compose_idml' }>,
): Promise<ProposalReceipt> {
  const prepared = await prepareComposition(ctx.repo, action, ctx.proposal.requestKey);
  if (isAsyncActionStale(ctx, action, prepared.digest, action.digest)) {
    return { requestId: ctx.requestId, state: 'stale' };
  }

  const record = await ctx.composition.compose(prepared.request, prepared.transfers);
  await ctx.composition.verifyCompletedRecord(record);
  if (!isVerifiedCompletedComposition(record, action)) {
    return { requestId: ctx.requestId, state: 'uncertain' };
  }
  return {
    requestId: ctx.requestId,
    projectId: action.projectId,
    state: 'applied',
    planId: record.planId,
    planVersion: record.planVersion,
    compositionId: record.compositionId,
    derivativeSha256: record.derivativeSha256,
    nativeLayoutVerified: false,
    overset: 'not-measured',
  };
}

function applyCreateIssueAction(
  ctx: ProposalExecutionContext,
  action: Extract<ProposalAction, { kind: 'create_issue' }>,
): ProposalReceipt {
  const { plan } = buildIssueDraft(ctx.repo, action);
  const duplicateNumber = ctx.repo.getProjectOverview(action.projectId)?.issuePlans.some(
    (p) => p.issueNumber === action.issueNumber,
  );
  if (ctx.repo.getIssuePlan(plan.planId) || duplicateNumber) {
    return { requestId: ctx.requestId, state: 'stale' };
  }
  ctx.repo.saveIssuePlan(plan);
  return { requestId: ctx.requestId, state: 'applied', projectId: action.projectId, planId: plan.planId };
}

interface InboxIngestProgress {
  stored: number;
  duplicates: number;
  needsReview: number;
  expected: string;
}

type ImportFilesAction = Extract<ProposalAction, { kind: 'import_files' }>;
type ImportFileEntry = ImportFilesAction['files'][number];

function buildIngestReceipt(
  ctx: ProposalExecutionContext,
  action: ImportFilesAction,
  state: ProposalReceipt['state'],
  progress: InboxIngestProgress,
): ProposalReceipt {
  return {
    requestId: ctx.requestId,
    projectId: action.projectId,
    state,
    stored: progress.stored,
    duplicates: progress.duplicates,
    needsReview: progress.needsReview,
  };
}

function hasInboxSourceDrifted(
  ctx: ProposalExecutionContext,
  action: ImportFilesAction,
  entry: ImportFileEntry,
  read: { bytes: Buffer; sha256: string; expected: string },
): boolean {
  if (read.sha256 !== entry.sha256 || read.bytes.length !== entry.sizeBytes) return true;
  if (isProposalExpired(ctx.proposal)) return true;
  return proposalBaseline(ctx.repo, action) !== read.expected;
}

function hasUsableProjectFile(repo: ProjectRepository, projectId: string, sha256: string): boolean {
  const files = repo.getProjectOverview(projectId)?.files ?? [];
  return files.some((file) => file.sha256 === sha256 && isUsableFileStatus(file.status));
}

async function storeAndArchiveInboxFile(
  ctx: ProposalExecutionContext,
  action: ImportFilesAction,
  input: { entry: ImportFileEntry; bytes: Buffer; sha256: string },
  progress: InboxIngestProgress,
): Promise<ProposalReceipt | null> {
  const { file } = await ctx.repo.ingestBuffer(action.projectId, input.entry.name, input.bytes, false);
  if (file.sha256 !== input.sha256 || file.projectId !== action.projectId) {
    throw new Error('SOURCE_CHANGED');
  }
  if (file.status !== 'parsed') progress.needsReview++;
  if (!isUsableFileStatus(file.status)) {
    return buildIngestReceipt(ctx, action, 'partial', progress);
  }
  progress.stored++;
  progress.expected = proposalBaseline(ctx.repo, action);
  const archived = await ctx.archive(action.projectId, file, input.bytes);
  if (archived.artifactStorage.status !== 'stored') {
    return buildIngestReceipt(ctx, action, 'partial', progress);
  }
  return null;
}

async function ingestSingleInboxEntry(
  ctx: ProposalExecutionContext,
  action: ImportFilesAction,
  entry: ImportFileEntry,
  progress: InboxIngestProgress,
): Promise<ProposalReceipt | null> {
  const { bytes, sha256 } = await readInboxSelection(ctx.inbox!, ctx.root, entry.name, entry.reference, entry.folders);
  if (hasInboxSourceDrifted(ctx, action, entry, { bytes, sha256, expected: progress.expected })) {
    return buildIngestReceipt(ctx, action, progress.stored ? 'partial' : 'stale', progress);
  }
  if (hasUsableProjectFile(ctx.repo, action.projectId, sha256)) {
    progress.duplicates++;
    return null;
  }
  return storeAndArchiveInboxFile(ctx, action, { entry, bytes, sha256 }, progress);
}

async function applyInboxIngestAction(
  ctx: ProposalExecutionContext,
  action: ImportFilesAction,
): Promise<ProposalReceipt> {
  if (!ctx.inbox) return { requestId: ctx.requestId, state: 'stale' };
  const progress: InboxIngestProgress = {
    stored: 0,
    duplicates: 0,
    needsReview: 0,
    expected: ctx.proposal.before,
  };
  for (const entry of action.files) {
    try {
      const earlyReceipt = await ingestSingleInboxEntry(ctx, action, entry, progress);
      if (earlyReceipt) return earlyReceipt;
    } catch {
      return buildIngestReceipt(ctx, action, 'uncertain', progress);
    }
  }
  return buildIngestReceipt(ctx, action, 'applied', progress);
}

function applyBindStoriesAction(
  ctx: ProposalExecutionContext,
  action: Extract<ProposalAction, { kind: 'bind_stories' }>,
): ProposalReceipt {
  const { plan } = prepareBindings(ctx.repo, action, true);
  ctx.repo.saveIssuePlan(plan);
  return {
    requestId: ctx.requestId,
    projectId: action.projectId,
    state: 'applied',
    planId: plan.planId,
    planVersion: plan.version,
  };
}

type LayoutOrIngestAction = Extract<
  ProposalAction,
  { kind: 'bind_stories' | 'compose_idml' | 'create_issue' | 'import_files' | 'advance_native_stage' }
>;

async function applyAdvanceNativeStageAction(
  ctx: ProposalExecutionContext,
  action: Extract<ProposalAction, { kind: 'advance_native_stage' }>,
): Promise<ProposalReceipt> {
  const { advanceNativeStage } = await import('./production/neon106/native-stage-executor.ts');
  const result = await advanceNativeStage(
    ctx.root,
    ctx.repo,
    { projectId: action.projectId, runRef: action.runRef },
    {
      stage: action.stage,
      expectedDigest: action.expectedDigest,
      allowLaunch: action.allowLaunch,
      nativeDocumentId: action.nativeDocumentId,
      nativeDocumentPath: action.nativeDocumentPath,
      minimumPpi: action.minimumPpi,
      retouchedLayoutFileId: action.retouchedLayoutFileId,
      retouchedLayoutSha256: action.retouchedLayoutSha256,
      actorId: ctx.actorId,
    },
  );
  return {
    requestId: ctx.requestId,
    state: 'applied',
    projectId: action.projectId,
    stage: result.stage,
    ...(result.record.executionRunId ? { executionRunId: result.record.executionRunId } : {}),
    ...(result.record.jobId ? { jobId: result.record.jobId } : {}),
  };
}

function dispatchLayoutOrIngestAction(
  ctx: ProposalExecutionContext,
  action: LayoutOrIngestAction,
): Promise<ProposalReceipt> | ProposalReceipt {
  switch (action.kind) {
    case 'bind_stories':
      return applyBindStoriesAction(ctx, action);
    case 'compose_idml':
      return applyComposeIdmlAction(ctx, action);
    case 'create_issue':
      return applyCreateIssueAction(ctx, action);
    case 'import_files':
      return applyInboxIngestAction(ctx, action);
    case 'advance_native_stage':
      return applyAdvanceNativeStageAction(ctx, action);
  }
}

function dispatchProjectProposalAction(
  ctx: ProposalExecutionContext,
  action: Exclude<ProposalAction, { kind: 'create_project' }>,
): Promise<ProposalReceipt> | ProposalReceipt {
  switch (action.kind) {
    case 'profile_template':
      return applyProfileTemplateAction(ctx, action);
    case 'reference_era':
      return applyReferenceEraAction(ctx, action);
    case 'continuation_draft':
    case 'plan_images':
      return applyContinuationOrImagePlanAction(ctx, action);
    case 'revise_issue':
      return applyReviseIssueAction(ctx, action);
    default:
      return dispatchLayoutOrIngestAction(ctx, action);
  }
}

function isOutsideProposalWindow(proposal: AgentProposal, now: number): boolean {
  return now < proposal.created || now >= proposal.created + lifetime;
}

export async function applyProposal(
  repo: ProjectRepository,
  root: string,
  inbox: string | undefined,
  archive: ArchiveSource,
  requestId: string,
  proposal: AgentProposal,
  composition: IssueCompositionService,
  actorId?: string,
): Promise<ProposalReceipt> {
  const { action, before } = proposal;
  if (isOutsideProposalWindow(proposal, Date.now())) {
    return { requestId, state: 'stale' };
  }
  if (proposalBaseline(repo, action) !== before) {
    return { requestId, state: 'stale' };
  }
  const ctx: ProposalExecutionContext = { repo, root, inbox, archive, requestId, proposal, composition, actorId };
  if (action.kind === 'create_project') {
    return applyCreateProjectAction(ctx, action);
  }
  return await dispatchProjectProposalAction(ctx, action);
}

const AUTO_DRAFT_ACTION_KINDS = new Set<ProposalAction['kind']>([
  'create_project',
  'import_files',
  'reference_era',
  'create_issue',
  'profile_template',
  'continuation_draft',
  'bind_stories',
  'plan_images',
  'revise_issue',
  'compose_idml',
]);

export function canAutoApplyProposalAction(action: ProposalAction): boolean {
  return AUTO_DRAFT_ACTION_KINDS.has(action.kind);
}

export interface AutomaticProposalExecutionInput {
  repo: ProjectRepository;
  root: string;
  inbox: string | undefined;
  archive: ArchiveSource;
  composition: IssueCompositionService;
  requestId: string;
  actorId?: string;
  decision?: string;
  retireStale?: boolean;
}

/**
 * Safely executes one pending automatic draft proposal under the workspace
 * single-writer lease. Already-settled (`applied`, `declined`, `stale`, etc.)
 * and interrupted (`claimed_or_uncertain`) requests are never re-applied.
 */
export async function applyAutomaticProposal(
  input: AutomaticProposalExecutionInput,
): Promise<ProposalReceipt | { requestId: string; state: 'pending' | 'expired' | 'claimed_or_uncertain' }> {
  return withProjectWriterOperation(input.repo, async () => {
    const currentStatus = await proposalStatus(input.root, input.requestId);
    if (currentStatus.state !== 'pending') {
      return currentStatus as ProposalReceipt | { requestId: string; state: 'expired' | 'claimed_or_uncertain' };
    }
    const loaded = await loadProposal(input.root, input.requestId);
    // A mode switch or UUID replay cannot turn a manual review into a draft grant.
    if (loaded.manualOnly) return currentStatus;
    if (input.retireStale) {
      return finishProposal(input.root, { requestId: input.requestId, state: 'stale' });
    }
    if (!canAutoApplyProposalAction(loaded.action)) {
      return currentStatus as ProposalReceipt | { requestId: string; state: 'expired' | 'claimed_or_uncertain' };
    }
    const actorId = input.actorId ?? 'local-automation';
    const decision = input.decision ?? 'apply-local-draft';
    const claimed = await claimProposal(input.root, input.requestId, actorId, decision);
    let receipt: ProposalReceipt;
    try {
      receipt = await applyProposal(
        input.repo,
        input.root,
        input.inbox,
        input.archive,
        input.requestId,
        claimed,
        input.composition,
      );
    } catch {
      receipt = { requestId: input.requestId, state: 'uncertain' };
    }
    return finishProposal(input.root, receipt);
  });
}
