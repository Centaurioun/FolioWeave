import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  LayoutSelection,
  ProposalHash,
  ProposalId,
  RevisionDraft,
} from '../../../../packages/contracts/src/agent-proposals.ts';
import { isIssueCompositionRecordComplete } from '../../../../packages/contracts/src/r14/issue-composition.ts';
import { loadLayout, sourceForPlan } from '../../agent-layout.ts';
import { continuationDraft } from '../../continuation-draft.ts';
import { prepareRevision } from '../../issue-revision.ts';
import {
  issue,
  IssueError,
  IssueKey,
  type Settings,
  Window,
  windowOf,
} from '../../production/issue.ts';
import { measuredPagePlan } from '../../production/native-pages.ts';
import { PagePolicy, planPages } from '../../production/pages.ts';
import { ProofGrant, requestProof } from '../../production/proof-channel.ts';
import { completedRun, RunSelection } from '../../production/run.ts';
import type { ProjectRepository } from '../../repository.ts';
import { StoryFlowReviewService } from '../../story-flow-service.ts';
import { wordReviewMaterial } from '../../word-review-material.ts';
import { proposalReply } from '../agent-proposals.ts';

export const ProofSelection = IssueKey.extend({
  compositionId: ProposalId,
  derivativeSha256: ProposalHash,
  grant: ProofGrant,
});

export type ProofSelectionInput = z.infer<typeof ProofSelection>;
export type ProofAction =
  | 'page'
  | 'package'
  | 'summary'
  | 'review'
  | 'spreads'
  | 'pagination'
  | 'status';

export type ProofRequester = (
  input: ProofSelectionInput,
  action: ProofAction,
  options?: { offset?: number; page?: number; minimumPpi?: number }
) => ReturnType<typeof requestProof>;

const PNG_MAGIC_HEX = '89504e470d0a1a0a';

const RENDERED_PNG_SCHEMA = z.object({
  png: z.string().max(4000000),
  page: z.number().int().positive(),
  pdfSha256: ProposalHash,
  sha256: ProposalHash,
});

const SPREAD_MAP_SCHEMA = z.object({
  pdfSha256: ProposalHash,
  items: z.array(
    z.object({
      spread: z.number().int().positive(),
      pages: z.array(z.number().int().positive()).min(1).max(16),
      truncated: z.boolean(),
    })
  ),
});

type WordMediaAsset = Awaited<ReturnType<typeof wordReviewMaterial>>['media'][number];
type IssueMediaRow = WordMediaAsset & { position: number; manuscriptSha256: string };
type IssuePlan = ReturnType<typeof issue>;
type PagePlacement = ReturnType<typeof planPages>['placements'][number];
type RevisionChange = Awaited<ReturnType<typeof prepareRevision>>['review']['changes'][number];
type ContinuationAlternative = Awaited<
  ReturnType<StoryFlowReviewService['continuation']>
>['result']['alternatives'][number];

export function isSupportedNodeVersion(version: string): boolean {
  const [major, minor, patch] = version.split('.').map(Number);
  return major === 22 && (minor > 23 || (minor === 23 && patch >= 3));
}

function appendArticleMedia(
  rows: IssueMediaRow[],
  counts: Map<string, number>,
  media: WordMediaAsset[],
  position: number,
  manuscriptSha256: string
): void {
  if (rows.length + media.length > 4000) throw new IssueError('USE_INDIVIDUAL_WORD_REVIEW');
  for (const asset of media) {
    if (asset.sha256) {
      counts.set(asset.sha256, (counts.get(asset.sha256) ?? 0) + asset.occurrences);
    }
    rows.push({ ...asset, position, manuscriptSha256 });
  }
}

function resolveMediaMatchStatus(
  row: IssueMediaRow,
  counts: Map<string, number>
): 'restricted' | 'unresolved' | 'unique' | 'ambiguous' {
  if (row.rights === 'restricted') return 'restricted';
  if (!row.sha256) return 'unresolved';
  if (!row.fileId && !row.projectMatches) return 'unresolved';
  if (counts.get(row.sha256) === 1 && row.projectMatches === 1) return 'unique';
  return 'ambiguous';
}

function classifyMediaCandidate(row: IssueMediaRow, counts: Map<string, number>) {
  const match = resolveMediaMatchStatus(row, counts);
  return {
    ...row,
    match,
    placementCandidate:
      match === 'unique'
        ? { position: row.position, fileId: row.fileId, sourceSha256: row.sha256 }
        : null,
  };
}

