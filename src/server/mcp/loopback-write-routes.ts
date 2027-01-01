import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import {
  BindingDraft,
  CompositionDraft,
  ImagePlanDraft,
  IssueDraft,
  LayoutSelection,
  ProfileTemplate,
  ProjectDraft,
  ProposalHash,
  ProposalId,
  ReferenceEraDraft,
  RevisionDraft,
  type ProposalAction,
} from '../../../packages/contracts/src/agent-proposals.ts';
import { buildIssueDraft, proposalBaseline } from '../agent-proposal-actions.ts';
import { enqueueProposal, fingerprint, loadProposal, localDraftWriterRunning, proposalStatus } from '../agent-proposal-store.ts';
import { prepareBindings, prepareComposition } from '../agent-layout.ts';
import { continuationDraft } from '../continuation-draft.ts';
import { prepareImagePlan } from '../issue-image-plan.ts';
import { prepareRevision } from '../issue-revision.ts';
import {
  countRawHeaderOccurrences,
  generateLocalApiToken,
  isValidLocalApiToken,
  isWellFormedLocalApiToken,
} from '../local-api-token.ts';
import {
  AutomaticStyles,
  ImageBatch,
  OrderedLayout,
  imageBatch,
  orderedLayout,
  styleDraft,
} from '../production/drafts.ts';
import { IssueError } from '../production/issue.ts';
import { RUN_STEPS } from '../production/neon106/run-storage.ts';
import { revisionReuse } from '../production/revision-reuse.ts';
import {
  advanceNativeStage,
  nextRunStep,
  previewAdjustment,
  Recipe,
  RunAdjustment,
  RunSelection,
  saveRecipe,
} from '../production/run.ts';
import { profileDraft } from '../publication-template.ts';
import { prepareReferenceEra } from '../reference-era.ts';
import type { ProjectRepository } from '../repository.ts';
import { strictJsonPreflightMiddleware } from '../strict-json-preflight.ts';
import {
  PROPOSAL_SESSION_TOKEN_HEADER_LOWER,
  PROPOSAL_WRITE_TOOLS,
  RECIPE_WRITE_TOOLS,
  type ProposalWriteToolName,
  type RecipeWriteToolName,
} from './loopback-write-client.ts';
import { nativeStageReply, sessionRunView } from './production-responses.ts';
import {
  ExportPublicationProfile,
  ImportPublicationProfile,
  exportPublicationProfile,
  importPublicationProfile,
} from '../production/portable-profile.ts';
import { NativeRunControls } from './neon106/native-stage-input.ts';
import {
  ADVANCE_NATIVE_STAGE_SCHEMA,
  PACKAGE_NATIVE_DRAFT_SCHEMA,
  RECONCILE_FAILED_NATIVE_DRAFT_SCHEMA,
} from './neon106/native-stage-tools.ts';
import { reconcileFailedNativeDraft } from '../production/neon106/native-stage-recovery.ts';
import { packageNativeDraft } from '../production/package-native-draft.ts';
import {
  buildImportedIssueSummary,
  ImportedIssueSchema,
  runControlledIssueLoop,
  validateImportedImageDispositions,
} from './neon106/production-runs-helpers.ts';

const MAX_LOOPBACK_WRITE_BODY_BYTES = 256 * 1024;
const RequestKeySchema = z.string().uuid();
const SHA_SCHEMA = z.string().regex(/^[a-f0-9]{64}$/);
const ACCEPTANCE = { requestKey: RequestKeySchema, expectedDigest: ProposalHash };

const InboxImportPayloadSchema = z.object({
  requestKey: RequestKeySchema,
  projectId: ProposalId,
  files: z.array(z.object({
    reference: SHA_SCHEMA,
    sha256: SHA_SCHEMA,
    name: z.string().min(1).max(255),
    folders: z.array(z.string().min(1).max(128)).max(8).optional(),
    sizeBytes: z.number().int().positive(),
  }).strict()).min(1).max(40),
}).strict();

const ControlledIssueSchema = RunSelection.extend({
  ...NativeRunControls.shape,
  expectedFirstDigest: ProposalHash.optional(),
  allowedStages: z.array(z.enum(RUN_STEPS)).min(1).max(RUN_STEPS.length),
  waitSeconds: z.number().int().min(0).max(40).default(0),
  maxProposals: z.number().int().positive().max(RUN_STEPS.length).default(1),
});

