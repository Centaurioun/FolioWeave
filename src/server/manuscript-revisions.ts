import { createHash } from 'node:crypto';
import type { ProjectRepository } from './repository.ts';
import { compileArticleForComposition } from './compiled-manuscript-composition.ts';
import type { DocxFidelityBlock } from '../../packages/docx-core/src/compiler/ir-types.ts';

type Source = { fileId: string; sourceSha256: string };
type Signature = { text: string; formatting: string };
type AnchorCandidate = { from: number; to: number; previous: number };
type RevisionChange = {
  kind: 'inserted' | 'removed' | 'changed_range' | 'formatting';
  originalStart: number;
  originalCount: number;
  revisedStart: number;
  revisedCount: number;
};

interface GapSpan {
  readonly left: number;
  readonly right: number;
  readonly from: number;
  readonly to: number;
}

const READABLE_DOCX_STATUSES = new Set(['parsed', 'partially-parsed']);

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function signature(block: DocxFidelityBlock): Signature {
  return {
    text: digest([block.kind, block.text]),
    formatting: digest(
      block.kind === 'paragraph'
        ? [block.styleName, block.runs.map((run) => [run.text, run.formatting]), block.classification]
        : [block.kind, block.classification],
    ),
  };
}

function isReadableDocxFile(
  file: ReturnType<ProjectRepository['getFile']>,
  projectId: string,
  sourceSha256: string,
): file is NonNullable<ReturnType<ProjectRepository['getFile']>> {
  if (!file || file.projectId !== projectId || file.kind !== 'docx') {
    return false;
  }
  return READABLE_DOCX_STATUSES.has(file.status) && file.sha256 === sourceSha256;
}

function isConsistentSourceBytes(
  article: ReturnType<ProjectRepository['getArticleByFileId']>,
  bytes: ReturnType<ProjectRepository['getFileBuffer']>,
  file: NonNullable<ReturnType<ProjectRepository['getFile']>>,
): boolean {
  if (!article || !bytes || bytes.length !== file.sizeBytes) {
    return false;
  }
  if (article.sourceSha256 !== file.sha256) {
    return false;
  }
  return createHash('sha256').update(bytes).digest('hex') === file.sha256;
}

function blockNeedsObjectReview(block: DocxFidelityBlock): boolean {
  if (block.kind !== 'paragraph') {
    return true;
  }
  const objectLists = [
    block.hyperlinks,
    block.noteReferences,
    block.fieldReferences,
    block.revisions,
    block.media,
  ];
  return objectLists.some((list) => list.length > 0);
}

async function readRevision(repo: ProjectRepository, projectId: string, source: Source) {
  const file = repo.getFile(source.fileId);
  if (!isReadableDocxFile(file, projectId, source.sourceSha256)) {
    throw new Error('SOURCE_UNAVAILABLE');
  }
  const article = repo.getArticleByFileId(file.fileId);
  const bytes = repo.getFileBuffer(file.fileId);
  if (!isConsistentSourceBytes(article, bytes, file)) {
    throw new Error('SOURCE_CHANGED');
  }
  const {
    compilation: { ir },
    lossReport,
  } = await compileArticleForComposition({ article: article!, sourceDocxBytes: bytes! });
  if (ir.fingerprints.sourceBytesSha256 !== file.sha256) {
    throw new Error('SOURCE_CHANGED');
  }
  return {
    localBlocks: ir.blocks,
    blocks: ir.blocks.map(signature),
    media: ir.mediaLibrary.assets.map((asset) => asset.sha256),
    notes: digest(ir.notes.definitions),
    disposition: lossReport.overallDisposition,
    needsObjectReview: ir.blocks.some(blockNeedsObjectReview),
  };
}

// Only text occurring once on each side may anchor a range. Repeated passages
// remain together, so equal refrains cannot silently select a revision target.
function uniquePositions(blocks: Signature[]) {
  const positions = new Map<string, number>();
  blocks.forEach((block, index) => positions.set(block.text, positions.has(block.text) ? -1 : index));
  return positions;
}

function findTailInsertionIndex(
  candidates: readonly AnchorCandidate[],
  tails: readonly number[],
  targetTo: number,
): number {
  let low = 0;
  let high = tails.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (candidates[tails[mid]].to < targetTo) low = mid + 1;
    else high = mid;
  }
  return low;
}

function reconstructAnchorChain(
  candidates: readonly AnchorCandidate[],
  tails: readonly number[],
): AnchorCandidate[] {
  const chain: AnchorCandidate[] = [];
  for (let index = tails.at(-1) ?? -1; index >= 0; index = candidates[index].previous) {
    chain.push(candidates[index]);
  }
  return chain.reverse();
}

