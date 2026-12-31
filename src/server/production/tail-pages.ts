import JSZip from 'jszip';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { isIssueCompositionRecordComplete, type IssueCompositionRecordV2 } from '../../../packages/contracts/src/r14/issue-composition.ts';
import { ProposalHash } from '../../../packages/contracts/src/agent-proposals.ts';
import { inspectIdmlArchiveSession } from '../../../packages/idml-core/src/index.ts';
import {
  allocateMultiFrameSlots,
  composeMultiFrameIdmlPackage,
  extractStoryParagraphsFromXml,
} from '../../../packages/idml-core/src/composer/multi-frame.ts';
import { analyzeStoryFlows } from '../../../packages/story-flow/src/graph.ts';
import { eligibleStories, storyRef } from '../agent-layout.ts';
import { LocalArtifactStore } from '../artifact-store.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { editorialDelivery } from '../editorial-delivery.ts';
import type { ProjectRepository } from '../repository.ts';
import { ContentSelection, contentLedger } from './content.ts';
import { issue, IssueError } from './issue.ts';

export const TailPages = ContentSelection.pick({
  projectId: true,
  planId: true,
  expectedVersion: true,
  compositionId: true,
  derivativeSha256: true,
})
  .extend({
    count: z.number().int().min(1).max(4),
    approvedDigest: ProposalHash.optional(),
  })
  .strict();

type IdmlSession = Awaited<ReturnType<typeof inspectIdmlArchiveSession>>;
type IssuePlan = ReturnType<typeof issue>;
type FlowInfo = ReturnType<typeof analyzeStoryFlows>[number];
type TextFrame = IdmlSession['report']['textFrames'][number];
type DocPage = IdmlSession['report']['spreads'][number]['pages'][number];

function isBoundsInsidePage(
  box: NonNullable<TextFrame['worldBounds']>,
  pageBox: NonNullable<DocPage['worldBounds']>,
): boolean {
  if (box.top < pageBox.top || box.bottom > pageBox.bottom) return false;
  if (box.left < pageBox.left || box.right > pageBox.right) return false;
  return box.bottom > box.top && box.right > box.left;
}

function validateTailGeometry(ctx: {
  session: IdmlSession;
  derivativeSha256: string;
  storyId: string;
  count: number;
  targetPageBudget: number;
}): {
  story: NonNullable<ReturnType<typeof eligibleStories> extends Map<unknown, infer V> ? V : never>['story'];
  flow: FlowInfo;
  spreads: IdmlSession['report']['spreads'];
  pages: DocPage[];
  frame: TextFrame;
  box: NonNullable<TextFrame['worldBounds']>;
  pageBox: NonNullable<DocPage['worldBounds']>;
} {
  const { session, derivativeSha256, storyId, count, targetPageBudget } = ctx;
  const { report } = session;
  const story = eligibleStories(report).get(storyRef(report, storyId))?.story;
  const flow = analyzeStoryFlows(report).find((f) => f.storyId === storyId);
  const spreads = report.spreads.filter((s) => s.spreadType === 'document-spread');
  const pages = spreads.flatMap((s) => s.pages);
  const tail = pages.at(-1);
  const frame = report.textFrames.find((f) => f.frameId === flow?.orderedFrameIds.at(-1));
  const box = frame?.worldBounds;
  const pageBox = tail?.worldBounds;

  const sessionReady =
    session.sha256 === derivativeSha256 &&
    report.status === 'parsed' &&
    Boolean(story) &&
    flow?.status === 'verified-structural-chain';
  const frameReady =
    Boolean(tail && frame && box && pageBox) &&
    frame!.pageId === tail!.pageId &&
    frame!.isVisible &&
    !frame!.nestingDepth &&
    frame!.resolutionConfidence === 'exact';
  const pagesReady =
    pages.length === report.counts.pages &&
    pages.length + count <= targetPageBudget &&
    !pages.some((page, i) => page.name !== String(i + 1));

  if (!sessionReady || !frameReady || !pagesReady) {
    throw new IssueError('TAIL_GEOMETRY_OR_BUDGET_UNAVAILABLE');
  }
  if (!isBoundsInsidePage(box!, pageBox!) || (frame!.columnCount ?? 1) > 6) {
    throw new IssueError('TAIL_GEOMETRY_OR_BUDGET_UNAVAILABLE');
  }
  return { story: story!, flow: flow!, spreads, pages, frame: frame!, box: box!, pageBox: pageBox! };
}