const importedRecipeOptions = Recipe.omit({ source: true, intake: true, parentRunRef: true }).strip();

const StartImportedIssueSchema = ImportedIssueSchema.extend({
  ...importedRecipeOptions.shape,
  expectedDigest: ProposalHash,
  deferredImages: z.array(z.object({
    sourceSha256: ProposalHash,
    reason: z.enum(['reference-only', 'alternate', 'not-for-this-issue']),
  }).strict()).max(400).default([]),
});

const PROPOSAL_ENVELOPE_SCHEMA = z.object({
  tool: z.enum(PROPOSAL_WRITE_TOOLS),
  payload: z.record(z.string(), z.unknown()),
  manualOnly: z.boolean().optional(),
}).strict();

const RECIPE_ENVELOPE_SCHEMA = z.object({
  tool: z.enum(RECIPE_WRITE_TOOLS),
  payload: z.record(z.string(), z.unknown()),
}).strict();

const COMPOSITION_PROPOSAL_ERRORS = new Set([
  'WORD_TEMPLATE_TRANSFER_REQUIRES_MANUAL_REVIEW', 'CONFIRMED_BINDING_REQUIRED',
  'UNSAFE_BINDING', 'SOURCE_PROJECTION_REQUIRES_REVIEW', 'STYLE_MAPPING_REQUIRED',
  'STYLE_TARGET_UNAVAILABLE', 'COMPOSITION_CAPABILITY_DISABLED',
  'COMPOSITION_DOCX_FIDELITY_UNSUPPORTED', 'COMPOSITION_TRACKED_REVISIONS_UNSUPPORTED',
  'COMPOSITION_CHARACTER_STYLE_MAPPING_REQUIRED', 'UNUSED_STYLE_MAPPING',
]);

const REVISION_ERRORS = new Set([
  'REVISION_ALREADY_EXISTS', 'POSITION_UNAVAILABLE', 'REVISION_LOCKED',
  'REVISION_SOURCE_UNAVAILABLE', 'REVISION_BASE_UNAVAILABLE', 'REPEATED_POSITION',
]);

const IMAGE_PLAN_ERRORS = new Set([
  'PLAN_NOT_EDITABLE', 'IMAGE_PLAN_LOCKED', 'IMAGE_TARGET_UNAVAILABLE',
  'INVALID_IMAGE_SELECTION', 'IMAGE_UNAVAILABLE', 'IMAGE_CHANGED',
  'IMAGE_SIGNATURE_UNAVAILABLE', 'UNKNOWN_IMAGE_ASSIGNMENT', 'UNCHANGED_IMAGE_ASSIGNMENT',
]);

const PROFILE_ERRORS = new Set([
  'PROFILE_CHANGED', 'PROFILE_REFERENCE_CHANGED', 'PROFILE_FILE_CHANGED',
  'SELECT_REFERENCE_SET', 'REFERENCE_MISSING', 'UNSAFE_PROFILE_INBOX',
]);

export interface RegisterMcpLoopbackWriteRoutesOptions {
  app: Express;
  repository: ProjectRepository;
  dataRoot: string;
  inboxDir?: string;
  automaticLocal?: boolean;
  agentProposalsEnabled: boolean;
  proposalSessionToken: string | undefined;
  isStandardLoopbackApiRequest: (req: Request) => boolean;
}

export interface AgentProposalSessionConfigInput {
  explicitEnabled?: boolean;
  explicitToken?: string;
  readOnly: boolean;
  localPairingEnabled: boolean;
  automaticLocal?: boolean;
}

export interface AgentProposalSessionConfig {
  agentProposalsEnabled: boolean;
  proposalSessionToken: string | undefined;
}

interface ProposalExecutionContext {
  payload: Record<string, unknown>;
  root: string;
  inboxDir?: string;
  automaticLocal?: boolean;
  repo: ProjectRepository;
  activeRuns: Set<string>;
  signal: AbortSignal;
  manualOnly: boolean;
}

interface RecipeExecutionContext {
  payload: Record<string, unknown>;
  root: string;
  repo: ProjectRepository;
}

type ProposalToolHandler = (ctx: ProposalExecutionContext) => Promise<unknown>;
type RecipeToolHandler = (ctx: RecipeExecutionContext) => Promise<unknown>;

