import { replaceableFrames } from '../production/linked-frames.ts';
import { imageFitEstimator } from '../image-fit-review.ts';
import { plannedImageSource } from '../issue-image-plan.ts';
import { loadLayout } from '../agent-layout.ts';
import { revisionReuse } from '../production/revision-reuse.ts';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BindingDraft, LayoutSelection, ProfileSelection, ProposalHash } from '../../../packages/contracts/src/agent-proposals.ts';
import type { ProjectRepository } from '../repository.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { sourceForPlan, storyRef } from '../agent-layout.ts';
import { profileSummary } from '../publication-template.ts';
import { returnedIdmlReview } from '../returned-idml-review.ts';
import { AutomaticStyles, ImageBatch, OrderedLayout, imageBatch, orderedLayout, styleDraft } from '../production/drafts.ts';
import { Window, windowOf, issue, IssueError } from '../production/issue.ts';
import { proposalHints, proposalReply, requestKey, type registerAgentProposals } from './agent-proposals.ts';
import { bounded, failure, readHints } from './production-responses.ts';
import { sanitizeUntrustedLabel } from './untrusted-label.ts';

type RepoReader = () => Promise<ProjectRepository>;
type ProposalSubmitter = ReturnType<typeof registerAgentProposals>;
type ProfileSummaryRow = ReturnType<typeof profileSummary>['items'][number];
type IssuePlan = ReturnType<typeof issue>;
type IdmlReport = NonNullable<ReturnType<ProjectRepository['getIdmlReport']>>;
type ProjectFile = ReturnType<ProjectRepository['getFile']>;

const ACCEPTANCE_SCHEMA = { requestKey, expectedDigest: ProposalHash };

const ORDERED_BINDINGS_PREVIEW_SCHEMA = OrderedLayout.extend(Window);
const ISSUE_STYLES_PREVIEW_SCHEMA = AutomaticStyles.extend({
  ...Window,
  requestKey,
  view: z.enum(['mappings', 'exceptions']).default('exceptions'),
});
const IMAGE_REPLACEMENT_OPTIONS_SCHEMA = LayoutSelection.extend({
  ...Window,
  position: z.number().int().positive(),
  fileId: ImageBatch.shape.sources.element.shape.fileId,
  sourceSha256: ProposalHash,
});
const ISSUE_IMAGES_PREVIEW_SCHEMA = ImageBatch.extend(Window);
const LAYOUT_WINDOW_SCHEMA = LayoutSelection.extend(Window);

const PROPOSE_REVISION_REUSE_SCHEMA = LayoutSelection.extend(ACCEPTANCE_SCHEMA);
const PROPOSE_ORDERED_BINDINGS_SCHEMA = OrderedLayout.extend(ACCEPTANCE_SCHEMA);
const PROPOSE_STYLED_ISSUE_SCHEMA = AutomaticStyles.extend(ACCEPTANCE_SCHEMA);
const PROPOSE_ISSUE_IMAGES_SCHEMA = ImageBatch.extend(ACCEPTANCE_SCHEMA);

type ReconcileInput = z.infer<typeof LAYOUT_WINDOW_SCHEMA>;

function isEligibleProfileRow(row: ProfileSummaryRow): boolean {
  if (!row.selectable || row.hard) return false;
  if (row.unknown || row.conflicts) return false;
  if (row.exceedsBudget || row.unpaired) return false;
  if (row.decisionCount || row.projectedRemainders.placementBlocked) return false;
  return !row.suggestions.some((s) => s.roleReview);
}

function isTiedWithTop(row: ProfileSummaryRow, top: ProfileSummaryRow): boolean {
  return (
    row.matched === top.matched &&
    row.soft === top.soft &&
    row.sharedSignals === top.sharedSignals
  );
}

function isValidDerivativeReport(
  report: ReturnType<ProjectRepository['getIdmlReport']>,
  input: ReconcileInput,
): report is IdmlReport {
  if (!report || report.fileId !== input.layoutFileId) return false;
  if (report.status !== 'parsed' || report.isSampleData) return false;
  return report.sha256 === input.layoutSha256;
}

function isValidDerivativeFile(
  derivative: ProjectFile,
  plan: IssuePlan,
  input: ReconcileInput,
): boolean {
  if (!derivative || derivative.projectId !== plan.projectId) return false;
  if (derivative.isSampleData || derivative.kind !== 'idml') return false;
  return derivative.sha256 === input.layoutSha256;
}