export async function collectIssueMediaResponse(
  repo: ProjectRepository,
  input: z.infer<ReturnType<typeof IssueKey.extend<typeof Window>>>,
  signal: AbortSignal
) {
  const plan = issue(repo, input);
  const rows: IssueMediaRow[] = [];
  const counts = new Map<string, number>();
  let bytes = 0;

  for (const article of [...plan.articles].sort((a, b) => a.position - b.position)) {
    if (signal.aborted) throw new IssueError('CANCELLED');
    const { file } = sourceForPlan(repo, plan.projectId, article.articleId);
    bytes += file.sizeBytes;
    if (bytes > 128 * 1024 * 1024) throw new IssueError('USE_INDIVIDUAL_WORD_REVIEW');
    const { media } = await wordReviewMaterial(repo, plan.projectId, file.fileId, file.sha256);
    appendArticleMedia(rows, counts, media, article.position, file.sha256);
  }

  const candidates = rows.map((row) => classifyMediaCandidate(row, counts));
  return {
    editorReviewRequired: true,
    rightsApproved: false,
    unique: candidates.filter((c) => c.match === 'unique').length,
    ...windowOf(candidates, input, plan, 8),
  };
}

function summarizePlanPagesResult(result: ReturnType<typeof planPages>) {
  return {
    complete: result.complete,
    unplaced: result.unplaced,
    allocated: result.allocated,
    cost: result.cost,
    firstConflicts: result.conflicts.slice(0, 5),
    conflictCount: result.conflicts.length,
  };
}

export function buildScheduleComparisonResponse(
  repo: ProjectRepository,
  input: z.infer<typeof IssueKey> & {
    offset: number;
    expectedSnapshot?: string;
    policy: Omit<z.infer<typeof PagePolicy>, 'scenario'>;
  }
) {
  const plan = issue(repo, input);
  const compact = planPages(plan, { ...input.policy, scenario: 'compact' });
  const conservative = planPages(plan, { ...input.policy, scenario: 'conservative' });
  const rows = [...plan.articles]
    .sort((a, b) => a.position - b.position)
    .map((article) => {
      const lower = compact.placements.find((p) => p.position === article.position);
      const upper = conservative.placements.find((p) => p.position === article.position);
      return {
        position: article.position,
        compact: lower ? [lower.start, lower.end] : null,
        conservative: upper ? [upper.start, upper.end] : null,
        moves: lower && upper ? lower.start !== upper.start : null,
        extraEstimatedPages: article.estimatedPages.max - article.estimatedPages.min,
        requiresPlacementReview: !lower || !upper,
      };
    });
  const recommendation = conservative.complete
    ? 'review-conservative'
    : compact.complete
      ? 'review-compact-risk'
      : 'review-constraints';
  return {
    ...windowOf(rows, input, [plan, input.policy]),
    budget: plan.targetPageBudget,
    compact: summarizePlanPagesResult(compact),
    conservative: summarizePlanPagesResult(conservative),
    recommendation,
    evidence: 'heuristic-unmeasured',
    nativeFitMeasured: false,
    editorApprovalRequired: true,
  };
}

function isConfirmedArticleBinding(
  article: ReturnType<typeof loadLayout>['plan']['articles'][number] | undefined,
  reportFileId: string
): article is ReturnType<typeof loadLayout>['plan']['articles'][number] & { targetStoryId: string } {
  return Boolean(
    article &&
      article.bindingStatus === 'confirmed' &&
      article.targetIssueFileId === reportFileId &&
      article.targetStoryId
  );
}

function isArticleOrSectionLocked(
  plan: ReturnType<typeof loadLayout>['plan'],
  article: ReturnType<typeof loadLayout>['plan']['articles'][number]
): boolean {
  if (article.locked) return true;
  return Boolean(
    plan.sectionConstraints?.some((s) => s.sectionId === article.sectionId && s.locked)
  );
}

function rankContinuationOptions(
  alternatives: ContinuationAlternative[],
  locked: boolean,
  room: number,
  reservedCount: number
) {
  return alternatives
    .map((option) => {
      const slots = option.proposedStructure.hypotheticalPageSlots.length;
      return {
        rank: option.rank,
        kind: option.kind,
        risk: option.oversetRisk,
        slots,
        withinPageLimit: !locked && slots <= room && !reservedCount,
      };
    })
    .sort((a, b) => Number(b.withinPageLimit) - Number(a.withinPageLimit) || a.rank - b.rank);
}

function shouldProposeContinuation(
  locked: boolean,
  room: number,
  reservedCount: number,
  options: ReturnType<typeof rankContinuationOptions>
): boolean {
  if (locked || room <= 0) return false;
  if (reservedCount > 0) return false;
  return options.some((o) => o.withinPageLimit && o.slots > 0);
}

function resolveOptionalContinuationDraft(
  repo: ProjectRepository,
  selection: z.infer<typeof LayoutSelection>,
  room: number
) {
  try {
    const draft = continuationDraft(repo, selection);
    if (draft.budget - draft.sourcePages <= room) {
      return { ...selection, expectedDigest: draft.digest };
    }
  } catch {
    /* Manual review for unsupported producers. */
  }
  return null;
}

