import { stat } from 'node:fs/promises';
import path from 'node:path';
import { profileDraft, profileSummary } from './publication-template.ts';
import { prepareReferenceEra } from './reference-era.ts';
import { continuationDraft } from './continuation-draft.ts';
import { imagePickerPage, prepareImagePlan } from './issue-image-plan.ts';
import { localRevisionPage } from './local-revision-page.ts';
import { prepareRevision } from './issue-revision.ts';
import { prepareBindings, prepareComposition } from './agent-layout.ts';
import type { IssueCompositionService } from './issue-composition-service.ts';
import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import {
  EditorImageConfirmation,
  EditorImageIntent,
  ImagePickerPage,
  ImagePickerRequest,
  IssueDraft,
  LayoutSelection,
  ProfileSelection,
  ProfileTemplate,
  ProposalCard,
  ProposalHash,
  ReferenceEraDraft,
  RevisionPageRequest,
  type ProposalAction,
  type ProposalReceipt,
} from '../../packages/contracts/src/agent-proposals.ts';
import { proposalStatus, enqueueProposal, loadProposal, claimProposal, finishProposal, lifetime, pendingProposals } from './agent-proposal-store.ts';
import {
  applyAutomaticProposal,
  applyProposal,
  buildIssueDraft,
  proposalBaseline,
  type ArchiveSource,
} from './agent-proposal-actions.ts';
import type { ProjectRepository } from './repository.ts';
import {
  isProjectWriterAuthorityError,
  withWriterAuthorityPassthrough,
  withWriterAuthorityPassthroughSync,
  type WriterFencePolicy,
} from './writer-authority.ts';

type ProposalActor = (req: Request) => string | undefined;
type PendingEntry = Awaited<ReturnType<typeof pendingProposals>>[number];
type StoredProposal = Awaited<ReturnType<typeof loadProposal>>;

export interface ProposalRouteContext {
  repo: ProjectRepository;
  root: string;
  inbox: string | undefined;
  archive: ArchiveSource;
  composition: IssueCompositionService;
  actor: ProposalActor;
  fencePolicy: WriterFencePolicy;
  manualOnly?: true;
}

export function createProposalRouteContext(input: ProposalRouteContext): ProposalRouteContext {
  return { ...input };
}

const ISSUE_INTENT_SCHEMA = IssueDraft.extend({ requestKey: z.string().uuid() });
const DESIGN_INTENT_SCHEMA = z.discriminatedUnion('kind', [
  ReferenceEraDraft.extend({ kind: z.literal('reference_era'), requestKey: z.string().uuid() }),
  ProfileTemplate.extend({
    kind: z.literal('profile_template'),
    requestKey: z.string().uuid(),
    expectedDigest: ProposalHash,
  }),
]);
const CONTINUATION_SCHEMA = LayoutSelection.extend({ requestKey: z.string().uuid() });
const DECISION_SCHEMA = z.object({
  requestId: ProposalHash,
  decision: z.enum(['accept', 'decline']),
  typographyDigest: ProposalHash.optional(),
}).strict();

const CLOSED_STATES = new Set(['declined', 'stale', 'expired']);
const IMAGE_INTENT_ERRORS = new Set([
  'UNCHANGED_IMAGE_ASSIGNMENT',
  'IMAGE_PLAN_LOCKED',
  'IMAGE_SIGNATURE_UNAVAILABLE',
  'IMAGE_TARGET_UNAVAILABLE',
  'QUEUE_FULL',
]);

async function isPendingBaselineUnchanged(
  ctx: ProposalRouteContext,
  req: Request,
  check: { identity: string; requestId: string; before: string; action: StoredProposal['action'] },
): Promise<boolean> {
  if (ctx.actor(req) !== check.identity) return false;
  if (proposalBaseline(ctx.repo, check.action) !== check.before) return false;
  const loaded = await loadProposal(ctx.root, check.requestId);
  return loaded.before === check.before;
}

type DesignIntent = z.infer<typeof DESIGN_INTENT_SCHEMA>;
type DesignProposalAction = Extract<ProposalAction, { kind: 'reference_era' | 'profile_template' }>;

