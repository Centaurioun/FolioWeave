import { createHash } from 'node:crypto';
import type { ProjectRepository } from './repository.ts';
import { compileArticleForComposition } from './compiled-manuscript-composition.ts';
import type { DocxFidelityBlock } from '../../packages/docx-core/src/compiler/ir-types.ts';

type Source = { fileId: string; sourceSha256: string };
type Signature = { text: string; formatting: string };
function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function signature(block: DocxFidelityBlock): Signature {
  return {
    text: digest([block.kind, block.text]),
    formatting: digest(block.kind === 'paragraph' ? [
      block.styleName, block.runs.map(run => [run.text, run.formatting]), block.classification,
    ] : [block.kind, block.classification]),
  };
}

async function readRevision(repo: ProjectRepository, projectId: string, source: Source) {
  const file = repo.getFile(source.fileId);
  if (!file || file.projectId !== projectId || file.kind !== 'docx' ||
      !['parsed', 'partially-parsed'].includes(file.status) || file.sha256 !== source.sourceSha256) {
    throw new Error('SOURCE_UNAVAILABLE');
  }
  const article = repo.getArticleByFileId(file.fileId);
  const bytes = repo.getFileBuffer(file.fileId);
  if (!article || !bytes || bytes.length !== file.sizeBytes || article.sourceSha256 !== file.sha256 ||
      createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error('SOURCE_CHANGED');
  const { compilation: { ir }, lossReport } = await compileArticleForComposition({ article, sourceDocxBytes: bytes });
  if (ir.fingerprints.sourceBytesSha256 !== file.sha256) throw new Error('SOURCE_CHANGED');
  return {
    localBlocks: ir.blocks,
    blocks: ir.blocks.map(signature),
    media: ir.mediaLibrary.assets.map(asset => asset.sha256),
    notes: digest(ir.notes.definitions),
    disposition: lossReport.overallDisposition,
    needsObjectReview: ir.blocks.some(b => b.kind !== 'paragraph' || b.hyperlinks.length ||
      b.noteReferences.length || b.fieldReferences.length || b.revisions.length || b.media.length),
  };
}

// Only text occurring once on each side may anchor a range. Repeated passages
// remain together, so equal refrains cannot silently select a revision target.
function uniquePositions(blocks: Signature[]) {
  const positions = new Map<string, number>();
  blocks.forEach((block, index) => positions.set(block.text, positions.has(block.text) ? -1 : index));
  return positions;
}
function anchors(before: Signature[], after: Signature[]) {
  const left = uniquePositions(before);
  const right = uniquePositions(after);
  const candidates: Array<{ from: number; to: number; previous: number }> = [];
  const tails: number[] = [];
  for (const [hash, from] of left) {
    const to = right.get(hash);
    if (from < 0 || to === undefined || to < 0) continue;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (candidates[tails[mid]].to < to) low = mid + 1;
      else high = mid;
    }
    candidates.push({ from, to, previous: low ? tails[low - 1] : -1 });
    tails[low] = candidates.length - 1;
  }
  const chain = [];
  for (let index = tails.at(-1) ?? -1; index >= 0; index = candidates[index].previous) {
    chain.push(candidates[index]);
  }
  return chain.reverse();
}

function changedRanges(before: Signature[], after: Signature[]) {
  const changes: Array<{
    kind: 'inserted' | 'removed' | 'changed_range' | 'formatting';
    originalStart: number; originalCount: number; revisedStart: number; revisedCount: number;
  }> = [];
  let left = 0;
  let right = 0;
  const chain = anchors(before, after);
  chain.push({ from: before.length, to: after.length, previous: -1 });
  for (const { from, to } of chain) {
    const originalCount = from - left;
    const revisedCount = to - right;
    if (originalCount || revisedCount) {
      const equalText = originalCount === revisedCount &&
        before.slice(left, from).every((block, i) => block.text === after[right + i].text);
      if (equalText) {
        for (let i = 0; i < originalCount; i++) {
          if (before[left + i].formatting !== after[right + i].formatting) {
            changes.push({ kind: 'formatting', originalStart: left + i + 1, originalCount: 1,
              revisedStart: right + i + 1, revisedCount: 1 });
          }
        }
      } else {
        changes.push({ kind: !originalCount ? 'inserted' : !revisedCount ? 'removed' : 'changed_range',
          originalStart: left + 1, originalCount, revisedStart: right + 1, revisedCount });
      }
    }
    if (from < before.length && before[from].formatting !== after[to].formatting) {
      changes.push({ kind: 'formatting', originalStart: from + 1, originalCount: 1, revisedStart: to + 1, revisedCount: 1 });
    }
    left = from + 1;
    right = to + 1;
  }
  return changes;
}

export async function compareManuscripts(repo: ProjectRepository, projectId: string, original: Source, revised: Source,
  inspectLocal?: (before: DocxFidelityBlock[], after: DocxFidelityBlock[]) => void) {
  const before = await readRevision(repo, projectId, original);
  const after = await readRevision(repo, projectId, revised);
  inspectLocal?.(before.localBlocks, after.localBlocks);
  const balance = new Map<string, number>();
  for (const key of before.media) if (key) balance.set(key, (balance.get(key) ?? 0) - 1);
  for (const key of after.media) if (key) balance.set(key, (balance.get(key) ?? 0) + 1);
  let added = 0;
  let removed = 0;
  for (const count of balance.values()) {
    if (count > 0) added += count;
    else removed -= count;
  }
  return {
    changes: changedRanges(before.blocks, after.blocks),
    summary: {
      scope: 'source-block-comparison-only', identicalBytes: original.sourceSha256 === revised.sourceSha256,
      originalBlocks: before.blocks.length, revisedBlocks: after.blocks.length,
      originalDisposition: before.disposition, revisedDisposition: after.disposition,
      noteRecordsDiffer: before.notes !== after.notes,
      media: { added, removed, unresolved: before.media.includes(null) || after.media.includes(null) },
      needsObjectReview: before.needsObjectReview || after.needsObjectReview,
      manualLayoutCompared: false, automaticApplicationAllowed: false,
    },
  };
}