export async function buildControlledFitResponse(
  repo: ProjectRepository,
  input: z.infer<typeof LayoutSelection> & {
    position: number;
    maximumAdditionalPages: number;
    reservedPages: z.infer<typeof PagePolicy.shape.reservedPages>;
  },
  settings: Settings
) {
  const { position, maximumAdditionalPages, reservedPages, ...selection } = input;
  const { plan, report } = loadLayout(repo, selection);
  const article = plan.articles.find((item) => item.position === position);
  if (!isConfirmedArticleBinding(article, report.fileId)) {
    throw new IssueError('CONFIRMED_BINDING_REQUIRED');
  }
  const { file } = sourceForPlan(repo, plan.projectId, article.articleId);
  const locked = isArticleOrSectionLocked(plan, article);
  const query = {
    planId: plan.planId,
    articleId: article.articleId,
    idmlFileId: report.fileId,
    storyId: article.targetStoryId,
    expectedPlanVersion: plan.version,
    expectedIdmlSha256: report.sha256,
    expectedArticleSha256: file.sha256,
  };
  const flow = new StoryFlowReviewService(repo);
  const analysis = await flow.analyze(plan.projectId, query);
  const { result } = await flow.continuation(plan.projectId, {
    ...query,
    expectedPlanDigest: analysis.planDigest,
  });
  const room = Math.min(maximumAdditionalPages, Math.max(0, plan.targetPageBudget - report.counts.pages));
  const options = rankContinuationOptions(result.alternatives, locked, room, reservedPages.length);
  const continuation = shouldProposeContinuation(locked, room, reservedPages.length, options)
    ? resolveOptionalContinuationDraft(repo, selection, room)
    : null;

  return {
    position,
    locked,
    room,
    options: options.slice(0, 10),
    total: options.length,
    continuation,
    next: continuation && settings.proposals ? 'propose_continuation_draft' : 'editor-review',
    requiresApproval: true,
    fit: 'heuristic-unmeasured',
    overset: 'not-measured',
    textChangesAllowed: false,
  };
}

function buildRevisionImpactRow(
  article: IssuePlan['articles'][number],
  beforePlacements: PagePlacement[],
  afterPlacements: PagePlacement[],
  changes: RevisionChange[]
) {
  const prior = beforePlacements.find((p) => p.position === article.position);
  const next = afterPlacements.find((p) => p.position === article.position);
  const change = changes.find((c) => c.position === article.position);
  const shifted = prior && next ? prior.start !== next.start || prior.end !== next.end : null;
  return {
    position: article.position,
    changed: Boolean(change),
    prior,
    next,
    placementUnknown: !prior || !next,
    shifted,
    formattingRanges: change?.formatting,
    inspectObjects: change?.inspectObjects,
    notesChanged: change?.notesChanged,
  };
}

export async function buildRevisionImpactResponse(
  repo: ProjectRepository,
  input: z.infer<typeof RevisionDraft> & {
    offset: number;
    expectedSnapshot?: string;
    policy?: z.infer<typeof PagePolicy>;
  }
) {
  const { offset, expectedSnapshot, policy, ...selection } = input;
  const original = issue(repo, selection);
  const revised = await prepareRevision(repo, selection);
  const rules = policy ?? PagePolicy.parse({});
  const before = planPages(original, rules);
  const after = planPages(revised.plan, rules);
  const rows = original.articles
    .map((a) => buildRevisionImpactRow(a, before.placements, after.placements, revised.review.changes))
    .filter((a) => a.changed || a.shifted || a.placementUnknown);

  return {
    ...windowOf(rows, { offset, expectedSnapshot }, [revised.digest, rules]),
    expectedDigest: revised.digest,
    affectedImages: revised.review.affectedImages,
    conflicts: after.conflicts.slice(0, 8),
    originalPreserved: true,
    manualLayoutCompared: false,
    fit: 'heuristic-unmeasured',
    requiresEditorApproval: true,
  };
}

export function isMatchingProofComposition(
  record: ReturnType<ProjectRepository['getIssueComposition']>,
  plan: ReturnType<typeof issue>,
  derivativeSha256: string
): boolean {
  if (!isIssueCompositionRecordComplete(record)) return false;
  if (record.planId !== plan.planId || record.planVersion !== plan.version) return false;
  return record.projectId === plan.projectId && record.derivativeSha256 === derivativeSha256;
}

function assertPngIntegrity(pngBase64: string, expectedSha256: string): void {
  const bytes = Buffer.from(pngBase64, 'base64');
  if (bytes.subarray(0, 8).toString('hex') !== PNG_MAGIC_HEX) throw new Error('PNG_MAGIC_MISMATCH');
  if (createHash('sha256').update(bytes).digest('hex') !== expectedSha256) {
    throw new Error('PNG_SHA_MISMATCH');
  }
}