function buildDesignIntentAction(
  repo: ProjectRepository,
  intent: DesignIntent,
): DesignProposalAction {
  if (intent.kind === 'reference_era') {
    const { requestKey: _requestKey, ...era } = intent;
    return { ...era, digest: prepareReferenceEra(repo, era).digest };
  }
  const { requestKey: _requestKey, expectedDigest, ...selection } = intent;
  const { digest } = profileDraft(repo, selection);
  if (digest !== expectedDigest) throw new Error('PROFILE_CHANGED');
  return { ...selection, digest };
}

function mapImageIntentError(error: unknown): string {
  const reason = error instanceof Error ? error.message : '';
  return IMAGE_INTENT_ERRORS.has(reason) ? reason : 'IMAGE_INTENT_UNAVAILABLE';
}

function isImageProposalStable(
  ctx: ProposalRouteContext,
  req: Request,
  check: { actorId: string; before: string; digest: string; proposal: StoredProposal; action: StoredProposal['action'] },
): boolean {
  if (ctx.actor(req) !== check.actorId) return false;
  if (check.proposal.before !== check.before) return false;
  if (proposalBaseline(ctx.repo, check.action) !== check.before) return false;
  return check.proposal.action.kind === 'plan_images' && check.proposal.action.digest === check.digest;
}

function parseAuthenticatedBody<T>(
  req: Request,
  res: Response,
  ctx: ProposalRouteContext,
  options: { schema: z.ZodType<T>; invalidError: string },
): { actorId: string; data: T } | null {
  res.set('Cache-Control', 'private, no-store');
  const actorId = ctx.actor(req);
  if (!actorId) {
    res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    return null;
  }
  const parsed = options.schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: options.invalidError });
    return null;
  }
  return { actorId, data: parsed.data };
}

function hasExistingIssuePlan(
  repo: ProjectRepository,
  projectId: string,
  plan: { issueNumber: string; planId: string },
): boolean {
  const existingPlans = repo.getProjectOverview(projectId)?.issuePlans ?? [];
  return existingPlans.some((item) => item.issueNumber === plan.issueNumber || item.planId === plan.planId);
}

async function handleIssueIntent(req: Request, res: Response, ctx: ProposalRouteContext) {
  const auth = parseAuthenticatedBody(req, res, ctx, {
    schema: ISSUE_INTENT_SCHEMA,
    invalidError: 'INVALID_ISSUE',
  });
  if (!auth) return res;
  const { requestKey, ...draft } = auth.data;
  const action = { ...draft, kind: 'create_issue' as const };
  return withWriterAuthorityPassthrough(
    async () => {
      const before = proposalBaseline(ctx.repo, action);
      const { plan } = buildIssueDraft(ctx.repo, action);
      if (hasExistingIssuePlan(ctx.repo, action.projectId, plan)) {
        return res.status(409).json({ error: 'ISSUE_EXISTS' });
      }
      const result = await enqueueProposal(
        ctx.root,
        { version: 1, requestKey, created: Date.now(), before, action, manualOnly: ctx.manualOnly },
        ctx.fencePolicy,
      );
      if (CLOSED_STATES.has(result.state)) return res.status(409).json({ error: 'REVIEW_CLOSED' });
      if (result.state !== 'pending') return res.status(409).json({ error: 'REVIEW_CHANGED' });
      const unchanged = await isPendingBaselineUnchanged(ctx, req, {
        identity: auth.actorId,
        requestId: result.requestId,
        before,
        action,
      });
      if (!unchanged) return res.status(409).json({ error: 'REVIEW_CHANGED' });
      return res.json({ requestId: result.requestId });
    },
    () => res.status(409).json({ error: 'ISSUE_REVIEW_UNAVAILABLE' }),
  );
}