function hasDistinctConfirmedStories(
  ordered: IssuePlan['articles'],
  reportFileId: string,
): boolean {
  const sourceLayout = new Set(ordered.map((a) => a.targetIssueFileId));
  const stories = new Set(ordered.map((a) => a.targetStoryId));
  if (sourceLayout.size !== 1 || sourceLayout.has(reportFileId)) return false;
  if (stories.size !== ordered.length) return false;
  return ordered.every(
    (a) => Boolean(a.targetStoryId) && Boolean(a.targetIssueFileId) && a.bindingStatus === 'confirmed',
  );
}

function isStalePagination(
  offset: number,
  expectedSnapshot: string | undefined,
  snapshot: string,
): boolean {
  return Boolean(offset || expectedSnapshot) && snapshot !== expectedSnapshot;
}

async function handleRecommendIssueTemplate(
  read: RepoReader,
  input: z.infer<typeof ProfileSelection>,
  submit?: ProposalSubmitter,
) {
  const result = profileSummary(await read(), input);
  const eligible = result.items.filter(isEligibleProfileRow);
  const top = eligible[0];
  const tied = Boolean(top && eligible.slice(1).some((row) => isTiedWithTop(row, top)));
  const recommended =
    result.provenanceVerified && top && !tied
      ? { ...input, layoutSha256: top.layoutSha256, expectedDigest: top.draftDigest }
      : null;
  return bounded({
    snapshot: result.snapshot,
    eligible: eligible.length,
    recommended,
    requiresEditorApproval: await submit?.requiresEditorApproval() ?? true,
    next: recommended && submit ? 'propose_profile_template' : 'compare_publication_templates',
    nativeFitMeasured: false,
  });
}

async function handlePreviewOrderedBindings(
  read: RepoReader,
  input: z.infer<typeof ORDERED_BINDINGS_PREVIEW_SCHEMA>,
  submit?: ProposalSubmitter,
) {
  const { offset, expectedSnapshot, ...selection } = input;
  const result = orderedLayout(await read(), selection);
  const rows = result.items.map((a) => ({
    position: a.position,
    sourceSha256: a.sourceSha256,
    storyRef: a.assignment?.storyRef ?? null,
    reason: a.reason,
    alternativeCount: a.alternativeCount,
    bylines: a.bylines,
    characters: a.characters,
  }));
  return bounded({
    ...windowOf(rows, { offset, expectedSnapshot }, [selection, result.snapshot]),
    expectedDigest: result.draft ? fingerprint([selection, result.draft]) : null,
    unmatched: result.unmatched,
    conflicts: result.conflicts,
    outsideSelection: result.omitted,
    editorialRoleVerified: false,
    nativeFitMeasured: false,
    requiresEditorApproval: await submit?.requiresEditorApproval() ?? true,
  });
}

async function handlePreviewIssueStyles(
  read: RepoReader,
  input: z.infer<typeof ISSUE_STYLES_PREVIEW_SCHEMA>,
  submit?: ProposalSubmitter,
) {
  const { offset, expectedSnapshot, view, requestKey: key, ...selection } = input;
  const result = await styleDraft(await read(), selection, key);
  const rows: unknown[] = view === 'exceptions' ? result.unresolved : result.rows;
  return bounded({
    ...windowOf(rows, { offset, expectedSnapshot }, [result.snapshot, view, key]),
    articles: result.articleCount,
    unresolved: result.unresolved.length,
    missingEmphasis: result.missingEmphasis,
    mappings: result.rows.length,
    expectedDigest: result.prepared?.digest ?? null,
    requiresTypographyConsent: Boolean(result.prepared?.review.typography),
    requiresEditorApproval: await submit?.requiresEditorApproval() ?? true,
    next: result.prepared && submit ? 'propose_styled_issue' : 'review_issue_mappings',
  });
}