export function verifyRenderedPngData(
  response: Awaited<ReturnType<typeof requestProof>>,
  expectedPage: number,
  expectedPdfSha256?: string
) {
  const image = RENDERED_PNG_SCHEMA.parse(response.data);
  if (!response.allowPages || image.page !== expectedPage) throw new Error('PAGE_MISMATCH');
  if (expectedPdfSha256 && image.pdfSha256 !== expectedPdfSha256) throw new Error('PDF_MISMATCH');
  assertPngIntegrity(image.png, image.sha256);
  return image;
}

function selectRequestedSpreadGroup(
  data: unknown,
  input: { spread: number; pdfSha256: string; offset: number }
) {
  const spread = SPREAD_MAP_SCHEMA.parse(data);
  const group = spread.items[0];
  if (spread.pdfSha256 !== input.pdfSha256) return null;
  if (!group || group.spread !== input.spread) return null;
  if (input.offset >= group.pages.length) return null;
  return group;
}

async function loadSpreadPageImages(
  proof: ProofRequester,
  input: ProofSelectionInput & { pdfSha256: string },
  pages: number[]
) {
  const images = [];
  const hashes = [];
  let size = 0;
  for (const page of pages) {
    const response = await proof(input, 'page', { offset: 0, page });
    const image = verifyRenderedPngData(response, page, input.pdfSha256);
    size += image.png.length;
    if (size > 4000000) break;
    hashes.push({ page, sha256: image.sha256 });
    images.push({ type: 'image' as const, mimeType: 'image/png', data: image.png });
  }
  return { images, hashes };
}

export async function buildSpreadPreviewResult(
  proof: ProofRequester,
  input: ProofSelectionInput & { spread: number; pdfSha256: string; offset: number }
) {
  const map = await proof(input, 'spreads', { offset: input.spread - 1 });
  if (!map.allowPages) throw new Error();
  const group = selectRequestedSpreadGroup(map.data, input);
  if (!group) return proposalReply('RESTART_SPREAD_SELECTION', true);
  if (group.truncated) return proposalReply('USE_INDIVIDUAL_PROOF_PAGES', true);

  const pages = group.pages.slice(input.offset, input.offset + 2);
  const { images, hashes } = await loadSpreadPageImages(proof, input, pages);
  const end = input.offset + images.length;
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          spread: input.spread,
          pdfSha256: input.pdfSha256,
          proof: 'rendered-pdf-pages',
          pages: hashes,
          nextOffset: end < group.pages.length ? end : null,
          printReady: false,
          publicationApproved: false,
        }),
      },
      ...images,
    ],
  };
}

export async function buildIssueRunReviewResponse(
  settings: Settings,
  read: () => Promise<ProjectRepository>,
  proof: ProofRequester,
  input: z.infer<typeof RunSelection> & {
    offset: number;
    expectedSnapshot?: string;
    grant: z.infer<typeof ProofGrant>;
  }
) {
  const { grant, offset, expectedSnapshot, ...key } = input;
  const repo = await read();
  const run = await completedRun(settings.root, repo, key);
  const { compositionId, derivativeSha256 } = run.selection;
  if (!compositionId || !derivativeSha256) {
    throw new IssueError('APPLIED_COMPOSITION_REQUIRED');
  }
  const selection: ProofSelectionInput = {
    ...run.selection,
    compositionId,
    derivativeSha256,
    grant,
  };
  const measured = await proof(selection, 'pagination');
  const pages = measuredPagePlan(run.plan, run.policy, measured.data);
  const review = await proof(selection, 'review', { offset: 0, minimumPpi: run.minimumPpi });
  const findings = z
    .object({
      pdfSha256: ProposalHash,
      total: z.number().int().nonnegative(),
      items: z.array(z.unknown()).max(12),
      nextOffset: z.number().int().positive().nullable(),
    })
    .parse(review.data);
  if (findings.pdfSha256 !== pages.summary.pdfSha256) throw new IssueError('PROOF_CHANGED');
  const rows = pages.rows.filter((row) => row.findings.length || ('shifted' in row && row.shifted));
  issue(await read(), run.selection);
  const needsEditorReview = Boolean(findings.total || rows.length || pages.summary.issues.length);
  return {
    ...run.selection,
    ...pages.summary,
    runRef: key.runRef,
    deferredImages: run.deferredImages,
    ...windowOf(rows, { offset, expectedSnapshot }, [key, run.selection, pages.summary]),
    nativeFindings: findings.total,
    firstFindings: findings.items,
    moreFindingsOffset: findings.nextOffset,
    moreFindingsTool: 'review_native_proof',
    minimumPpi: run.minimumPpi,
    pageSharingEnabled: review.allowPages,
    next: needsEditorReview ? 'editor-review' : 'editor-final-inspection',
    publicationApproved: false,
  };
}