async function enqueueAndVerifyPendingDigest(
  ctx: ProposalRouteContext,
  req: Request,
  input: {
    actorId: string;
    requestKey: string;
    action: ProposalAction;
    verifyDigest: () => boolean;
  },
): Promise<string | null> {
  const before = proposalBaseline(ctx.repo, input.action);
  const result = await enqueueProposal(ctx.root, {
    version: 1,
    requestKey: input.requestKey,
    manualOnly: ctx.manualOnly,
    before,
    action: input.action,
    created: Date.now(),
  }, ctx.fencePolicy);
  if (result.state !== 'pending') return null;
  const unchanged = await isPendingBaselineUnchanged(ctx, req, {
    identity: input.actorId,
    requestId: result.requestId,
    before,
    action: input.action,
  });
  if (!unchanged || !input.verifyDigest()) return null;
  return result.requestId;
}

async function handleDesignIntent(req: Request, res: Response, ctx: ProposalRouteContext) {
  const auth = parseAuthenticatedBody(req, res, ctx, {
    schema: DESIGN_INTENT_SCHEMA,
    invalidError: 'INVALID_DESIGN_INTENT',
  });
  if (!auth) return res;
  const intent = auth.data;
  return withWriterAuthorityPassthrough(
    async () => {
      const action = buildDesignIntentAction(ctx.repo, intent);
      const requestId = await enqueueAndVerifyPendingDigest(ctx, req, {
        actorId: auth.actorId,
        requestKey: intent.requestKey,
        action,
        verifyDigest: () => buildDesignIntentAction(ctx.repo, intent).digest === action.digest,
      });
      if (!requestId) return res.status(409).json({ error: 'REVIEW_NOT_PENDING' });
      return res.json({ requestId });
    },
    () => res.status(409).json({ error: 'DESIGN_INTENT_UNAVAILABLE' }),
  );
}

async function handleContinuationIntent(req: Request, res: Response, ctx: ProposalRouteContext) {
  const auth = parseAuthenticatedBody(req, res, ctx, {
    schema: CONTINUATION_SCHEMA,
    invalidError: 'INVALID_LAYOUT',
  });
  if (!auth) return res;
  const { requestKey, ...selection } = auth.data;
  return withWriterAuthorityPassthrough(
    async () => {
      const { digest } = continuationDraft(ctx.repo, selection);
      const action = { ...selection, digest, kind: 'continuation_draft' as const };
      const requestId = await enqueueAndVerifyPendingDigest(ctx, req, {
        actorId: auth.actorId,
        requestKey,
        action,
        verifyDigest: () => continuationDraft(ctx.repo, selection).digest === digest,
      });
      if (!requestId) return res.status(409).json({ error: 'REVIEW_NOT_PENDING' });
      return res.json({ requestId });
    },
    () => res.status(409).json({ error: 'CONTINUATION_UNAVAILABLE' }),
  );
}

async function handleImageIntent(req: Request, res: Response, ctx: ProposalRouteContext) {
  const auth = parseAuthenticatedBody(req, res, ctx, {
    schema: EditorImageIntent,
    invalidError: 'INVALID_IMAGE_REQUEST',
  });
  if (!auth) return res;
  const { requestKey, ...draft } = auth.data;
  return withWriterAuthorityPassthrough(
    async () => {
      const { digest, review } = prepareImagePlan(ctx.repo, draft);
      const action = { ...draft, digest, kind: 'plan_images' as const };
      const before = proposalBaseline(ctx.repo, action);
      const result = await enqueueProposal(
        ctx.root,
        { version: 1, requestKey, created: Date.now(), before, action, manualOnly: ctx.manualOnly },
        ctx.fencePolicy,
      );
      if (result.state !== 'pending') return res.status(409).json({ error: 'REVIEW_NOT_PENDING' });
      const proposal = await loadProposal(ctx.root, result.requestId);
      if (!isImageProposalStable(ctx, req, { actorId: auth.actorId, before, digest, proposal, action })) {
        return res.status(409).json({ error: 'IMAGE_PLAN_CHANGED' });
      }
      return res.json(EditorImageConfirmation.parse({ requestId: result.requestId, review, expiresAt: proposal.created + lifetime }));
    },
    (error) => res.status(409).json({ error: mapImageIntentError(error) }),
  );
}

