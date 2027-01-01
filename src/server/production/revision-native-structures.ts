import {
  verifyReopenedArticleStories,
  type ComposeMultiArticleBlockInput as Block,
  type ComposeMultiArticleInput,
} from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import { IssueError } from './issue.ts';

export type RevisionArticles = ComposeMultiArticleInput['articles'];

export function editableRevisionText(text: unknown): text is string {
  return typeof text === 'string' && text.length > 0 && !/[\u0000-\u001f\u2028\u2029\ufffc]/u.test(text);
}

export function assertRevisionProjection(blocks: readonly Block[] | undefined, expected: readonly string[]) {
  if (blocks) {
    if (blocks.length === expected.length && blocks.every((block, i) => nativeRevisionText(block) === expected[i])) return;
  } else if (!expected.some(text => /[\u0004\u0016\ufffc]/u.test(text))) return;
  throw new IssueError('NATIVE_REVISION_UNSUPPORTED_EDIT');
}

export function protectedRevisionBlock(block: Block): boolean {
  const spans = [block.footnotes, block.textBoxes, block.emphasis, block.inlineRuns];
  return block.kind === 'table' || spans.some(items => !!items?.length);
}

export function revisionAnchors(block: Block) {
  // Match orderedParagraphAnchors in the native host, including co-located
  // notes and boxes. Word offsets are UTF-16 positions in the unmarked text.
  return [
    ...(block.footnotes ?? []).map(note => ({ kind: 'note' as const, value: note })),
    ...(block.textBoxes ?? []).map(box => ({ kind: 'box' as const, value: box })),
  ].sort((a, b) => a.value.anchorUtf16 - b.value.anchorUtf16);
}

export function nativeRevisionText(block: Block): string {
  if (block.kind === 'table') return '\u0016';
  let text = block.text ?? '';
  for (const { kind, value } of revisionAnchors(block).reverse()) {
    const offset = value.anchorUtf16;
    text = text.slice(0, offset) + (kind === 'note' ? '\u0004' : '\ufffc') + text.slice(offset);
  }
  return text.replace(/\r\n?|\n/g, '\u2028');
}

function mergeBlock(block: Block, text: string): Block {
  if (nativeRevisionText(block) === text) return block;
  if (protectedRevisionBlock(block) || /[\r\n\u0004\u0016\ufffc]/u.test(text)) {
    throw new IssueError('NATIVE_REVISION_UNSUPPORTED_EDIT');
  }
  return { ...block, text };
}

// Marker bytes belong only in live story comparisons. Keep table cells,
// notes, boxes, emphasis ranges and style mappings intact for reopen and PDF.
export function mergeRevisionArticle<T extends RevisionArticles[number]>(article: T, expected: readonly string[]) {
  if (article.blocks.length !== expected.length) throw new IssueError('NATIVE_REVISION_UNSUPPORTED_EDIT');
  return { ...article, blocks: article.blocks.map((block, index) => mergeBlock(block, expected[index])) };
}

type Prepared = {
  index: number;
  storyId: string;
  edits: readonly { paragraphIndex: number; expectedCurrentText: string }[];
};

// A matching marker is insufficient evidence of cell text or anchored content.
// Verify the previously saved version through the same native readback used after
// reopen, substituting only the exact pre-edit texts seen in the live inventory.
function beforeRevision(article: RevisionArticles[number], target: Prepared) {
  const blocks = [...article.blocks];
  for (const edit of target.edits) {
    const block = blocks[edit.paragraphIndex];
    if (!block || protectedRevisionBlock(block)) throw new IssueError('NATIVE_REVISION_UNSUPPORTED_EDIT');
    blocks[edit.paragraphIndex] = { ...block, text: edit.expectedCurrentText };
  }
  return { ...article, targetStoryId: target.storyId, blocks };
}

export async function verifyRevisionStructures(
  params: Omit<Parameters<typeof verifyReopenedArticleStories>[0], 'articles'>,
  articles: RevisionArticles,
  prepared: readonly Prepared[],
) {
  const targets = prepared.map(target => beforeRevision(articles[target.index], target));
  if (!targets.some(article => article.blocks.some(protectedRevisionBlock))) return;
  await verifyReopenedArticleStories({ ...params, articles: targets });
}
