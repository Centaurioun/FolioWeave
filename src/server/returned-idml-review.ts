import { createHash } from 'node:crypto';
import { z } from 'zod';
import { inspectIdmlArchiveSession } from '../../packages/idml-core/src/index.ts';
import { extractStoryParagraphsFromXml } from '../../packages/idml-core/src/composer/index.ts';
import { analyzeStoryFlows } from '../../packages/story-flow/src/graph.ts';
import { ProposalHash, ProposalId } from '../../packages/contracts/src/agent-proposals.ts';
import { SafeIssuePlanIdSchema } from '../../packages/contracts/src/r14/issue-plan.ts';
import { eligibleStories, sourceForPlan } from './agent-layout.ts';
import { compileArticleForComposition } from './compiled-manuscript-composition.ts';
import type { ProjectRepository } from './repository.ts';

export const ReturnedIdmlSelection = z.object({
  projectId: ProposalId, planId: SafeIssuePlanIdSchema, expectedVersion: z.number().int().positive(),
  position: z.number().int().positive(), sourceSha256: ProposalHash,
  layoutFileId: ProposalId, layoutSha256: ProposalHash, storyRef: ProposalHash,
}).strict();

type ReturnedIdmlInput = z.infer<typeof ReturnedIdmlSelection>;
type ArchiveSession = Awaited<ReturnType<typeof inspectIdmlArchiveSession>>;
type ExtractedParagraph = ReturnType<typeof extractStoryParagraphsFromXml>[number];
type CompiledBlock = Awaited<ReturnType<typeof compileArticleForComposition>>['compilation']['ir']['blocks'][number];
type IssuePlan = NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>;
type PlanArticle = IssuePlan['articles'][number];
type UploadedFile = NonNullable<ReturnType<ProjectRepository['getFile']>>;

type ReturnedIdmlDifference =
  | { position: number; reason: 'unsupported-source-block' }
  | { position: number; reason: 'missing-at-position' | 'extra-at-position' }
  | {
      position: number;
      reason: 'text-differs';
      firstDifferentCodePoint: number;
      sourceLength: number;
      outputLength: number;
      whitespaceOnly: boolean;
      canonicalEquivalence: boolean;
    };

function codePointsMatchAt(left: string, right: string, offset: number): boolean {
  if (offset >= left.length || offset >= right.length) return false;
  return left.codePointAt(offset) === right.codePointAt(offset);
}

function firstDifference(left: string, right: string): number {
  let at = 0;
  let points = 0;
  while (codePointsMatchAt(left, right, at)) {
    at += left.codePointAt(at)! > 65535 ? 2 : 1;
    points++;
  }
  return points;
}

function isValidPlanForInput(plan: IssuePlan | undefined, input: ReturnedIdmlInput): plan is IssuePlan {
  if (!plan || plan.isSampleData) return false;
  if (plan.projectId !== input.projectId) return false;
  return plan.version === input.expectedVersion;
}

function isValidLayoutFile(
  file: UploadedFile | undefined,
  projectId: string,
  expectedSha256: string,
): file is UploadedFile {
  if (!file || file.isSampleData) return false;
  if (file.kind !== 'idml' || file.status !== 'parsed') return false;
  return file.projectId === projectId && file.sha256 === expectedSha256;
}

function isMatchingFileBytes(bytes: Buffer | undefined, file: UploadedFile): bytes is Buffer {
  if (!bytes || bytes.length !== file.sizeBytes) return false;
  return createHash('sha256').update(bytes).digest('hex') === file.sha256;
}

function resolveValidatedCompareSources(
  repo: ProjectRepository,
  input: ReturnedIdmlInput,
): { plan: IssuePlan; item: PlanArticle; file: UploadedFile; bytes: Buffer } {
  const plan = repo.getIssuePlan(input.planId);
  const item = plan?.articles.find((a) => a.position === input.position);
  const file = repo.getFile(input.layoutFileId);
  const bytes = repo.getFileBuffer(input.layoutFileId);
  if (!isValidPlanForInput(plan, input) || !item) {
    throw new Error('IDML_COMPARE_SOURCE_CHANGED');
  }
  if (!isValidLayoutFile(file, plan.projectId, input.layoutSha256) || !isMatchingFileBytes(bytes, file)) {
    throw new Error('IDML_COMPARE_SOURCE_CHANGED');
  }
  return { plan, item, file, bytes };
}