type DraftCardAction = Extract<ProposalAction, { kind: 'profile_template' | 'reference_era' | 'continuation_draft' }>;
type ReviewCardAction = Extract<ProposalAction, { kind: 'plan_images' | 'revise_issue' | 'bind_stories' | 'compose_idml' }>;

function applyDraftCardDetails(
  ctx: ProposalRouteContext,
  action: DraftCardAction,
  card: ProposalCard,
): boolean {
  switch (action.kind) {
    case 'profile_template': {
      const draft = profileDraft(ctx.repo, action);
      if (draft.digest !== action.digest) return false;
      card.titles = draft.titles;
      card.minPages = draft.pages;
      card.maxPages = draft.budget;
      card.profileMatches = draft.matched;
      card.profileWarnings = draft.warnings;
      card.profileSuggestions = draft.suggestions;
      return true;
    }
    case 'reference_era': {
      const selection = prepareReferenceEra(ctx.repo, action);
      if (selection.digest !== action.digest) return false;
      card.titles = selection.titles;
      return true;
    }
    case 'continuation_draft': {
      const draft = continuationDraft(ctx.repo, action);
      if (draft.digest !== action.digest) return false;
      card.titles = draft.titles;
      card.minPages = draft.sourcePages;
      card.maxPages = draft.budget;
      return true;
    }
  }
}

async function applyRevisionCardDetails(
  ctx: ProposalRouteContext,
  before: string,
  action: Extract<ProposalAction, { kind: 'revise_issue' }>,
  card: ProposalCard,
): Promise<boolean> {
  const revision = await prepareRevision(ctx.repo, action);
  if (revision.digest !== action.digest || proposalBaseline(ctx.repo, action) !== before) return false;
  card.revisionReview = revision.review;
  return true;
}

async function applyReviewCardDetails(
  ctx: ProposalRouteContext,
  proposal: StoredProposal,
  action: ReviewCardAction,
  card: ProposalCard,
): Promise<boolean> {
  switch (action.kind) {
    case 'plan_images': {
      const prepared = prepareImagePlan(ctx.repo, action);
      if (prepared.digest !== action.digest) return false;
      card.imageReview = prepared.review;
      return true;
    }
    case 'revise_issue':
      return applyRevisionCardDetails(ctx, proposal.before, action, card);
    case 'bind_stories':
      card.layoutReview = prepareBindings(ctx.repo, action).review;
      return true;
    case 'compose_idml': {
      const prepared = await prepareComposition(ctx.repo, action, proposal.requestKey);
      if (prepared.digest !== action.digest) return false;
      card.layoutReview = prepared.review;
      return true;
    }
  }
}

const DRAFT_CARD_KINDS = new Set(['profile_template', 'reference_era', 'continuation_draft']);
const REVIEW_CARD_KINDS = new Set(['plan_images', 'revise_issue', 'bind_stories', 'compose_idml']);

function isDraftCardAction(action: ProposalAction): action is DraftCardAction {
  return DRAFT_CARD_KINDS.has(action.kind);
}

function isReviewCardAction(action: ProposalAction): action is ReviewCardAction {
  return REVIEW_CARD_KINDS.has(action.kind);
}

async function applyCardDetails(
  ctx: ProposalRouteContext,
  proposal: StoredProposal,
  card: ProposalCard,
): Promise<boolean> {
  const { action } = proposal;
  if (isDraftCardAction(action)) return applyDraftCardDetails(ctx, action, card);
  if (isReviewCardAction(action)) return applyReviewCardDetails(ctx, proposal, action, card);
  if (action.kind === 'import_files') return Boolean(ctx.inbox);
  if (action.kind === 'create_project') {
    return !ctx.repo.listProjects().some(
      (project) => project.name === action.name && project.publicationTitle === action.publicationTitle,
    );
  }
  const draft = buildIssueDraft(ctx.repo, action);
  card.titles = draft.titles;
  card.minPages = draft.minPages;
  card.maxPages = draft.maxPages;
  return !ctx.repo.getProjectOverview(action.projectId)?.issuePlans.some(
    (p) => p.issueNumber === action.issueNumber,
  );
}

