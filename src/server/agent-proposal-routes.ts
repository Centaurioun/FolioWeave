import { profileDraft, profileSummary } from './publication-template.ts';
import { ProfileSelection, ProfileTemplate, ReferenceEraDraft } from '../../packages/contracts/src/agent-proposals.ts';
import { prepareReferenceEra } from './reference-era.ts';
import { continuationDraft } from './continuation-draft.ts';
import { imagePickerPage, prepareImagePlan } from './issue-image-plan.ts';
import { localRevisionPage } from './local-revision-page.ts';
import { LayoutSelection, ImagePickerRequest, ImagePickerPage, EditorImageIntent, EditorImageConfirmation, RevisionPageRequest } from '../../packages/contracts/src/agent-proposals.ts';
import { prepareRevision } from './issue-revision.ts';
import { prepareBindings, prepareComposition } from './agent-layout.ts';
import type { IssueCompositionService } from './issue-composition-service.ts';
import type { Express, Request } from 'express';
import { z } from 'zod';
import { IssueDraft, ProposalCard, ProposalHash, type ProposalReceipt } from '../../packages/contracts/src/agent-proposals.ts';
import { enqueueProposal, loadProposal, claimProposal, finishProposal, lifetime, pendingProposals } from './agent-proposal-store.ts';
import { applyProposal, buildIssueDraft, proposalBaseline, type ArchiveSource } from './agent-proposal-actions.ts';
import type { ProjectRepository } from './repository.ts';