function isValidStoryFlow(session: ArchiveSession, storyId: string): boolean {
  if (session.storiesById.get(storyId)?.length !== 1) return false;
  const flow = analyzeStoryFlows(session.report).find((f) => f.storyId === storyId);
  if (!flow || flow.status !== 'verified-structural-chain') return false;
  return flow.orderedFrameIds.length > 0;
}

function resolveVerifiedStoryBuffer(
  session: ArchiveSession,
  fileSha256: string,
  storyRef: string,
): Buffer {
  if (session.report.status !== 'parsed' || session.sha256 !== fileSha256) {
    throw new Error('IDML_COMPARE_TARGET_REQUIRED');
  }
  const story = eligibleStories(session.report).get(storyRef)?.story;
  if (!story || !isValidStoryFlow(session, story.storyId)) {
    throw new Error('IDML_COMPARE_TARGET_REQUIRED');
  }
  const entry = session.entries.get(story.filePath);
  if (!entry) throw new Error('IDML_COMPARE_TARGET_REQUIRED');
  return entry.buffer;
}

function buildTextDifference(
  position: number,
  expectedText: string,
  outputText: string,
): ReturnedIdmlDifference {
  return {
    position,
    reason: 'text-differs',
    firstDifferentCodePoint: firstDifference(expectedText, outputText) + 1,
    sourceLength: Array.from(expectedText).length,
    outputLength: Array.from(outputText).length,
    whitespaceOnly: expectedText.replace(/\s/gu, '') === outputText.replace(/\s/gu, ''),
    canonicalEquivalence: expectedText.normalize('NFC') === outputText.normalize('NFC'),
  };
}

function compareParagraphPosition(
  index: number,
  block: CompiledBlock | undefined,
  output: ExtractedParagraph | undefined,
): ReturnedIdmlDifference | null {
  const position = index + 1;
  if (block && block.kind !== 'paragraph') {
    return { position, reason: 'unsupported-source-block' };
  }
  if (!block || !output) {
    return { position, reason: block ? 'missing-at-position' : 'extra-at-position' };
  }
  const text = block.text.replace(/\r\n?|\n/g, '\u2028');
  if (text !== output.text) {
    return buildTextDifference(position, text, output.text);
  }
  return null;
}

function compareCompiledParagraphs(
  expected: readonly CompiledBlock[],
  actual: readonly ExtractedParagraph[],
): ReturnedIdmlDifference[] {
  const differences: ReturnedIdmlDifference[] = [];
  const total = Math.max(expected.length, actual.length);
  for (let i = 0; i < total; i++) {
    const diff = compareParagraphPosition(i, expected[i], actual[i]);
    if (diff) differences.push(diff);
  }
  return differences;
}

export async function returnedIdmlReview(repo: ProjectRepository, input: ReturnedIdmlInput) {
  const { plan, item, file, bytes } = resolveValidatedCompareSources(repo, input);
  const source = sourceForPlan(repo, plan.projectId, item.articleId);
  if (source.file.sha256 !== input.sourceSha256) throw new Error('MANUSCRIPT_CHANGED');

  const session = await inspectIdmlArchiveSession(bytes, { fileId: file.fileId, fileName: 'review.idml' });
  const storyBuffer = resolveVerifiedStoryBuffer(session, file.sha256, input.storyRef);
  const actual = extractStoryParagraphsFromXml(storyBuffer.toString('utf8'));
  const compiled = await compileArticleForComposition({ article: source.article, sourceDocxBytes: source.bytes });
  const expected = compiled.compilation.ir.blocks;
  const differences = compareCompiledParagraphs(expected, actual);

  return {
    sourceBlocks: expected.length,
    outputParagraphs: actual.length,
    position: input.position,
    differences,
    sourceFindingGroups: compiled.coverage.findings.length,
    sourceDisposition: compiled.lossReport.overallDisposition,
    paragraphTextMatches: expected.length > 0 && !differences.length && !compiled.coverage.requiresReview,
    styleEquivalenceVerified: false,
    placementVerified: false,
    nativeLayoutVerified: false,
    storySelectedByCaller: true,
    evidence: 'structural-paragraph-text',
  };
}
