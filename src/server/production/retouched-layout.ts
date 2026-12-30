import { z } from 'zod';
import { LayoutSelection, ProposalHash } from '../../../packages/contracts/src/agent-proposals.ts';
import { inspectIdmlArchiveSession } from '../../../packages/idml-core/src/index.ts';
import { extractStoryParagraphsFromXml } from '../../../packages/idml-core/src/composer/index.ts';
import { analyzeStoryFlows } from '../../../packages/story-flow/src/graph.ts';
import type { ProjectRepository } from '../repository.ts';
import { eligibleStories, sourceForPlan, storyRef } from '../agent-layout.ts';
import { compileArticleForComposition } from '../compiled-manuscript-composition.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { issue, IssueError } from './issue.ts';
import {
  decodeSafeStoryXml,
  packageAndVerifyRetouchedCopy,
  patchStoryParagraphs,
  sha256Hex,
  throwRevisionConflict,
  validateChangeArticles,
  validateDistinctRetouchedSource,
  type RetouchEditRecord,
  type RetouchPreservedRecord,
} from './neon106/retouched-layout-helpers.ts';

export const RetouchSelection = LayoutSelection.extend({ approvedDigest: ProposalHash.optional() });

type CompiledIrBlock = Awaited<ReturnType<typeof compileArticleForComposition>>['compilation']['ir']['blocks'][number];
type ParagraphIrBlock = Extract<CompiledIrBlock, { kind: 'paragraph' }>;

function isParagraphBlock(block: CompiledIrBlock | undefined): block is ParagraphIrBlock {
  return block?.kind === 'paragraph';
}

function requireParagraphBlockPairs(
  beforeBlocks: readonly CompiledIrBlock[],
  afterBlocks: readonly CompiledIrBlock[],
  position: number,
): { beforeBlocks: ParagraphIrBlock[]; afterBlocks: ParagraphIrBlock[] } {
  const narrowedBefore: ParagraphIrBlock[] = new Array(beforeBlocks.length);
  const narrowedAfter: ParagraphIrBlock[] = new Array(afterBlocks.length);
  for (let i = beforeBlocks.length - 1; i >= 0; i--) {
    const before = beforeBlocks[i];
    const after = afterBlocks[i];
    if (!isParagraphBlock(before) || !isParagraphBlock(after)) {
      throwRevisionConflict(position, i + 1);
    }
    narrowedBefore[i] = before;
    narrowedAfter[i] = after;
  }
  return { beforeBlocks: narrowedBefore, afterBlocks: narrowedAfter };
}

function resolveTargetStoryXml(ctx: {
  session: Awaited<ReturnType<typeof inspectIdmlArchiveSession>>;
  eligible: ReturnType<typeof eligibleStories>;
  flows: ReturnType<typeof analyzeStoryFlows>;
  patched: Map<string, Buffer>;
  targetStoryId: string;
  position: number;
}): { filePath: string; xml: string } {
  const { session, eligible, flows, patched, targetStoryId, position } = ctx;
  const story = eligible.get(storyRef(session.report, targetStoryId))?.story;
  const hasVerifiedFlow = Boolean(
    story && flows.some((f) => f.storyId === story.storyId && f.status === 'verified-structural-chain' && f.orderedFrameIds.length),
  );
  if (!story || session.storiesById.get(story.storyId)?.length !== 1 || patched.has(story.filePath) || !hasVerifiedFlow) {
    throwRevisionConflict(position, 0);
  }
  const entry = session.entries.get(story.filePath);
  if (!entry) throwRevisionConflict(position, 0);
  return { filePath: story.filePath, xml: decodeSafeStoryXml(entry.buffer, position) };
}

function verifyPatchedParagraphs(
  xml: string,
  current: ReturnType<typeof extractStoryParagraphsFromXml>,
  expected: string[],
  position: number,
): void {
  const actual = extractStoryParagraphsFromXml(xml);
  const mismatch =
    actual.length !== current.length ||
    actual.some(
      (p, i) =>
        p.text !== expected[i] ||
        p.paragraphStyleId !== current[i].paragraphStyleId ||
        p.characterStyleId !== current[i].characterStyleId,
    );
  if (mismatch) throwRevisionConflict(position, 0);
}