class LoopbackDomainError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status = 422) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export function isMcpProposalWriteRoute(req: Request): boolean {
  if (req.method !== 'POST') return false;
  const lowerPath = req.path.toLowerCase();
  return lowerPath === '/api/mcp/proposals' || lowerPath === '/api/mcp/recipes';
}

function isAgentProposalsEnvEnabled(
  readOnly: boolean,
  localPairingEnabled: boolean,
  automaticLocal?: boolean,
): boolean {
  if (readOnly || !localPairingEnabled) return false;
  return automaticLocal
    ? process.env.FOLIOWEAVE_AGENT_PROPOSALS !== '0'
    : process.env.FOLIOWEAVE_AGENT_PROPOSALS === '1';
}

export function resolveAgentProposalSessionConfig(
  input: AgentProposalSessionConfigInput,
): AgentProposalSessionConfig {
  const agentProposalsEnabled = input.explicitEnabled
    ?? isAgentProposalsEnvEnabled(input.readOnly, input.localPairingEnabled, input.automaticLocal);
  if (!agentProposalsEnabled) {
    return { agentProposalsEnabled: false, proposalSessionToken: undefined };
  }
  const proposalSessionToken = input.explicitToken ?? generateLocalApiToken();
  if (!isWellFormedLocalApiToken(proposalSessionToken)) {
    throw new Error('proposalSessionToken must be a high-entropy URL-safe capability token');
  }
  return { agentProposalsEnabled: true, proposalSessionToken };
}

function isIpv4LoopbackSocket(req: Request): boolean {
  const remote = req.socket?.remoteAddress;
  return remote === '127.0.0.1' || remote === '::ffff:127.0.0.1';
}

function hasValidProposalToken(req: Request, expectedToken: string): boolean {
  if (countRawHeaderOccurrences(req.rawHeaders, PROPOSAL_SESSION_TOKEN_HEADER_LOWER) !== 1) {
    return false;
  }
  return isValidLocalApiToken(req.headers[PROPOSAL_SESSION_TOKEN_HEADER_LOWER], expectedToken);
}

function isWithinLoopbackBodyLimit(req: Request): boolean {
  const rawBody = (req as Request & { rawBodyText?: string }).rawBodyText ?? '';
  return Buffer.byteLength(rawBody, 'utf8') <= MAX_LOOPBACK_WRITE_BODY_BYTES;
}

function verifyLoopbackWriteGate(
  req: Request,
  res: Response,
  options: RegisterMcpLoopbackWriteRoutesOptions,
): boolean {
  res.setHeader('Cache-Control', 'no-store');
  const expectedToken = options.proposalSessionToken;
  if (!options.agentProposalsEnabled || !isWellFormedLocalApiToken(expectedToken)) {
    res.status(403).json({ ok: false, code: 'AGENT_PROPOSALS_DISABLED' });
    return false;
  }
  if (!options.isStandardLoopbackApiRequest(req) || !isIpv4LoopbackSocket(req)) {
    res.status(403).json({ ok: false, code: 'LOOPBACK_REQUIRED' });
    return false;
  }
  if (!hasValidProposalToken(req, expectedToken)) {
    res.status(401).json({ ok: false, code: 'PROPOSAL_SESSION_UNAUTHORIZED' });
    return false;
  }
  if (!isWithinLoopbackBodyLimit(req)) {
    res.status(413).json({ ok: false, code: 'API_REQUEST_TOO_LARGE' });
    return false;
  }
  return true;
}

function extractErrorCode(error: unknown, splitPrefix: boolean): string {
  if (!(error instanceof Error)) return '';
  return splitPrefix ? error.message.split(':')[0] : error.message;
}

function mapAllowlistedError(
  error: unknown,
  allowed: ReadonlySet<string>,
  fallback: string,
  splitPrefix = false,
): never {
  if (error instanceof LoopbackDomainError) throw error;
  if (error instanceof IssueError) throw new LoopbackDomainError(error.message, 422);
  const code = extractErrorCode(error, splitPrefix);
  throw new LoopbackDomainError(allowed.has(code) ? code : fallback, 422);
}

async function awaitAutomaticDraftReceipt(
  root: string,
  initialReceipt: Awaited<ReturnType<typeof enqueueProposal>>,
) {
  let receipt = initialReceipt;
  for (let attempt = 0; attempt < 20 && (receipt.state === 'pending' || receipt.state === 'claimed_or_uncertain'); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    receipt = await proposalStatus(root, receipt.requestId);
  }
  return receipt;
}