function anchors(before: Signature[], after: Signature[]) {
  const left = uniquePositions(before);
  const right = uniquePositions(after);
  const candidates: AnchorCandidate[] = [];
  const tails: number[] = [];
  for (const [hash, from] of left) {
    const to = right.get(hash);
    if (from < 0 || to === undefined || to < 0) continue;
    const insertAt = findTailInsertionIndex(candidates, tails, to);
    candidates.push({ from, to, previous: insertAt ? tails[insertAt - 1] : -1 });
    tails[insertAt] = candidates.length - 1;
  }
  return reconstructAnchorChain(candidates, tails);
}

function resolveGapChangeKind(
  originalCount: number,
  revisedCount: number,
): 'inserted' | 'removed' | 'changed_range' {
  if (!originalCount) return 'inserted';
  if (!revisedCount) return 'removed';
  return 'changed_range';
}

function appendFormattingDifferences(
  changes: RevisionChange[],
  before: readonly Signature[],
  after: readonly Signature[],
  span: GapSpan,
): void {
  const count = span.from - span.left;
  for (let i = 0; i < count; i++) {
    if (before[span.left + i].formatting !== after[span.right + i].formatting) {
      changes.push({
        kind: 'formatting',
        originalStart: span.left + i + 1,
        originalCount: 1,
        revisedStart: span.right + i + 1,
        revisedCount: 1,
      });
    }
  }
}

function appendGapChanges(
  changes: RevisionChange[],
  before: readonly Signature[],
  after: readonly Signature[],
  span: GapSpan,
): void {
  const originalCount = span.from - span.left;
  const revisedCount = span.to - span.right;
  if (!originalCount && !revisedCount) {
    return;
  }
  const equalText =
    originalCount === revisedCount &&
    before.slice(span.left, span.from).every((block, i) => block.text === after[span.right + i].text);
  if (equalText) {
    appendFormattingDifferences(changes, before, after, span);
    return;
  }
  changes.push({
    kind: resolveGapChangeKind(originalCount, revisedCount),
    originalStart: span.left + 1,
    originalCount,
    revisedStart: span.right + 1,
    revisedCount,
  });
}

function changedRanges(before: Signature[], after: Signature[]) {
  const changes: RevisionChange[] = [];
  let left = 0;
  let right = 0;
  const chain = anchors(before, after);
  chain.push({ from: before.length, to: after.length, previous: -1 });
  for (const { from, to } of chain) {
    appendGapChanges(changes, before, after, { left, right, from, to });
    if (from < before.length && before[from].formatting !== after[to].formatting) {
      changes.push({
        kind: 'formatting',
        originalStart: from + 1,
        originalCount: 1,
        revisedStart: to + 1,
        revisedCount: 1,
      });
    }
    left = from + 1;
    right = to + 1;
  }
  return changes;
}

function summarizeMediaChanges(
  beforeMedia: readonly (string | null)[],
  afterMedia: readonly (string | null)[],
) {
  const balance = new Map<string, number>();
  for (const key of beforeMedia) {
    if (key) balance.set(key, (balance.get(key) ?? 0) - 1);
  }
  for (const key of afterMedia) {
    if (key) balance.set(key, (balance.get(key) ?? 0) + 1);
  }
  let added = 0;
  let removed = 0;
  for (const count of balance.values()) {
    if (count > 0) added += count;
    else removed -= count;
  }
  return {
    added,
    removed,
    unresolved: beforeMedia.includes(null) || afterMedia.includes(null),
  };
}

export async function compareManuscripts(
  repo: ProjectRepository,
  projectId: string,
  original: Source,
  revised: Source,
  inspectLocal?: (before: DocxFidelityBlock[], after: DocxFidelityBlock[]) => void,
) {
  const before = await readRevision(repo, projectId, original);
  const after = await readRevision(repo, projectId, revised);
  inspectLocal?.(before.localBlocks, after.localBlocks);
  return {
    changes: changedRanges(before.blocks, after.blocks),
    summary: {
      scope: 'source-block-comparison-only',
      identicalBytes: original.sourceSha256 === revised.sourceSha256,
      originalBlocks: before.blocks.length,
      revisedBlocks: after.blocks.length,
      originalDisposition: before.disposition,
      revisedDisposition: after.disposition,
      noteRecordsDiffer: before.notes !== after.notes,
      media: summarizeMediaChanges(before.media, after.media),
      needsObjectReview: before.needsObjectReview || after.needsObjectReview,
      manualLayoutCompared: false,
      automaticApplicationAllowed: false,
    },
  };
}