async function buildProposalCard(ctx: ProposalRouteContext, entry: PendingEntry): Promise<ProposalCard> {
  const { requestId, proposal } = entry;
  const { action, before, created } = proposal;
  const card: ProposalCard = { requestId, expiresAt: created + lifetime, action, stale: true, titles: [] };
  await withWriterAuthorityPassthrough(
    async () => {
      if (action.kind !== 'create_project') {
        card.projectName = ctx.repo.getProject(action.projectId)?.name.slice(0, 256);
      }
      if (proposalBaseline(ctx.repo, action) !== before) return;
      if (await applyCardDetails(ctx, proposal, card)) {
        card.stale = false;
      }
    },
    () => {
      card.stale = true;
    },
  );
  return card;
}

function resolveRequiredTypographyDigest(pending: StoredProposal): string | undefined {
  return pending.action.kind === 'compose_idml' && pending.action.templateTypography
    ? pending.action.digest
    : undefined;
}

async function executeAcceptedDecision(
  ctx: ProposalRouteContext,
  req: Request,
  input: { actorId: string; requestId: string; proposal: StoredProposal },
): Promise<ProposalReceipt> {
  return withWriterAuthorityPassthrough(
    async () => {
      if (ctx.actor(req) !== input.actorId) return { requestId: input.requestId, state: 'stale' as const };
      return await applyProposal(
        ctx.repo,
        ctx.root,
        ctx.inbox,
        ctx.archive,
        input.requestId,
        input.proposal,
        ctx.composition,
      );
    },
    () => ({ requestId: input.requestId, state: 'uncertain' as const }),
  );
}

function registerIntentRoutes(app: Express, ctx: ProposalRouteContext): void {
  app.post('/api/editor-proposals/issue-intent', (req, res) => handleIssueIntent(req, res, ctx));

  app.post('/api/editor-proposals/profile-comparison', (req, res) => {
    const auth = parseAuthenticatedBody(req, res, ctx, {
      schema: ProfileSelection,
      invalidError: 'INVALID_PROFILE',
    });
    if (!auth) return res;
    return withWriterAuthorityPassthroughSync(
      () => res.json(profileSummary(ctx.repo, auth.data)),
      () => res.status(409).json({ error: 'PROFILE_UNAVAILABLE' }),
    );
  });

  app.post('/api/editor-proposals/design-intent', (req, res) => handleDesignIntent(req, res, ctx));
  app.post('/api/editor-proposals/continuation', (req, res) => handleContinuationIntent(req, res, ctx));

  app.post('/api/editor-proposals/image-frames', (req, res) => {
    const auth = parseAuthenticatedBody(req, res, ctx, {
      schema: ImagePickerRequest,
      invalidError: 'INVALID_FRAME_REQUEST',
    });
    if (!auth) return res;
    return withWriterAuthorityPassthroughSync(
      () => res.json(ImagePickerPage.parse(imagePickerPage(ctx.repo, auth.data))),
      () => res.status(409).json({ error: 'FRAME_SELECTION_UNAVAILABLE' }),
    );
  });

  app.post('/api/editor-proposals/image-intent', (req, res) => handleImageIntent(req, res, ctx));
}

async function processProposalDecision(
  ctx: ProposalRouteContext,
  req: Request,
  res: Response,
  input: { actorId: string; decision: z.infer<typeof DECISION_SCHEMA> },
) {
  const { requestId, decision: choice, typographyDigest } = input.decision;
  const pending = await loadProposal(ctx.root, requestId);
  if (pending.manualOnly && !ctx.manualOnly) return res.status(409).json({ error: 'MANUAL_REVIEW_REQUIRED' });
  const typography = resolveRequiredTypographyDigest(pending);
  if (choice === 'accept' && typographyDigest !== typography) {
    return res.status(409).json({ error: 'EXPLICIT_TYPOGRAPHY_DECISION_REQUIRED' });
  }
  const claimAction =
    choice === 'accept' && typography ? 'accept-template-typography-' + typography : choice;
  const proposal = await claimProposal(ctx.root, requestId, input.actorId, claimAction, ctx.fencePolicy);
  const receipt: ProposalReceipt =
    choice === 'accept'
      ? await executeAcceptedDecision(ctx, req, { actorId: input.actorId, requestId, proposal })
      : { requestId, state: 'declined' };
  return res.json(await finishProposal(ctx.root, receipt, ctx.fencePolicy));
}

