import type { ValidatedArchiveSession } from '../../../packages/idml-core/src/index.ts';
import type { analyzeStoryFlows } from '../../../packages/story-flow/src/graph.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import type { CompiledArticleArtifact } from '../compiled-manuscript-composition.ts';
import { revisionStructure } from '../neon106/word-transfer-xml.ts';
import { IssueError } from './issue.ts';
import { projectNativeWordStructures } from './native-word-structures.ts';
import { throwRevisionConflict, type RetouchEditRecord, type RetouchPreservedRecord } from './neon106/retouched-layout-helpers.ts';
import { readStructuredRevisionReference } from './revision-idml-structures.ts';
import { editableRevisionText, nativeRevisionText, protectedRevisionBlock } from './revision-native-structures.ts';

type Pair = {
  original: { bytes: Buffer };
  next: { bytes: Buffer };
  before: CompiledArticleArtifact;
  after: CompiledArticleArtifact;
};

export function requiresStructuredRevision(artifact: CompiledArticleArtifact) {
  return artifact.coverage.requiresReview || artifact.compilation.ir.blocks.some(block =>
    block.kind !== 'paragraph' || block.noteReferences.length || block.media.length);
}

async function projectPair(pair: Pair, position: number) {
  try {
    const before = await projectNativeWordStructures(pair.original.bytes, pair.before, { templateTypography: true });
    const after = await projectNativeWordStructures(pair.next.bytes, pair.after, { templateTypography: true });
    if (before.length !== after.length) throw new Error('COUNT_CHANGED');
    return { before, after };
  } catch {
    throwRevisionConflict(position, 0);
  }
}

async function assertSameSourceStructure(pair: Pair, position: number) {
  // Only direct body text can differ. Bind nested box XML, cell runs,
  // note parts, paragraph properties and every other package part too.
  try {
    const before = await revisionStructure(pair.original.bytes);
    const after = await revisionStructure(pair.next.bytes);
    if (before !== after) throw new Error('STRUCTURE_CHANGED');
  } catch {
    throwRevisionConflict(position, 0);
  }
}

type Projection = Awaited<ReturnType<typeof projectNativeWordStructures>>;
function assertSameBlockStructure(before: Projection, after: Projection, position: number) {
  const existing = new Set(before.map(nativeRevisionText));
  before.forEach((block, i) => {
    const next = after[i];
    if (fingerprint(block) === fingerprint(next)) return;
    if (protectedRevisionBlock(block) || protectedRevisionBlock(next)) throwRevisionConflict(position, i + 1);
    if (!editableRevisionText(block.text) || !editableRevisionText(next.text)) throwRevisionConflict(position, i + 1);
    if (existing.has(nativeRevisionText(next)) || block.styleName !== next.styleName) throwRevisionConflict(position, i + 1);
  });
}

export async function validateRevisionProjection(compiled: Pair, position: number) {
  const { before, after } = await projectPair(compiled, position);
  assertSameBlockStructure(before, after, position);
  await assertSameSourceStructure(compiled, position);
  return { before, after };
}

export async function planStructuredRevision(params: {
  compiled: Pair;
  session: ValidatedArchiveSession;
  storyId: string;
  flows: ReturnType<typeof analyzeStoryFlows>;
  position: number;
  edits: RetouchEditRecord[];
  preserved: RetouchPreservedRecord[];
  expectedByPosition: Map<number, string[]>;
  reviewBytes: number;
}) {
  const { compiled, session, storyId, position, edits, preserved } = params;
  const { before, after } = await validateRevisionProjection(compiled, position);
  const flow = params.flows.find(item => item.storyId === storyId);
  const current = readStructuredRevisionReference({ session, storyId, flow, position, blocks: before });
  let reviewBytes = params.reviewBytes;
  const expected = current.map(({ text, plain }, index) => {
    const paragraph = index + 1;
    const previousText = nativeRevisionText(before[index]);
    const revisedText = nativeRevisionText(after[index]);
    if (previousText === revisedText) {
      if (text === previousText) return text;
      if (protectedRevisionBlock(before[index])) throwRevisionConflict(position, paragraph);
      preserved.push({ position, paragraph });
      return text;
    }
    if (!plain || text !== previousText) throwRevisionConflict(position, paragraph);
    reviewBytes += Buffer.byteLength(previousText) + Buffer.byteLength(revisedText);
    if (reviewBytes > 2 * 1024 * 1024 || edits.length >= 500) throw new IssueError('REVISION_LIMIT');
    edits.push({ position, paragraph, previousText, revisedText,
      before: Array.from(previousText).length, after: Array.from(revisedText).length });
    return revisedText;
  });
  params.expectedByPosition.set(position, expected);
  return reviewBytes;
}