async function handleListImageReplacementOptions(
  read: RepoReader,
  input: z.infer<typeof IMAGE_REPLACEMENT_OPTIONS_SCHEMA>,
) {
  const { offset, expectedSnapshot, position, fileId, sourceSha256, ...selection } = input;
  const repo = await read();
  const { plan, report } = loadLayout(repo, selection);
  const file = plannedImageSource(repo, plan.projectId, fileId, sourceSha256);
  const estimate = imageFitEstimator(repo.getFileBuffer(file.fileId)!);
  const rows = replaceableFrames(plan, report)
    .filter((row) => row.positions.includes(position))
    .map((row) => {
      const fit = estimate(row.frame, 'contain');
      return {
        frameRef: row.frameRef,
        page: row.page,
        untrustedName: sanitizeUntrustedLabel(row.untrustedName, 120),
        emptyFrame: !!row.frame.emptyGraphicRectangle,
        sharedPage: row.positions.length > 1,
        estimatedPpi: fit?.estimatedPpi ?? null,
        emptyPercent: fit?.emptyPercent ?? null,
      };
    })
    .sort(
      (a, b) =>
        (a.emptyPercent ?? 101) - (b.emptyPercent ?? 101) ||
        a.page - b.page ||
        a.frameRef.localeCompare(b.frameRef),
    );
  return bounded({
    ...windowOf(rows, { offset, expectedSnapshot }, [plan, selection, position, fileId, sourceSha256]),
    evidence: 'approximate-structural-idml',
    placementVerified: false,
    requiresRightsConfirmation: true,
  });
}

async function handlePreviewIssueImages(
  read: RepoReader,
  input: z.infer<typeof ISSUE_IMAGES_PREVIEW_SCHEMA>,
  submit?: ProposalSubmitter,
) {
  const { offset, expectedSnapshot, ...selection } = input;
  const result = imageBatch(await read(), selection);
  return bounded({
    ...windowOf(result.rows, { offset, expectedSnapshot }, selection),
    unmatched: result.unmatched,
    expectedDigest: result.digest,
    fit: 'contain',
    evidence: 'approximate-structural-idml',
    placementVerified: false,
    requiresEditorApproval: await submit?.requiresEditorApproval() ?? true,
    next: result.draft && submit ? 'propose_issue_images' : 'list_image_replacement_options',
  });
}

async function handlePreviewRevisionReuse(
  read: RepoReader,
  input: z.infer<typeof LAYOUT_WINDOW_SCHEMA>,
) {
  const { offset, expectedSnapshot, ...selection } = input;
  const { rows, proposal } = revisionReuse(await read(), selection);
  return bounded({
    ...windowOf(rows, { offset, expectedSnapshot }, [selection, proposal]),
    stage: proposal?.kind ?? null,
    expectedDigest: proposal ? fingerprint([selection, proposal, rows]) : null,
    manualInddEditsCompared: false,
    next: proposal ? 'propose_revision_reuse' : 'preview_issue_styles',
  });
}

async function reconcileSingleArticle(
  repo: ProjectRepository,
  plan: IssuePlan,
  report: IdmlReport,
  item: IssuePlan['articles'][number],
) {
  try {
    const { file } = sourceForPlan(repo, plan.projectId, item.articleId);
    const ref = storyRef(report, item.targetStoryId!);
    const result = await returnedIdmlReview(repo, {
      projectId: plan.projectId,
      planId: plan.planId,
      expectedVersion: plan.version,
      position: item.position,
      layoutFileId: report.fileId,
      layoutSha256: report.sha256,
      sourceSha256: file.sha256,
      storyRef: ref,
    });
    return {
      position: item.position,
      sourceSha256: file.sha256,
      storyRef: ref,
      sourceBlocks: result.sourceBlocks,
      paragraphs: result.outputParagraphs,
      paragraphTextMatches: result.paragraphTextMatches,
      sourceFindingGroups: result.sourceFindingGroups,
      differenceCount: result.differences.length,
      firstDifferences: result.differences.slice(0, 5),
    };
  } catch {
    return {
      position: item.position,
      paragraphTextMatches: false,
      reason: 'SOURCE_OR_RETURNED_STORY_UNRESOLVED',
    };
  }
}

function loadReconcileContext(repo: ProjectRepository, input: ReconcileInput) {
  const plan = issue(repo, input);
  const report = repo.getIdmlReport(input.layoutFileId);
  const derivative = repo.getFile(input.layoutFileId);
  if (!isValidDerivativeReport(report, input) || !isValidDerivativeFile(derivative, plan, input)) {
    throw new IssueError('RETURNED_LAYOUT_CHANGED');
  }
  const ordered = [...plan.articles].sort((a, b) => a.position - b.position);
  if (!hasDistinctConfirmedStories(ordered, report.fileId)) {
    throw new IssueError('DISTINCT_DERIVATIVE_AND_CONFIRMED_STORIES_REQUIRED');
  }
  const snapshot = fingerprint([
    plan,
    report.sha256,
    ordered.map((a) => repo.getArticle(a.articleId)?.sourceSha256),
  ]);
  if (isStalePagination(input.offset, input.expectedSnapshot, snapshot)) {
    throw new IssueError('RESTART_PAGINATION');
  }
  return { plan, report, ordered, snapshot };
}