async function submitValidatedProposal(
  root: string,
  repo: ProjectRepository,
  key: string,
  action: ProposalAction,
  manualOnly = false,
) {
  const before = proposalBaseline(repo, action);
  const draft = action.kind === 'create_issue' ? buildIssueDraft(repo, action) : null;
  const initialReceipt = await enqueueProposal(root, {
    version: 1,
    created: Date.now(),
    requestKey: key,
    before,
    action,
    manualOnly: manualOnly ? true : undefined,
  });
  const storedManualOnly = (await loadProposal(root, initialReceipt.requestId)).manualOnly === true;
  const automatic = !manualOnly && !storedManualOnly && initialReceipt.state === 'pending' && await localDraftWriterRunning(root);
  const receipt = automatic ? await awaitAutomaticDraftReceipt(root, initialReceipt) : initialReceipt;
  return {
    ...receipt,
    ...(receipt.state === 'pending' ? { requiresPairedEditor: !automatic, expiresInMinutesAtCreation: 15 } : {}),
    ...(draft ? { minPages: draft.minPages, maxPages: draft.maxPages, fit: 'heuristic-unmeasured' } : {}),
  };
}

function parseOrThrow<T>(
  schema: z.ZodType<T>,
  payload: Record<string, unknown>,
  code = 'INVALID_PROPOSAL_PAYLOAD',
): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new LoopbackDomainError(code, 400);
  return parsed.data;
}

async function handleProposeProject(ctx: ProposalExecutionContext): Promise<unknown> {
  const { requestKey: key, ...draft } = parseOrThrow(ProjectDraft.extend({ requestKey: RequestKeySchema }), ctx.payload);
  return submitValidatedProposal(ctx.root, ctx.repo, key, { kind: 'create_project', ...draft }, ctx.manualOnly);
}

async function handleProposeIssue(ctx: ProposalExecutionContext): Promise<unknown> {
  const { requestKey: key, ...draft } = parseOrThrow(IssueDraft.extend({ requestKey: RequestKeySchema }), ctx.payload);
  return submitValidatedProposal(ctx.root, ctx.repo, key, { kind: 'create_issue', ...draft }, ctx.manualOnly);
}

async function handleProposeProfileTemplate(ctx: ProposalExecutionContext): Promise<unknown> {
  const { requestKey: key, expectedDigest, ...input } = parseOrThrow(ProfileTemplate.extend(ACCEPTANCE), ctx.payload);
  const { digest } = profileDraft(ctx.repo, input);
  if (digest !== expectedDigest) throw new LoopbackDomainError('RESTART_TEMPLATE_COMPARISON');
  return submitValidatedProposal(ctx.root, ctx.repo, key, { ...input, kind: 'profile_template', digest }, ctx.manualOnly);
}

async function handleProposeReferenceEra(ctx: ProposalExecutionContext): Promise<unknown> {
  const { requestKey: key, ...input } = parseOrThrow(
    ReferenceEraDraft.extend({ requestKey: RequestKeySchema }),
    ctx.payload,
  );
  try {
    const { digest } = prepareReferenceEra(ctx.repo, input);
    return await submitValidatedProposal(ctx.root, ctx.repo, key, { ...input, kind: 'reference_era', digest }, ctx.manualOnly);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    throw new LoopbackDomainError(message === 'REFERENCE_ERA_EXISTS' ? 'REFERENCE_ERA_EXISTS' : 'REFERENCE_ERA_UNAVAILABLE');
  }
}

async function handleProposeContinuationDraft(ctx: ProposalExecutionContext): Promise<unknown> {
  const { requestKey: key, expectedDigest, ...selection } = parseOrThrow(LayoutSelection.extend(ACCEPTANCE), ctx.payload);
  const { digest } = continuationDraft(ctx.repo, selection);
  if (digest !== expectedDigest) throw new LoopbackDomainError('CONTINUATION_CHANGED');
  return submitValidatedProposal(ctx.root, ctx.repo, key, { ...selection, kind: 'continuation_draft', digest }, ctx.manualOnly);
}