export async function retouchedLayout(
  repo: ProjectRepository,
  input: z.infer<typeof RetouchSelection>,
  localReview = false,
) {
  const plan = issue(repo, input);
  const origin = plan.derivedFrom;
  if (origin?.purpose !== 'manuscript-revision' || !origin.changes.length) {
    throw new IssueError('REVISION_REQUIRED');
  }
  const { base, file, bytes } = validateDistinctRetouchedSource({
    repo,
    plan,
    origin,
    layoutFileId: input.layoutFileId,
    layoutSha256: input.layoutSha256,
  });

  const session = await inspectIdmlArchiveSession(bytes, { fileId: file.fileId, fileName: 'returned.idml' });
  if (session.report.status !== 'parsed' || session.sha256 !== file.sha256 || !session.entries.has('mimetype')) {
    throw new IssueError('RETURNED_IDML_UNREADABLE');
  }
  const eligible = eligibleStories(session.report);
  const flows = analyzeStoryFlows(session.report);
  const patched = new Map<string, Buffer>();
  let reviewBytes = 0;
  const edits: RetouchEditRecord[] = [];
  const preserved: RetouchPreservedRecord[] = [];

  for (const change of origin.changes) {
    const position = change.position;
    const { oldArticle, revisedArticle } = validateChangeArticles(base, plan, position);
    const { filePath, xml } = resolveTargetStoryXml({
      session,
      eligible,
      flows,
      patched,
      targetStoryId: oldArticle.targetStoryId!,
      position,
    });
    const original = sourceForPlan(repo, plan.projectId, oldArticle.articleId);
    const next = sourceForPlan(repo, plan.projectId, revisedArticle.articleId);
    if (original.file.sha256 !== change.originalSha256 || next.file.sha256 !== change.replacementSha256) {
      throwRevisionConflict(position, 0);
    }
    const before = await compileArticleForComposition({ article: original.article, sourceDocxBytes: original.bytes });
    const after = await compileArticleForComposition({ article: next.article, sourceDocxBytes: next.bytes });
    const current = extractStoryParagraphsFromXml(xml);
    const spans = [...xml.matchAll(/<ParagraphStyleRange(?:\s[^<>]*)?>[\s\S]*?<\/ParagraphStyleRange>/g)];
    const structureValid =
      before.compilation.ir.blocks.length === after.compilation.ir.blocks.length &&
      after.compilation.ir.blocks.length === current.length &&
      spans.length === current.length &&
      !before.coverage.requiresReview &&
      !after.coverage.requiresReview;
    if (!structureValid) throwRevisionConflict(position, 0);

    const { beforeBlocks, afterBlocks } = requireParagraphBlockPairs(
      before.compilation.ir.blocks,
      after.compilation.ir.blocks,
      position,
    );
    const updated = patchStoryParagraphs({
      xml,
      beforeBlocks,
      afterBlocks,
      current,
      spans,
      position,
      localReview,
      edits,
      preserved,
      reviewBytes,
    });
    reviewBytes = updated.reviewBytes;
    verifyPatchedParagraphs(updated.xml, current, updated.expected, position);
    patched.set(filePath, Buffer.from(updated.xml));
  }

  if (!edits.length) throw new IssueError('NO_TEXT_EDITS');
  const digest = fingerprint([
    plan,
    base,
    file.sha256,
    edits.map(({ position, paragraph, before, after }) => [position, paragraph, before, after]),
    preserved,
    [...patched.values()].map(sha256Hex),
  ]);
  if (!input.approvedDigest) {
    return {
      kind: 'preview' as const,
      digest,
      edits: edits.reverse(),
      preserved,
      nativeLayoutVerified: false,
      overset: 'not-measured',
      sourceUnchanged: true,
    };
  }
  if (input.approvedDigest !== digest) throw new IssueError('RESTART_REVISION_PREVIEW');
  return packageAndVerifyRetouchedCopy({ repo, session, patched, plan, base });
}