async function handleReconcileIssueText(read: RepoReader, input: ReconcileInput) {
  const repo = await read();
  const { plan, report, ordered, snapshot } = loadReconcileContext(repo, input);
  const items = [];
  for (const item of ordered.slice(input.offset, input.offset + 4)) {
    items.push(await reconcileSingleArticle(repo, plan, report, item));
  }
  const end = input.offset + items.length;
  return bounded({
    snapshot,
    total: ordered.length,
    items,
    nextOffset: end < ordered.length ? end : null,
    evidence: 'structural-paragraph-text',
    lineBreaks: 'normalized-to-U+2028',
    styleEquivalenceVerified: false,
    otherStoriesChecked: false,
    nativeLayoutVerified: false,
    next: 'compare_returned_idml',
  });
}

async function handleProposeRevisionReuse(
  read: RepoReader,
  submit: ProposalSubmitter,
  { requestKey: key, expectedDigest, ...selection }: z.infer<typeof PROPOSE_REVISION_REUSE_SCHEMA>,
) {
  const { rows, proposal } = revisionReuse(await read(), selection);
  if (!proposal || fingerprint([selection, proposal, rows]) !== expectedDigest) {
    throw new IssueError('RESTART_REVISION_REVIEW');
  }
  return await submit(key, proposal);
}

async function handleProposeOrderedBindings(
  read: RepoReader,
  submit: ProposalSubmitter,
  { requestKey: key, expectedDigest, ...selection }: z.infer<typeof PROPOSE_ORDERED_BINDINGS_SCHEMA>,
) {
  const { draft } = orderedLayout(await read(), selection);
  if (!draft || fingerprint([selection, draft]) !== expectedDigest) {
    throw new IssueError('RESTART_BINDING_PREVIEW');
  }
  return await submit(key, { kind: 'bind_stories', ...BindingDraft.parse(draft) });
}

async function handleProposeStyledIssue(
  read: RepoReader,
  submit: ProposalSubmitter,
  { requestKey: key, expectedDigest, ...selection }: z.infer<typeof PROPOSE_STYLED_ISSUE_SCHEMA>,
) {
  const { prepared } = await styleDraft(await read(), selection, key);
  if (!prepared || prepared.digest !== expectedDigest) {
    throw new IssueError('RESTART_STYLE_PREVIEW');
  }
  return await submit(key, { kind: 'compose_idml', ...prepared.draft, digest: prepared.digest });
}

async function handleProposeIssueImages(
  read: RepoReader,
  submit: ProposalSubmitter,
  { requestKey: key, expectedDigest, ...selection }: z.infer<typeof PROPOSE_ISSUE_IMAGES_SCHEMA>,
) {
  const result = imageBatch(await read(), selection);
  if (!result.draft || result.digest !== expectedDigest) {
    throw new IssueError('RESTART_IMAGE_PREVIEW');
  }
  return await submit(key, { kind: 'plan_images', ...result.draft, digest: result.digest });
}

function registerTemplateAndStylePreviewTools(
  server: McpServer,
  read: RepoReader,
  submit?: ProposalSubmitter,
): void {
  server.registerTool('recommend_issue_template', {
    description: 'Use saved design era and approved profile evidence. Surface ties instead of choosing by filename. Never carries approval between issues.',
    annotations: readHints,
    inputSchema: ProfileSelection,
  }, async (input) => {
    try {
      return await handleRecommendIssueTemplate(read, input, submit);
    } catch (e) {
      return failure(e);
    }
  });

  server.registerTool('preview_ordered_bindings', {
    description: 'Order eligible active stories by physical page and geometry. Match unlocked articles by length without reordering. Prior content, recurring elements and editorial role require human review. No text returned.',
    annotations: readHints,
    inputSchema: ORDERED_BINDINGS_PREVIEW_SCHEMA,
  }, async (input) => {
    try {
      return await handlePreviewOrderedBindings(read, input, submit);
    } catch (e) {
      return failure(e);
    }
  });

  server.registerTool('preview_issue_styles', {
    description: 'Collect exact unique style-name matches across all selected Word files. Supply manual overrides for exceptions. Use the same requestKey for preview and proposal. Requires confirmed bindings. Style names do not authorize typography changes.',
    annotations: readHints,
    inputSchema: ISSUE_STYLES_PREVIEW_SCHEMA,
  }, async (input) => {
    try {
      return await handlePreviewIssueStyles(read, input, submit);
    } catch (e) {
      return failure(e);
    }
  });
}