async function handleProposeIssueRevision(ctx: ProposalExecutionContext): Promise<unknown> {
  const { requestKey: key, expectedDigest, ...draft } = parseOrThrow(RevisionDraft.extend(ACCEPTANCE), ctx.payload);
  try {
    const { digest } = await prepareRevision(ctx.repo, draft);
    if (digest !== expectedDigest) throw new LoopbackDomainError('REVISION_PREVIEW_CHANGED');
    return await submitValidatedProposal(ctx.root, ctx.repo, key, { ...draft, kind: 'revise_issue', digest }, ctx.manualOnly);
  } catch (error) {
    mapAllowlistedError(error, REVISION_ERRORS, 'REVISION_UNAVAILABLE');
  }
}

async function handleProposeStoryBindings(ctx: ProposalExecutionContext): Promise<unknown> {
  const { requestKey: key, ...draft } = parseOrThrow(BindingDraft.extend({ requestKey: RequestKeySchema }), ctx.payload);
  prepareBindings(ctx.repo, draft);
  return submitValidatedProposal(ctx.root, ctx.repo, key, { kind: 'bind_stories', ...draft }, ctx.manualOnly);
}

async function handleProposeIdmlComposition(ctx: ProposalExecutionContext): Promise<unknown> {
  const { requestKey: key, expectedDigest, ...draft } = parseOrThrow(
    CompositionDraft.extend({ requestKey: RequestKeySchema, expectedDigest: ProposalHash.optional() }),
    ctx.payload,
  );
  try {
    const { digest } = await prepareComposition(ctx.repo, draft, key);
    if (expectedDigest !== undefined && expectedDigest !== digest) {
      throw new LoopbackDomainError('COMPOSITION_PREVIEW_CHANGED');
    }
    return await submitValidatedProposal(ctx.root, ctx.repo, key, { kind: 'compose_idml', ...draft, digest }, ctx.manualOnly);
  } catch (error) {
    mapAllowlistedError(error, COMPOSITION_PROPOSAL_ERRORS, 'COMPOSITION_PROPOSAL_REFUSED', true);
  }
}

async function handleProposeImagePlan(ctx: ProposalExecutionContext): Promise<unknown> {
  const { requestKey: key, expectedDigest, ...draft } = parseOrThrow(ImagePlanDraft.extend(ACCEPTANCE), ctx.payload);
  try {
    const { digest } = prepareImagePlan(ctx.repo, draft);
    if (digest !== expectedDigest) throw new LoopbackDomainError('IMAGE_PLAN_CHANGED');
    return await submitValidatedProposal(ctx.root, ctx.repo, key, { ...draft, kind: 'plan_images', digest }, ctx.manualOnly);
  } catch (error) {
    mapAllowlistedError(error, IMAGE_PLAN_ERRORS, 'IMAGE_PLAN_UNAVAILABLE');
  }
}

async function handleProposeRevisionReuse(ctx: ProposalExecutionContext): Promise<unknown> {
  const { requestKey: key, expectedDigest, ...selection } = parseOrThrow(LayoutSelection.extend(ACCEPTANCE), ctx.payload);
  const { rows, proposal } = revisionReuse(ctx.repo, selection);
  if (!proposal || fingerprint([selection, proposal, rows]) !== expectedDigest) {
    throw new LoopbackDomainError('RESTART_REVISION_REVIEW');
  }
  return submitValidatedProposal(ctx.root, ctx.repo, key, proposal, ctx.manualOnly);
}

async function handleProposeOrderedBindings(ctx: ProposalExecutionContext): Promise<unknown> {
  const { requestKey: key, expectedDigest, ...selection } = parseOrThrow(OrderedLayout.extend(ACCEPTANCE), ctx.payload);
  const { draft } = orderedLayout(ctx.repo, selection);
  if (!draft || fingerprint([selection, draft]) !== expectedDigest) {
    throw new LoopbackDomainError('RESTART_BINDING_PREVIEW');
  }
  return submitValidatedProposal(ctx.root, ctx.repo, key, { kind: 'bind_stories', ...BindingDraft.parse(draft) }, ctx.manualOnly);
}

async function handleProposeStyledIssue(ctx: ProposalExecutionContext): Promise<unknown> {
  const { requestKey: key, expectedDigest, ...selection } = parseOrThrow(AutomaticStyles.extend(ACCEPTANCE), ctx.payload);
  const { prepared } = await styleDraft(ctx.repo, selection, key);
  if (!prepared || prepared.digest !== expectedDigest) {
    throw new LoopbackDomainError('RESTART_STYLE_PREVIEW');
  }
  return submitValidatedProposal(ctx.root, ctx.repo, key, { kind: 'compose_idml', ...prepared.draft, digest: prepared.digest }, ctx.manualOnly);
}