async function assembleContinuedArchive(ctx: {
  session: IdmlSession;
  generated: IdmlSession;
  additions: Set<string>;
  terminal: string;
}): Promise<Buffer> {
  const { session, generated, additions, terminal } = ctx;
  // Use only the generated page registrations, terminal link and new spreads. Keep all Story bytes.
  const zip = new JSZip();
  const paths = [...session.entries.keys(), ...additions].sort(
    (a, b) => Number(b === 'mimetype') - Number(a === 'mimetype'),
  );
  for (const entryPath of paths) {
    const changed = entryPath === terminal || entryPath === 'designmap.xml' || additions.has(entryPath);
    const entry = (changed ? generated : session).entries.get(entryPath);
    if (!entry) throw new IssueError('MISSING_TAIL_ENTRY');
    zip.file(entryPath, entry.buffer, {
      date: new Date('2000-01-01T00:00:00Z'),
      createFolders: false,
      compression: entryPath === 'mimetype' ? 'STORE' : 'DEFLATE',
    });
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

function assertContinuationChainValid(ctx: {
  output: IdmlSession;
  storyId: string;
  pages: DocPage[];
  frames: ReturnType<typeof allocateMultiFrameSlots>;
  existingFrameCount: number;
}): void {
  const { output, storyId, pages, frames, existingFrameCount } = ctx;
  const chain = analyzeStoryFlows(output.report).find((f) => f.storyId === storyId);
  const ordered = output.report.spreads
    .filter((s) => s.spreadType === 'document-spread')
    .flatMap((s) => s.pages.map((p) => p.pageId));
  const chainValid =
    output.report.status === 'parsed' &&
    chain?.status === 'verified-structural-chain' &&
    fingerprint(chain.orderedFrameIds) === fingerprint(frames.map((f) => f.frameId));
  const expectedPages = [...pages.map((p) => p.pageId), ...frames.slice(existingFrameCount).map((f) => f.pageId)];
  if (!chainValid || fingerprint(ordered) !== fingerprint(expectedPages)) {
    throw new IssueError('CONTINUATION_CHAIN_CHANGED');
  }
}

function assertTailContinuationEligible(
  plan: IssuePlan,
  record: ReturnType<ProjectRepository['getIssueComposition']>,
  last: IssuePlan['articles'][number],
): asserts record is IssueCompositionRecordV2 & {
  derivativeArtifactId: string;
  qcArtifactId: string;
} {
  if (!last.targetStoryId || last.locked || plan.sectionConstraints?.length || plan.plannedImages?.length) {
    throw new IssueError('MANUAL_CONTINUATION_REQUIRED');
  }
  if (!isIssueCompositionRecordComplete(record) || !record.derivativeArtifactId || !record.qcArtifactId) {
    throw new IssueError('MANUAL_CONTINUATION_REQUIRED');
  }
}

export async function tailPages(root: string, repo: ProjectRepository, input: z.infer<typeof TailPages>) {
  const plan = issue(repo, input);
  const record = repo.getIssueComposition(input.compositionId);
  const last = [...plan.articles].sort((a, b) => b.position - a.position)[0];
  assertTailContinuationEligible(plan, record, last);
  const storyId = last.targetStoryId!;

  await contentLedger(root, repo, { ...input, offset: 0 });
  const reader = await LocalArtifactStore.openProductionReader(join(root, 'artifacts-v1'));
  const source = await reader.read(record.derivativeArtifactId);
  const session = await inspectIdmlArchiveSession(source, { fileId: 'tail-source', fileName: 'source.idml' });

  const { story, flow, spreads, pages, frame, box, pageBox } = validateTailGeometry({
    session,
    derivativeSha256: input.derivativeSha256,
    storyId,
    count: input.count,
    targetPageBudget: plan.targetPageBudget,
  });

  const frames = allocateMultiFrameSlots({
    report: session.report,
    existingFrameIds: flow.orderedFrameIds,
    newFrameCount: input.count,
    templatePageBounds: [0, 0, pageBox.bottom - pageBox.top, pageBox.right - pageBox.left],
    templateFrameBounds: [box.top - pageBox.top, box.left - pageBox.left, box.bottom - pageBox.top, box.right - pageBox.left],
    columnCount: frame.columnCount ?? 1,
    startPageNumber: pages.length + 1,
    oneFramePerNewSpread: true,
  });
  const digest = fingerprint([plan, record.requestDigest, session.sha256, frames]);
  if (!input.approvedDigest) {
    return {
      kind: 'preview' as const,
      digest,
      position: last.position,
      currentPages: pages.length,
      newPages: pages.length + input.count,
      columns: frame.columnCount ?? 1,
      masterInherited: false,
      nativeLayoutVerified: false,
      overset: 'not-measured',
      editorApprovalRequired: true,
    };
  }
  if (digest !== input.approvedDigest) throw new IssueError('STALE_TAIL_PREVIEW');

  const original = session.entries.get(story.filePath);
  if (!original) throw new IssueError('STORY_MISSING');
  const draft = await composeMultiFrameIdmlPackage({
    source,
    storyId,
    frames,
    paragraphs: extractStoryParagraphsFromXml(original.buffer.toString('utf8')),
  });
  const generated = await inspectIdmlArchiveSession(draft.buffer, { fileId: 'tail-template', fileName: 'draft.idml' });
  const additions = new Set(draft.addedSpreadPaths);
  const hasCollision =
    additions.size !== input.count ||
    [...additions].some((p) => session.entries.has(p) || !p.startsWith('Spreads/') || !generated.entries.has(p));
  if (hasCollision) throw new IssueError('SPREAD_COLLISION');

  const bytes = await assembleContinuedArchive({
    session,
    generated,
    additions,
    terminal: spreads.at(-1)!.filePath,
  });
  const output = await inspectIdmlArchiveSession(bytes, { fileId: 'tail-output', fileName: 'continued.idml' });
  assertContinuationChainValid({ output, storyId, pages, frames, existingFrameCount: flow.orderedFrameIds.length });

  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await editorialDelivery(repo, record, await reader.read(record.qcArtifactId), bytes, sha256);
  if (fingerprint(issue(repo, input)) !== fingerprint(plan)) throw new IssueError('STALE_PLAN_VERSION');
  return { kind: 'copy' as const, bytes, sha256, validationStatus: 'structural' as const };
}