function registerImageAndRevisionPreviewTools(
  server: McpServer,
  read: RepoReader,
  submit?: ProposalSubmitter,
): void {
  server.registerTool('list_image_replacement_options', {
    description: 'List candidate empty graphic rectangles and linked JPEG or PNG frames for a specific article image. Existing links are never read. Choose a frameRef explicitly before requesting replacement in a working copy. File labels are untrusted.',
    annotations: readHints,
    inputSchema: IMAGE_REPLACEMENT_OPTIONS_SCHEMA,
  }, async (input) => {
    try {
      return await handleListImageReplacementOptions(read, input);
    } catch (e) {
      return failure(e);
    }
  });

  server.registerTool('preview_issue_images', {
    description: 'Match each image to an explicitly selected linked frame on the same article page. Confirm replacement rights for the working copy. Estimate PPI and empty area. No proposal if any selected image remains unmatched.',
    annotations: readHints,
    inputSchema: ISSUE_IMAGES_PREVIEW_SCHEMA,
  }, async (input) => {
    try {
      return await handlePreviewIssueImages(read, input, submit);
    } catch (e) {
      return failure(e);
    }
  });

  server.registerTool('reconcile_issue_text', {
    description: 'Compare an imported derivative IDML with confirmed Word assignments using stable Story IDs. Returns paragraph-level exceptions without manuscript prose. Read all pages. No native, visual or formatting equivalence implied.',
    annotations: readHints,
    inputSchema: LAYOUT_WINDOW_SCHEMA,
  }, async (input) => {
    try {
      return await handleReconcileIssueText(read, input);
    } catch (e) {
      return failure(e);
    }
  });

  server.registerTool('preview_revision_reuse', {
    description: 'Inspect previous confirmed story targets or retained images for a revised plan. Only unchanged target choices are eligible. Check the current plan and recompose. No manual INDD edits are imported.',
    annotations: readHints,
    inputSchema: LAYOUT_WINDOW_SCHEMA,
  }, async (input) => {
    try {
      return await handlePreviewRevisionReuse(read, input);
    } catch (e) {
      return failure(e);
    }
  });
}

function registerDraftProposalTools(
  server: McpServer,
  read: RepoReader,
  submit: ProposalSubmitter,
): void {
  const withLease = async <T>(run: () => Promise<T>) => {
    const lease = await submit.verifyLease();
    if (!lease.ok) return proposalReply(lease.code, true);
    return run();
  };

  server.registerTool('propose_revision_reuse', {
    description: 'Submit the reviewed revision target choices. After application reload the plan version and preview again for images.',
    annotations: proposalHints,
    inputSchema: PROPOSE_REVISION_REUSE_SCHEMA,
  }, async (input) => {
    try {
      return await withLease(() => handleProposeRevisionReuse(read, submit, input));
    } catch (e) {
      return failure(e);
    }
  });

  server.registerTool('propose_ordered_bindings', {
    description: 'Recompute preview_ordered_bindings and submit exact assignments. No partial match submission.',
    annotations: proposalHints,
    inputSchema: PROPOSE_ORDERED_BINDINGS_SCHEMA,
  }, async (input) => {
    try {
      return await withLease(() => handleProposeOrderedBindings(read, submit, input));
    } catch (e) {
      return failure(e);
    }
  });

  server.registerTool('propose_styled_issue', {
    description: 'Regenerate the exact style preview and request a structural IDML copy. Never launches InDesign.',
    annotations: proposalHints,
    inputSchema: PROPOSE_STYLED_ISSUE_SCHEMA,
  }, async (input) => {
    try {
      return await withLease(() => handleProposeStyledIssue(read, submit, input));
    } catch (e) {
      return failure(e);
    }
  });

  server.registerTool('propose_issue_images', {
    description: 'Recompute preview_issue_images and submit the complete assignment set. No image bytes are modified.',
    annotations: proposalHints,
    inputSchema: PROPOSE_ISSUE_IMAGES_SCHEMA,
  }, async (input) => {
    try {
      return await withLease(() => handleProposeIssueImages(read, submit, input));
    } catch (e) {
      return failure(e);
    }
  });
}

export function registerProductionDrafts(
  server: McpServer,
  read: RepoReader,
  submit?: ProposalSubmitter,
) {
  registerTemplateAndStylePreviewTools(server, read, submit);
  registerImageAndRevisionPreviewTools(server, read, submit);
  if (submit) {
    registerDraftProposalTools(server, read, submit);
  }
}