export function registerProposalRoutes(app: Express, repo: ProjectRepository, root: string,
  inbox: string | undefined, archive: ArchiveSource, composition: IssueCompositionService, actor: (req: Request) => string | undefined) {
  let deciding = false;
  const issueIntent = IssueDraft.extend({ requestKey: z.string().uuid() });
  app.post('/api/editor-proposals/issue-intent', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const identity = actor(req);
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    const input = issueIntent.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'INVALID_ISSUE' });
    const { requestKey, ...draft } = input.data;
    const action = { ...draft, kind: 'create_issue' as const };
    try {
      const before = proposalBaseline(repo, action);
      const { plan } = buildIssueDraft(repo, action);
      if (repo.getProjectOverview(action.projectId)?.issuePlans.some(item =>
          item.issueNumber === plan.issueNumber || item.planId === plan.planId)) {
        return res.status(409).json({ error: 'ISSUE_EXISTS' });
      }
      const result = await enqueueProposal(root, { version: 1, requestKey, created: Date.now(), before, action });
      if (['declined', 'stale', 'expired'].includes(result.state)) {
        return res.status(409).json({ error: 'REVIEW_CLOSED' });
      }
      if (result.state !== 'pending' || actor(req) !== identity || proposalBaseline(repo, action) !== before ||
          (await loadProposal(root, result.requestId)).before !== before) {
        return res.status(409).json({ error: 'REVIEW_CHANGED' });
      }
      return res.json({ requestId: result.requestId });
    } catch { return res.status(409).json({ error: 'ISSUE_REVIEW_UNAVAILABLE' }); }
  });
  app.post('/api/editor-proposals/profile-comparison', (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (!actor(req)) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    const input = ProfileSelection.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'INVALID_PROFILE' });
    try { return res.json(profileSummary(repo, input.data)); }
    catch { return res.status(409).json({ error: 'PROFILE_UNAVAILABLE' }); }
  });
  app.post('/api/editor-proposals/design-intent', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const identity = actor(req);
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    const input = z.discriminatedUnion('kind', [
      ReferenceEraDraft.extend({ kind: z.literal('reference_era'), requestKey: z.string().uuid() }),
      ProfileTemplate.extend({ kind: z.literal('profile_template'), requestKey: z.string().uuid(), expectedDigest: ProposalHash }),
    ]).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'INVALID_DESIGN_INTENT' });
    const { requestKey, ...intent } = input.data;
    try {
      const prepare = () => {
        if (intent.kind === 'reference_era') return { ...intent, digest: prepareReferenceEra(repo, intent).digest };
        const { expectedDigest, ...selection } = intent;
        const { digest } = profileDraft(repo, selection);
        if (digest !== expectedDigest) throw new Error('PROFILE_CHANGED');
        return { ...selection, digest };
      };
      const action = prepare();
      const before = proposalBaseline(repo, action);
      const result = await enqueueProposal(root, { version: 1, requestKey, before, action, created: Date.now() });
      if (result.state !== 'pending' || actor(req) !== identity ||
          (await loadProposal(root, result.requestId)).before !== before ||
          proposalBaseline(repo, action) !== before || prepare().digest !== action.digest) {
        return res.status(409).json({ error: 'REVIEW_NOT_PENDING' });
      }
      return res.json({ requestId: result.requestId });
    } catch { return res.status(409).json({ error: 'DESIGN_INTENT_UNAVAILABLE' }); }
  });
  app.post('/api/editor-proposals/continuation', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const identity = actor(req);
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    const input = LayoutSelection.extend({ requestKey: z.string().uuid() }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'INVALID_LAYOUT' });
    const { requestKey, ...selection } = input.data;
    try {
      const { digest } = continuationDraft(repo, selection);
      const action = { ...selection, digest, kind: 'continuation_draft' as const };
      const before = proposalBaseline(repo, action);
      const result = await enqueueProposal(root, { version: 1, requestKey, before, action, created: Date.now() });
      if (result.state !== 'pending' || actor(req) !== identity ||
          (await loadProposal(root, result.requestId)).before !== before ||
          proposalBaseline(repo, action) !== before || continuationDraft(repo, selection).digest !== digest) {
        return res.status(409).json({ error: 'REVIEW_NOT_PENDING' });
      }
      return res.json({ requestId: result.requestId });
    } catch { return res.status(409).json({ error: 'CONTINUATION_UNAVAILABLE' }); }
  });
  app.post('/api/editor-proposals/image-frames', (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (!actor(req)) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    const parsed = ImagePickerRequest.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_FRAME_REQUEST' });
    try {
      return res.json(ImagePickerPage.parse(imagePickerPage(repo, parsed.data)));
    } catch { return res.status(409).json({ error: 'FRAME_SELECTION_UNAVAILABLE' }); }
  });
  app.post('/api/editor-proposals/image-intent', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const actorId = actor(req);
    if (!actorId) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    const parsed = EditorImageIntent.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_IMAGE_REQUEST' });
    const { requestKey, ...draft } = parsed.data;
    try {
      const { digest, review } = prepareImagePlan(repo, draft);
      const action = { ...draft, digest, kind: 'plan_images' as const };
      const before = proposalBaseline(repo, action);
      const result = await enqueueProposal(root, { version: 1, requestKey, created: Date.now(), before, action });
      if (result.state !== 'pending') return res.status(409).json({ error: 'REVIEW_NOT_PENDING' });
      const proposal = await loadProposal(root, result.requestId);
      if (actor(req) !== actorId || proposal.before !== before || proposalBaseline(repo, action) !== before ||
          proposal.action.kind !== 'plan_images' || proposal.action.digest !== digest) {
        return res.status(409).json({ error: 'IMAGE_PLAN_CHANGED' });
      }
      return res.json(EditorImageConfirmation.parse({ requestId: result.requestId, review, expiresAt: proposal.created + lifetime }));
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      return res.status(409).json({ error: ['UNCHANGED_IMAGE_ASSIGNMENT', 'IMAGE_PLAN_LOCKED',
        'IMAGE_SIGNATURE_UNAVAILABLE', 'IMAGE_TARGET_UNAVAILABLE', 'QUEUE_FULL'].includes(reason)
        ? reason : 'IMAGE_INTENT_UNAVAILABLE' });
    }
  });

  app.get('/api/editor-proposals', async (req, res) => {
    if (!actor(req)) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    try {
      const cards: ProposalCard[] = [];
      for (const { requestId, proposal } of await pendingProposals(root)) {
        const { action, before, created } = proposal;
        const expiresAt = created + lifetime;
        const card: ProposalCard = { requestId, expiresAt, action, stale: true, titles: [] };
        cards.push(card);
        try {
          if (action.kind !== 'create_project') {
            card.projectName = repo.getProject(action.projectId)?.name.slice(0, 256);
          }
          if (proposalBaseline(repo, action) !== before) continue;
          if (action.kind === 'profile_template') {
            const draft = profileDraft(repo, action);
            if (draft.digest !== action.digest) continue;
            card.titles = draft.titles;
            card.minPages = draft.pages;
            card.maxPages = draft.budget;
            card.profileMatches = draft.matched;
            card.profileWarnings = draft.warnings;
            card.profileSuggestions = draft.suggestions;
          }
          if (action.kind === 'reference_era') {
            const selection = prepareReferenceEra(repo, action);
            if (selection.digest !== action.digest) continue;
            card.titles = selection.titles;
          }
          if (action.kind === 'continuation_draft') {
            const draft = continuationDraft(repo, action);
            if (draft.digest !== action.digest) continue;
            card.titles = draft.titles;
            card.minPages = draft.sourcePages;
            card.maxPages = draft.budget;
          }
          if (action.kind === 'plan_images') {
            const prepared = prepareImagePlan(repo, action);
            if (prepared.digest !== action.digest) continue;
            card.imageReview = prepared.review;
          }
          if (action.kind === 'revise_issue') {
            const revision = await prepareRevision(repo, action);
            if (revision.digest !== action.digest || proposalBaseline(repo, action) !== before) continue;
            card.revisionReview = revision.review;
          }
          if (action.kind === 'bind_stories') card.layoutReview = prepareBindings(repo, action).review;
          if (action.kind === 'compose_idml') {
            const prepared = await prepareComposition(repo, action, proposal.requestKey);
            if (prepared.digest !== action.digest) continue;
            card.layoutReview = prepared.review;
          }
          if (action.kind === 'create_issue') {
            const draft = buildIssueDraft(repo, action);
            card.titles = draft.titles;
            card.minPages = draft.minPages;
            card.maxPages = draft.maxPages;
            if (repo.getProjectOverview(action.projectId)?.issuePlans.some(p => p.issueNumber === action.issueNumber)) continue;
          }
          if (action.kind === 'import_files' && !inbox) continue;
          if (action.kind === 'create_project' && repo.listProjects().some(project =>
            project.name === action.name && project.publicationTitle === action.publicationTitle)) continue;
          card.stale = false;
        } catch { card.stale = true; }
      }
      return res.json(ProposalCard.array().parse(cards));
    } catch {
      return res.status(409).json({ error: 'PROPOSALS_UNAVAILABLE' });
    }
  });

  app.post('/api/editor-proposals/revision-page', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const actorId = actor(req);
    if (!actorId) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    const parsed = RevisionPageRequest.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_PAGE' });
    try {
      const page = await localRevisionPage(repo, root, parsed.data);
      if (actor(req) !== actorId) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
      return res.json(page);
    } catch {
      return res.status(409).json({ error: 'REVISION_PAGE_UNAVAILABLE' });
    }
  });

  const decision = z.object({ requestId: ProposalHash, decision: z.enum(['accept', 'decline']), typographyDigest: ProposalHash.optional() }).strict();
  app.post('/api/editor-proposals/decision', async (req, res) => {
    const actorId = actor(req);
    if (!actorId) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    const parsed = decision.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_DECISION' });
    if (deciding) return res.status(409).json({ error: 'DECISION_BUSY' });
    const { requestId, decision: choice } = parsed.data;
    deciding = true;
    try {
      const pending = await loadProposal(root, requestId);
      const typography = pending.action.kind === 'compose_idml' && pending.action.templateTypography
        ? pending.action.digest : undefined;
      if (choice === 'accept' && parsed.data.typographyDigest !== typography) {
        return res.status(409).json({ error: 'EXPLICIT_TYPOGRAPHY_DECISION_REQUIRED' });
      }
      const proposal = await claimProposal(root, requestId, actorId,
        choice === 'accept' && typography ? 'accept-template-typography-' + typography : choice);
      let receipt: ProposalReceipt = { requestId, state: 'declined' };
      if (choice === 'accept') {
        try {
          receipt = actor(req) === actorId
            ? await applyProposal(repo, root, inbox, archive, requestId, proposal, composition)
            : { requestId, state: 'stale' };
        } catch {
          receipt = { requestId, state: 'uncertain' };
        }
      }
      return res.json(await finishProposal(root, receipt));
    } catch {
      return res.status(409).json({ error: 'DECISION_REQUIRES_RECONCILIATION' });
    } finally { deciding = false; }
  });
}
