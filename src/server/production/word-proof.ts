import type { ComposeMultiArticleBlockInput as Block } from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';

// Replace each inline table anchor with its own ordered cells. Work backwards
// so later insertions never shift earlier UTF-16 positions.
export function proofParagraphs(block: Block): string[] {
  if (block.kind !== 'table') return [block.text ?? ''];
  const rows = (block.rows ?? []).map(row => [...row]);
  for (const child of [...(block.nested ?? [])].reverse()) {
    const text = rows[child.row][child.column];
    rows[child.row][child.column] = text.slice(0, child.anchorUtf16) +
      proofParagraphs(child.table).join('\n') + text.slice(child.anchorUtf16);
  }
  return rows.flat();
}