async function handleProposeIssueImages(ctx: ProposalExecutionContext): Promise<unknown> {
  const { requestKey: key, expectedDigest, ...selection } = parseOrThrow(ImageBatch.extend(ACCEPTANCE), ctx.payload);
  const result = imageBatch(ctx.repo, selection);
  if (!result.draft || result.digest !== expectedDigest) {
    throw new LoopbackDomainError('RESTART_IMAGE_PREVIEW');
  }
  return submitValidatedProposal(ctx.root, ctx.repo, key, { kind: 'plan_images', ...result.draft, digest: result.digest }, ctx.manualOnly);
}

async function handleProposeInboxImport(ctx: ProposalExecutionContext): Promise<unknown> {
  const { requestKey: key, projectId, files } = parseOrThrow(InboxImportPayloadSchema, ctx.payload);
  return submitValidatedProposal(ctx.root, ctx.repo, key, { kind: 'import_files', projectId, files }, ctx.manualOnly);
}

async function handleAdvanceIssueRun(ctx: ProposalExecutionContext): Promise<unknown> {
  const { expectedDigest, ...selection } = parseOrThrow(RunSelection.extend({ expectedDigest: ProposalHash }), ctx.payload);
  const { view, proposal } = await nextRunStep(ctx.root, ctx.repo, selection);
  if (!proposal) return sessionRunView(view);
  if (proposal.expectedDigest !== expectedDigest) throw new LoopbackDomainError('STEP_CHANGED_RESUME_FIRST');
  return submitValidatedProposal(ctx.root, ctx.repo, proposal.key, proposal.action, ctx.manualOnly);
}

async function handleRunControlledIssue(ctx: ProposalExecutionContext): Promise<unknown> {
  const input = parseOrThrow(ControlledIssueSchema, ctx.payload);
  const { projectId, runRef, allowedStages, waitSeconds, maxProposals, expectedFirstDigest } = input;
  const selection = { projectId, runRef };
  if (ctx.activeRuns.has(selection.projectId)) throw new LoopbackDomainError('PROJECT_ALREADY_ADVANCING', 409);
  ctx.activeRuns.add(selection.projectId);
  try {
    const reply = await runControlledIssueLoop({
      root: ctx.root,
      read: async () => ctx.repo,
      submit: async (key, action) => ({
        isError: false,
        content: [{ type: 'text' as const, text: JSON.stringify(await submitValidatedProposal(ctx.root, ctx.repo, key, action, ctx.manualOnly)) }],
      }),
      selection,
      env: process.env,
      nativeControls: NativeRunControls.parse(input),
      allowedStages,
      expectedFirstDigest,
      waitSeconds,
      maxProposals,
      signal: ctx.signal,
    });
    const decoded = JSON.parse(reply.content[0].text) as unknown;
    if (reply.isError) throw new LoopbackDomainError(typeof decoded === 'string' ? decoded : 'CONTROLLED_ISSUE_FAILED');
    return decoded;
  } finally {
    ctx.activeRuns.delete(selection.projectId);
  }
}

async function handleAdvanceNativeStage(ctx: ProposalExecutionContext): Promise<unknown> {
  const { projectId, runRef, ...controls } = parseOrThrow(ADVANCE_NATIVE_STAGE_SCHEMA, ctx.payload);
  const selection = { projectId, runRef };
  const result = await advanceNativeStage(ctx.root, ctx.repo, selection, {
    ...controls,
    env: process.env,
  });
  return {
    projectId: selection.projectId,
    runRef: selection.runRef,
    stage: result.stage,
    record: nativeStageReply(result.record),
    nextStage: result.nextStage,
    publicationApproved: false,
    printReady: false,
  };
}

async function handlePackageNativeDraft(ctx: ProposalExecutionContext): Promise<unknown> {
  const { projectId, runRef, ...expected } = parseOrThrow(PACKAGE_NATIVE_DRAFT_SCHEMA, ctx.payload);
  const effectiveEnv: NodeJS.ProcessEnv = {
    ...process.env,
    FOLIOWEAVE_LOCAL_MODE: ctx.automaticLocal && !ctx.manualOnly ? 'auto' : 'manual',
  };
  return packageNativeDraft(ctx.root, { projectId, runRef }, expected, effectiveEnv, ctx.repo);
}

