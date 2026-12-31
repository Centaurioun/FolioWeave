import { buildDocxContentLedger } from '../../../packages/docx-core/src/index.ts';
import type { ContentLedgerBlock, ContentLedgerNote, ContentLedgerRun } from '../../../packages/docx-core/src/content-ledger.ts';
import type { ComposeMultiArticleBlockInput } from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import type { CompiledArticleArtifact } from '../compiled-manuscript-composition.ts';
import { IssueError } from './issue.ts';
import { projectNativeWordTextBoxes } from './native-word-text-boxes.ts';

const representedCoverage = new Set(['table', 'footnote', 'note_definition', 'note_marker']);
const representedFindings = new Set([
  'footnote-reference',
  'unhandled-word-element:w:footnoteRef',
  'table-layout-requires-review',
  'note:footnote:unsupported-note-content',
]);

function reviewRequired(): never {
  throw new IssueError('NATIVE_ARTICLE_CONTENT_REQUIRES_REVIEW');
}

function hasUnmappedFormatting(run: ContentLedgerRun) {
  const { bold, italic, underline, characterStyle } = run.formatting;
  return Boolean(bold || italic || underline || characterStyle || run.hyperlinkTarget || run.revision ||
    Object.keys(run.formattingHints ?? {}).length);
}

type BoxProjection = Awaited<ReturnType<typeof projectNativeWordTextBoxes>>;
const boxFindingCodes = new Set(['w:txbxContent', 'embedded-image-reference', 'w:pict', 'mc:AlternateContent']);

function isAccountedBoxFinding(
  artifact: CompiledArticleArtifact,
  finding: CompiledArticleArtifact['lossReport']['findings'][number],
  boxes: BoxProjection,
) {
  if (!boxFindingCodes.has(finding.construct)) return false;
  return artifact.compilation.ir.blocks.some(block => block.sourcePath === finding.sourcePath &&
    block.kind === 'paragraph' && boxes.boxesByPosition.has(block.sourceOrder + 1));
}

function assertSupportedStructure(artifact: CompiledArticleArtifact, boxes: BoxProjection | null) {
  for (const finding of artifact.coverage.findings) {
    if (representedCoverage.has(finding.kind)) continue;
    if (finding.part !== 'body' || !boxes || boxes.counts.get(finding.kind) !== finding.count ||
        finding.positions.some(position => !boxes.boxesByPosition.has(position))) reviewRequired();
  }
  if (boxes && artifact.compilation.ir.mediaLibrary.assets.length) reviewRequired();
  for (const finding of artifact.lossReport.findings) {
    if (boxes && isAccountedBoxFinding(artifact, finding, boxes)) continue;
    if (finding.disposition === 'unsupported' || !representedFindings.has(finding.construct)) reviewRequired();
  }
}

type SourceBlock = CompiledArticleArtifact['compilation']['ir']['blocks'][number];
type SourceTable = Extract<SourceBlock, { kind: 'table' }>;
type SourceParagraph = Extract<SourceBlock, { kind: 'paragraph' }>;

function projectTable(block: SourceTable, source: ContentLedgerBlock): ComposeMultiArticleBlockInput {
  if (!source.table || block.table.headerRowIndices?.length) return reviewRequired();
  const rows = block.table.rows.map(row => row.cells.map(cell => cell.text));
  const columns = rows[0]?.length ?? 0;
  if (!columns || rows.some(row => row.length !== columns)) return reviewRequired();
  assertRectangularCells(block, columns);
  for (const cell of source.table.rows.flatMap(row => row.cells)) {
    if (cell.paragraphs.some(p => p.runs.some(hasUnmappedFormatting) || p.styleName || p.unsupportedConstructs.length)) {
      return reviewRequired();
    }
  }
  return { kind: 'table', rows };
}

function assertRectangularCells(block: SourceTable, columns: number) {
  const cells = block.table.rows.flatMap(row => row.cells);
  if (cells.some((cell, index) =>
    cell.gridStart !== index % columns || cell.gridSpan !== 1 || (cell.rowSpan ?? 1) !== 1 ||
    cell.horizontalMerge !== 'none' || cell.verticalMerge !== 'none' ||
    cell.nestedTables.length || cell.noteReferences?.length)) reviewRequired();
}