function registerListingAndDecisionRoutes(app: Express, ctx: ProposalRouteContext): void {
  let deciding = false;

  app.get('/api/editor-proposals', async (req, res) => {
    if (!ctx.actor(req)) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    return withWriterAuthorityPassthrough(
      async () => {
        const cards: ProposalCard[] = [];
        for (const entry of await pendingProposals(ctx.root)) {
          cards.push(await buildProposalCard(ctx, entry));
        }
        return res.json(ProposalCard.array().parse(cards));
      },
      () => res.status(409).json({ error: 'PROPOSALS_UNAVAILABLE' }),
    );
  });

  app.post('/api/editor-proposals/revision-page', async (req, res) => {
    const auth = parseAuthenticatedBody(req, res, ctx, {
      schema: RevisionPageRequest,
      invalidError: 'INVALID_PAGE',
    });
    if (!auth) return res;
    return withWriterAuthorityPassthrough(
      async () => {
        const page = await localRevisionPage(ctx.repo, ctx.root, auth.data);
        if (ctx.actor(req) !== auth.actorId) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
        return res.json(page);
      },
      () => res.status(409).json({ error: 'REVISION_PAGE_UNAVAILABLE' }),
    );
  });

  app.post('/api/editor-proposals/decision', async (req, res) => {
    const actorId = ctx.actor(req);
    if (!actorId) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    const parsed = DECISION_SCHEMA.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_DECISION' });
    if (deciding) return res.status(409).json({ error: 'DECISION_BUSY' });
    deciding = true;
    try {
      return await withWriterAuthorityPassthrough(
        () => processProposalDecision(ctx, req, res, { actorId, decision: parsed.data }),
        () => res.status(409).json({ error: 'DECISION_REQUIRES_RECONCILIATION' }),
      );
    } finally {
      deciding = false;
    }
  });
}

export function registerProposalRoutes(
  app: Express,
  repo: ProjectRepository,
  root: string,
  inbox: string | undefined,
  archive: ArchiveSource,
  composition: IssueCompositionService,
  actor: ProposalActor,
  fencePolicy: WriterFencePolicy,
) {
  const ctx: ProposalRouteContext = {
    repo, root, inbox, archive, composition, actor, fencePolicy,
    manualOnly: app.locals.automaticLocal ? undefined : true,
  };
  if (app.locals.automaticLocal) {
    app.get('/api/editor-proposals/:id/status', async (req, res) => {
      if (!actor(req)) return res.sendStatus(401);
      return withWriterAuthorityPassthrough(
        async () => {
          const { state } = await proposalStatus(root, req.params.id);
          return res.json({ state });
        },
        () => res.sendStatus(404),
      );
    });
    const defaultRetireCutoff =
      process.env.FOLIOWEAVE_RETIRE_PRIOR_PROPOSALS === '1' ? Date.now() : undefined;
    app.locals.drainLocalQueue = () =>
      drainLocalDraftQueue(ctx, {
        resumeImport: process.env.FOLIOWEAVE_RESUME_IMPORT,
        retirePendingBeforeMs: defaultRetireCutoff,
      });
    app.locals.startLocalQueue = () => {
      app.locals.stopLocalQueue = startLocalDraftQueue(ctx, {
        resumeImport: process.env.FOLIOWEAVE_RESUME_IMPORT,
        retirePendingBeforeMs: defaultRetireCutoff,
      });
    };
  }
  registerIntentRoutes(app, ctx);
  registerListingAndDecisionRoutes(app, ctx);
}

export interface LocalDraftQueueOptions {
  resumeImport?: string;
  retirePendingBeforeMs?: number;
  pollIntervalMs?: number;
}

export interface LocalDraftDrainSummary {
  processed: number;
  applied: number;
  stale: number;
  uncertain: number;
  skipped: number;
}