async function handleReconcileFailedNativeDraft(ctx: ProposalExecutionContext): Promise<unknown> {
  const { projectId, runRef, executionRunId, expectedDigest } = parseOrThrow(
    RECONCILE_FAILED_NATIVE_DRAFT_SCHEMA,
    ctx.payload,
  );
  return reconcileFailedNativeDraft(ctx.root, { projectId, runRef }, { executionRunId, expectedDigest }, process.env);
}

async function handleExportPublicationProfile(ctx: ProposalExecutionContext): Promise<unknown> {
  const input = parseOrThrow(ExportPublicationProfile, ctx.payload);
  try {
    return await exportPublicationProfile(async () => ctx.repo, input, {
      root: ctx.root,
      writable: true,
      inbox: ctx.inboxDir ?? process.env.FOLIOWEAVE_INBOX_DIR,
    });
  } catch (error) {
    mapAllowlistedError(error, PROFILE_ERRORS, 'PUBLICATION_PROFILE_UNAVAILABLE');
  }
}

async function handleImportPublicationProfile(ctx: ProposalExecutionContext): Promise<unknown> {
  const input = parseOrThrow(ImportPublicationProfile, ctx.payload);
  try {
    return await importPublicationProfile(async () => ctx.repo, input, {
      root: ctx.root,
      writable: true,
      inbox: ctx.inboxDir ?? process.env.FOLIOWEAVE_INBOX_DIR,
    });
  } catch (error) {
    mapAllowlistedError(error, PROFILE_ERRORS, 'PUBLICATION_PROFILE_UNAVAILABLE');
  }
}

const PROPOSAL_TOOL_HANDLERS: Readonly<Record<ProposalWriteToolName, ProposalToolHandler>> = {
  propose_project: handleProposeProject,
  propose_issue: handleProposeIssue,
  propose_profile_template: handleProposeProfileTemplate,
  propose_reference_era: handleProposeReferenceEra,
  propose_continuation_draft: handleProposeContinuationDraft,
  propose_issue_revision: handleProposeIssueRevision,
  propose_story_bindings: handleProposeStoryBindings,
  propose_idml_composition: handleProposeIdmlComposition,
  propose_image_plan: handleProposeImagePlan,
  propose_revision_reuse: handleProposeRevisionReuse,
  propose_ordered_bindings: handleProposeOrderedBindings,
  propose_styled_issue: handleProposeStyledIssue,
  propose_issue_images: handleProposeIssueImages,
  propose_inbox_import: handleProposeInboxImport,
  advance_issue_run: handleAdvanceIssueRun,
  run_controlled_issue: handleRunControlledIssue,
  advance_native_stage: handleAdvanceNativeStage,
  package_native_draft: handlePackageNativeDraft,
  reconcile_failed_native_draft: handleReconcileFailedNativeDraft,
  export_publication_profile: handleExportPublicationProfile,
  import_publication_profile: handleImportPublicationProfile,
};

async function handleStartIssueRun(ctx: RecipeExecutionContext): Promise<unknown> {
  const input = parseOrThrow(Recipe.omit({ intake: true, parentRunRef: true }), ctx.payload, 'INVALID_RECIPE_PAYLOAD');
  return saveRecipe(ctx.root, ctx.repo, input);
}

async function handleStartImportedIssue(ctx: RecipeExecutionContext): Promise<unknown> {
  const input = parseOrThrow(StartImportedIssueSchema, ctx.payload, 'INVALID_RECIPE_PAYLOAD');
  const { draft, expectedDigest, images: assets } = await buildImportedIssueSummary(ctx.repo, ctx.root, input);
  if (!input.order && draft.manuscripts.length > 1) {
    throw new LoopbackDomainError('PREVIEW_EXPLICIT_ARTICLE_ORDER_FIRST');
  }
  if (expectedDigest !== input.expectedDigest) {
    throw new LoopbackDomainError('RESTART_IMPORT_PREVIEW');
  }
  validateImportedImageDispositions({
    assignedSources: input.images?.sources ?? [],
    deferredImages: input.deferredImages,
    importedImages: assets,
    manuscriptCount: draft.manuscripts.length,
  });
  const parsed = Recipe.parse({
    ...importedRecipeOptions.parse(input),
    intake: { receipts: input.importRequests, digest: expectedDigest, deferredImages: input.deferredImages },
    source: { ...draft, kind: 'new' },
  });
  return saveRecipe(ctx.root, ctx.repo, parsed);
}

