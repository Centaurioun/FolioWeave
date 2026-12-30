import { createHash } from 'node:crypto';
import { z } from 'zod';
import { inspectIdmlArchiveSession } from '../../packages/idml-core/src/index.ts';
import { extractStoryParagraphsFromXml } from '../../packages/idml-core/src/composer/index.ts';
import { analyzeStoryFlows } from '../../packages/story-flow/src/graph.ts';
import { ProposalHash, ProposalId } from '../../packages/contracts/src/agent-proposals.ts';
import { SafeIssuePlanIdSchema } from '../../packages/contracts/src/index.ts';
import { eligibleStories, sourceForPlan } from './agent-layout.ts';
import { compileArticleForComposition } from './compiled-manuscript-composition.ts';
import type { ProjectRepository } from './repository.ts';

export const ReturnedIdmlSelection = z.object({
  projectId: ProposalId, planId: SafeIssuePlanIdSchema, expectedVersion: z.number().int().positive(),
  position: z.number().int().positive(), sourceSha256: ProposalHash,
  layoutFileId: ProposalId, layoutSha256: ProposalHash, storyRef: ProposalHash,
}).strict();

function firstDifference(left: string, right: string) {
  let at = 0, points = 0;
  while (at < left.length && at < right.length && left.codePointAt(at) === right.codePointAt(at)) {
    at += left.codePointAt(at)! > 65535 ? 2 : 1;
    points++;
  }
  return points;
}

export async function returnedIdmlReview(repo: ProjectRepository, input: z.infer<typeof ReturnedIdmlSelection>) {
  const plan = repo.getIssuePlan(input.planId);
  const item = plan?.articles.find(a => a.position === input.position);
  const file = repo.getFile(input.layoutFileId);
  const bytes = repo.getFileBuffer(input.layoutFileId);
  if (!plan || !item || plan.projectId !== input.projectId || plan.version !== input.expectedVersion ||
      plan.isSampleData || !file || file.kind !== 'idml' || file.status !== 'parsed' || file.isSampleData ||
      file.projectId !== plan.projectId || file.sha256 !== input.layoutSha256 || !bytes ||
      bytes.length !== file.sizeBytes || createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
    throw new Error('IDML_COMPARE_SOURCE_CHANGED');
  }
  const source = sourceForPlan(repo, plan.projectId, item.articleId);
  if (source.file.sha256 !== input.sourceSha256) throw new Error('MANUSCRIPT_CHANGED');
  const session = await inspectIdmlArchiveSession(bytes, { fileId: file.fileId, fileName: 'review.idml' });
  const story = eligibleStories(session.report).get(input.storyRef)?.story;
  const flow = story && analyzeStoryFlows(session.report).find(f => f.storyId === story.storyId);
  if (!story || session.report.status !== 'parsed' || session.sha256 !== file.sha256 ||
      flow?.status !== 'verified-structural-chain' || !flow.orderedFrameIds.length ||
      session.storiesById.get(story.storyId)?.length !== 1) throw new Error('IDML_COMPARE_TARGET_REQUIRED');
  const entry = session.entries.get(story.filePath);
  if (!entry) throw new Error('IDML_COMPARE_TARGET_REQUIRED');
  const actual = extractStoryParagraphsFromXml(entry.buffer.toString('utf8'));
  const compiled = await compileArticleForComposition({ article: source.article, sourceDocxBytes: source.bytes });
  const expected = compiled.compilation.ir.blocks;
  const differences = [];
  for (let i = 0; i < Math.max(expected.length, actual.length); i++) {
    const block = expected[i], output = actual[i];
    if (block && block.kind !== 'paragraph') {
      differences.push({ position: i + 1, reason: 'unsupported-source-block' });
      continue;
    }
    if (!block || !output) {
      differences.push({ position: i + 1, reason: block ? 'missing-at-position' : 'extra-at-position' });
      continue;
    }
    const text = block.text.replace(/\r\n?|\n/g, '\u2028');
    if (text !== output.text) {
      differences.push({ position: i + 1, reason: 'text-differs',
        firstDifferentCodePoint: firstDifference(text, output.text) + 1,
        sourceLength: Array.from(text).length, outputLength: Array.from(output.text).length,
        whitespaceOnly: text.replace(/\s/gu, '') === output.text.replace(/\s/gu, ''),
        canonicalEquivalence: text.normalize('NFC') === output.text.normalize('NFC') });
    }
  }
  return { sourceBlocks: expected.length, outputParagraphs: actual.length, position: input.position,
    differences, sourceFindingGroups: compiled.coverage.findings.length,
    sourceDisposition: compiled.lossReport.overallDisposition,
    paragraphTextMatches: expected.length > 0 && !differences.length && !compiled.coverage.requiresReview,
    styleEquivalenceVerified: false, placementVerified: false, nativeLayoutVerified: false,
    storySelectedByCaller: true, evidence: 'structural-paragraph-text' };
}