const activeDrainByRoot = new Map<string, Promise<LocalDraftDrainSummary>>();

/**
 * Drains pending automatic draft proposals once under the single-writer lease.
 * Legitimate pending proposals created before server startup are applied as long
 * as they remain within lifetime and match current repository state, unless
 * explicit prior-session retirement (`retirePendingBeforeMs`) marks them stale.
 */
export function drainLocalDraftQueue(
  ctx: ProposalRouteContext,
  options: LocalDraftQueueOptions & { shouldStop?: () => boolean } = {},
): Promise<LocalDraftDrainSummary> {
  const previous = activeDrainByRoot.get(ctx.root) ?? Promise.resolve<LocalDraftDrainSummary>({
    processed: 0,
    applied: 0,
    stale: 0,
    uncertain: 0,
    skipped: 0,
  });
  const next = previous.catch(() => undefined).then(() => runDrainLocalDraftQueue(ctx, options));
  activeDrainByRoot.set(ctx.root, next);
  return next.finally(() => {
    if (activeDrainByRoot.get(ctx.root) === next) {
      activeDrainByRoot.delete(ctx.root);
    }
  });
}

async function runDrainLocalDraftQueue(
  ctx: ProposalRouteContext,
  options: LocalDraftQueueOptions & { shouldStop?: () => boolean } = {},
): Promise<LocalDraftDrainSummary> {
  const summary: LocalDraftDrainSummary = {
    processed: 0,
    applied: 0,
    stale: 0,
    uncertain: 0,
    skipped: 0,
  };
  const entries = await pendingProposals(ctx.root);
  for (const { requestId, proposal } of entries) {
    if (options.shouldStop?.()) break;
    if (proposal.manualOnly) {
      summary.skipped += 1;
      continue;
    }
    const isExplicitResume =
      options.resumeImport === requestId && proposal.action.kind === 'import_files';
    const retireStale =
      options.retirePendingBeforeMs !== undefined &&
      proposal.created < options.retirePendingBeforeMs &&
      !isExplicitResume;
    const outcome = await applyAutomaticProposal({
      repo: ctx.repo,
      root: ctx.root,
      inbox: ctx.inbox,
      archive: ctx.archive,
      composition: ctx.composition,
      requestId,
      fencePolicy: ctx.fencePolicy,
      retireStale,
    });
    summary.processed += 1;
    if (outcome.state === 'applied') summary.applied += 1;
    else if (outcome.state === 'stale') summary.stale += 1;
    else if (outcome.state === 'uncertain') summary.uncertain += 1;
    else summary.skipped += 1;
  }
  return summary;
}

/**
 * Starts the background local draft queue poller for `auto` mode.
 * Only the repository writer process may run this queue.
 */
export function startLocalDraftQueue(
  ctx: ProposalRouteContext,
  optionsOrResumeImport?: string | LocalDraftQueueOptions,
): () => void {
  const options: LocalDraftQueueOptions =
    typeof optionsOrResumeImport === 'string'
      ? { resumeImport: optionsOrResumeImport }
      : (optionsOrResumeImport ?? {});
  const directory = path.join(ctx.root, 'agent-proposals-v1');
  const pollIntervalMs = options.pollIntervalMs ?? 750;
  let stopped = false;
  let busy = false;
  let observed: bigint | undefined;

  async function drain() {
    if (busy || stopped) return;
    busy = true;
    try {
      const modified = await stat(directory, { bigint: true }).then(
        (s) => s.mtimeNs,
        (error) => {
          if (error.code !== 'ENOENT') throw error;
          return undefined;
        },
      );
      if (modified === observed) return;
      const result = await drainLocalDraftQueue(ctx, {
        ...options,
        shouldStop: () => stopped,
      });
      observed = result.processed === 0 ? modified : undefined;
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) {
        stopped = true;
        clearInterval(timer);
        return;
      }
      if (!stopped) console.warn('Local draft queue unavailable. Check the proposal ledger.');
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(drain, pollIntervalMs);
  timer.unref();
  void drain();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