async function handleAdjustIssueRun(ctx: RecipeExecutionContext): Promise<unknown> {
  const { expectedDigest, ...input } = parseOrThrow(
    RunAdjustment.extend({ expectedDigest: ProposalHash }),
    ctx.payload,
    'INVALID_RECIPE_PAYLOAD',
  );
  const { recipe, view } = await previewAdjustment(ctx.root, ctx.repo, input);
  if (expectedDigest !== view.expectedDigest) {
    throw new LoopbackDomainError('RESTART_ADJUSTMENT_PREVIEW');
  }
  return {
    ...(await saveRecipe(ctx.root, ctx.repo, recipe)),
    parentRunRef: input.runRef,
    next: 'resume_issue_run',
  };
}

const RECIPE_TOOL_HANDLERS: Readonly<Record<RecipeWriteToolName, RecipeToolHandler>> = {
  start_issue_run: handleStartIssueRun,
  start_imported_issue: handleStartImportedIssue,
  adjust_issue_run: handleAdjustIssueRun,
};

function sendLoopbackWriteError(res: Response, error: unknown, fallbackCode: string): Response {
  if (error instanceof LoopbackDomainError) {
    return res.status(error.status).json({ ok: false, code: error.code });
  }
  if (error instanceof IssueError) {
    return res.status(422).json({ ok: false, code: error.message });
  }
  return res.status(422).json({ ok: false, code: fallbackCode });
}

async function handleProposalWriteRoute(
  req: Request,
  res: Response,
  options: RegisterMcpLoopbackWriteRoutesOptions,
  activeRuns: Set<string>,
): Promise<Response | undefined> {
  if (!verifyLoopbackWriteGate(req, res, options)) return undefined;
  const envelope = PROPOSAL_ENVELOPE_SCHEMA.safeParse(req.body);
  if (!envelope.success) {
    return res.status(400).json({ ok: false, code: 'INVALID_PROPOSAL_REQUEST' });
  }
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once('close', onClose);
  try {
    const handler = PROPOSAL_TOOL_HANDLERS[envelope.data.tool];
    const result = await handler({
      payload: envelope.data.payload,
      root: options.dataRoot,
      inboxDir: options.inboxDir,
      automaticLocal: options.automaticLocal,
      repo: options.repository,
      activeRuns,
      signal: controller.signal,
      manualOnly: envelope.data.manualOnly === true,
    });
    return res.status(200).json({ ok: true, result });
  } catch (error) {
    return sendLoopbackWriteError(res, error, 'PROPOSAL_WRITE_UNAVAILABLE');
  } finally {
    res.off('close', onClose);
  }
}

async function handleRecipeWriteRoute(
  req: Request,
  res: Response,
  options: RegisterMcpLoopbackWriteRoutesOptions,
): Promise<Response | undefined> {
  if (!verifyLoopbackWriteGate(req, res, options)) return undefined;
  const envelope = RECIPE_ENVELOPE_SCHEMA.safeParse(req.body);
  if (!envelope.success) {
    return res.status(400).json({ ok: false, code: 'INVALID_RECIPE_REQUEST' });
  }
  try {
    const handler = RECIPE_TOOL_HANDLERS[envelope.data.tool];
    const result = await handler({
      payload: envelope.data.payload,
      root: options.dataRoot,
      repo: options.repository,
    });
    return res.status(200).json({ ok: true, result });
  } catch (error) {
    return sendLoopbackWriteError(res, error, 'RECIPE_WRITE_UNAVAILABLE');
  }
}

export function registerMcpLoopbackWriteRoutes(options: RegisterMcpLoopbackWriteRoutesOptions): void {
  const activeRuns = new Set<string>();
  options.app.post('/api/mcp/proposals', strictJsonPreflightMiddleware, async (req, res) => {
    await handleProposalWriteRoute(req, res, options, activeRuns);
  });
  options.app.post('/api/mcp/recipes', strictJsonPreflightMiddleware, async (req, res) => {
    await handleRecipeWriteRoute(req, res, options);
  });
}