function isUnstyledSourceNote(note: ContentLedgerNote) {
  return !note.unsupportedConstructs.some(construct => construct !== 'unhandled-word-element:w:footnoteRef') &&
    !note.runs.some(hasUnmappedFormatting) && !note.hyperlinks.length && !note.fieldReferences?.length &&
    !note.media.length && !note.noteReferences.length && !note.revisions.length;
}

function resolveSourceFootnote(
  notes: ReadonlyMap<string, ContentLedgerNote>,
  reference: SourceParagraph['noteReferences'][number],
  sourceId: string,
): ContentLedgerNote {
  const note = notes.get(reference.noteId);
  if (!note || reference.kind !== 'footnote' || note.kind !== reference.kind) return reviewRequired();
  if (note.referencedBy.length !== 1 || note.referencedBy[0] !== sourceId || !isUnstyledSourceNote(note)) return reviewRequired();
  return note;
}

function projectParagraph(
  block: SourceParagraph,
  source: ContentLedgerBlock,
  notes: ReadonlyMap<string, ContentLedgerNote>,
  referenced: Set<string>,
): ComposeMultiArticleBlockInput {
  if (source.runs.some(hasUnmappedFormatting)) return reviewRequired();
  const anchors = new Set<number>();
  const footnotes = block.noteReferences.map(reference => {
    const note = resolveSourceFootnote(notes, reference, source.id);
    if (reference.anchorCodePoint === null || reference.anchorUtf16 > block.text.length ||
        anchors.has(reference.anchorUtf16) || referenced.has(note.id)) return reviewRequired();
    anchors.add(reference.anchorUtf16);
    referenced.add(note.id);
    return { text: note.text, anchorUtf16: reference.anchorUtf16 };
  });
  return { kind: 'paragraph', text: block.text, ...(block.styleName ? { styleName: block.styleName } : {}), footnotes };
}

export async function projectNativeWordStructures(
  bytes: Buffer,
  artifact: CompiledArticleArtifact,
): Promise<ComposeMultiArticleBlockInput[]> {
  const needsBoxes = artifact.coverage.findings.some(finding => finding.kind === 'text_box');
  const boxes = needsBoxes ? await projectNativeWordTextBoxes(bytes) : null;
  assertSupportedStructure(artifact, boxes);
  const { ir } = artifact.compilation;
  const ledger = await buildDocxContentLedger(bytes);
  if (ledger.fingerprints.sourceBytesSha256 !== ir.fingerprints.sourceBytesSha256) reviewRequired();
  const notes = new Map(ledger.notes.map(note => [note.id, note]));
  if (notes.size !== ledger.notes.length) reviewRequired();
  const referenced = new Set<string>();
  const assignedBoxPositions = new Set<number>();
  const ledgerBlocks = new Map(ledger.blocks.map(block => [block.sourcePath, block]));
  const blocks = ir.blocks.map<ComposeMultiArticleBlockInput>(block => {
    const source = ledgerBlocks.get(block.sourcePath);
    if (!source || source.kind !== block.kind) return reviewRequired();
    if (block.kind === 'table') return projectTable(block, source);
    if (block.kind === 'paragraph') {
      const paragraph = projectParagraph(block, source, notes, referenced);
      const textBoxes = boxes?.boxesByPosition.get(block.sourceOrder + 1);
      if (textBoxes?.some(box => box.anchorUtf16 > block.text.length)) return reviewRequired();
      if (!textBoxes) return paragraph;
      if (assignedBoxPositions.has(block.sourceOrder + 1)) return reviewRequired();
      assignedBoxPositions.add(block.sourceOrder + 1);
      return { ...paragraph, textBoxes };
    }
    return reviewRequired();
  });
  if (referenced.size !== notes.size || assignedBoxPositions.size !== (boxes?.boxesByPosition.size ?? 0)) reviewRequired();
  return blocks;
}
