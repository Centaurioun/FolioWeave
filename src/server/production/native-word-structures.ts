import { resolveNativeMarginFolios } from '../../../packages/docx-core/src/native-margin-folios.ts';
import { buildDocxContentLedger } from '../../../packages/docx-core/src/index.ts';
import type { ContentLedgerBlock, ContentLedgerCell, ContentLedgerNote, DocxContentLedger } from '../../../packages/docx-core/src/content-ledger.ts';
import type { ComposeMultiArticleBlockInput } from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import type { CompiledArticleArtifact } from '../compiled-manuscript-composition.ts';
import { inspectNativeTypography } from '../neon106/word-transfer-xml.ts';
import { projectNativeWordTextBoxes } from './native-word-text-boxes.ts';
import { nativeParagraphText, projectWordRuns, reviewRequired } from './native-word-emphasis.ts';

const representedFindings = new Set([
  'footnote-reference', 'endnote-reference', 'unhandled-word-element:w:endnoteRef', 'note:endnote:unsupported-note-content',
  'unhandled-word-element:w:footnoteRef',
  'table-layout-requires-review',
  'note:footnote:unsupported-note-content',
  'run-property:w:vertAlign',
]);

type BoxProjection = Awaited<ReturnType<typeof projectNativeWordTextBoxes>>;
type Typography = Awaited<ReturnType<typeof inspectNativeTypography>>;
type SourceBlock = CompiledArticleArtifact['compilation']['ir']['blocks'][number];
type SourceTable = Extract<SourceBlock, { kind: 'table' }>;
type SourceParagraph = Extract<SourceBlock, { kind: 'paragraph' }>;
type SourceCell = SourceTable['table']['rows'][number]['cells'][number];
type CellEmphasis = NonNullable<ComposeMultiArticleBlockInput['cellEmphasis']>[number];
type Coverage = CompiledArticleArtifact['coverage']['findings'][number];
const boxFindingCodes = new Set(['w:txbxContent', 'embedded-image-reference', 'w:pict', 'mc:AlternateContent']);

interface Projection {
  typography: Typography;
  templateTypography: boolean;
  boxes: BoxProjection | null;
  notes: Map<string, ContentLedgerNote>;
  assignedBoxes: Set<number>;
  folioPaths: Set<string>;
}

type LossFinding = CompiledArticleArtifact['lossReport']['findings'][number];

function boxFindingIndex(artifact: CompiledArticleArtifact, boxes: BoxProjection | null) {
  const paragraphs = new Map<string, SourceParagraph>();
  if (!boxes) return null;
  for (const block of artifact.compilation.ir.blocks) {
    if (block.kind === 'paragraph' && boxes.boxesByPosition.has(block.sourceOrder + 1)) {
      paragraphs.set(block.sourcePath, block);
    }
  }
  const reviewedVerticalRuns = new Set(artifact.lossReport.findings
    .filter(row => row.blockId === null && row.disposition === 'review-required' && row.construct === 'run-property:w:vertAlign')
    .map(row => row.sourcePath));
  return { paragraphs, reviewedVerticalRuns };
}

// Loss accounting repeats the paragraph's unsupported status on every construct.
// Only accept the duplicate if the ledger separately marked this property for review.
function isVerticalRunDuplicate(block: SourceParagraph, finding: LossFinding, reviewed: ReadonlySet<string>) {
  if (finding.construct !== 'run-property:w:vertAlign' || finding.blockId !== block.id) return false;
  if (finding.disposition !== 'unsupported' || block.classification !== 'unsupported') return false;
  if (!reviewed.has(block.sourcePath) || !block.unsupportedConstructs.includes(finding.construct)) return false;
  return block.unsupportedConstructs.some(code => code === 'w:txbxContent' || code === 'mc:AlternateContent');
}

function isAccountedBoxFinding(finding: LossFinding, index: ReturnType<typeof boxFindingIndex>) {
  if (!index) return false;
  const block = index.paragraphs.get(finding.sourcePath);
  if (!block) return false;
  if (boxFindingCodes.has(finding.construct)) return finding.blockId === null || finding.blockId === block.id;
  return isVerticalRunDuplicate(block, finding, index.reviewedVerticalRuns);
}

function isAccountedProperty(code: string, ctx: Projection) {
  return representedFindings.has(code) || (ctx.templateTypography && ctx.typography.allowed.has(code));
}

function isReplacedFolio(finding: LossFinding, ctx: Projection) {
  return finding.construct === 'unmodeled-package-part' && ctx.folioPaths.has(finding.sourcePath);
}

function assertSupportedStructure(artifact: CompiledArticleArtifact, ctx: Projection) {
  const { boxes } = ctx;
  if (boxes && artifact.compilation.ir.mediaLibrary.assets.length) reviewRequired();
  const boxIndex = boxFindingIndex(artifact, boxes);
  for (const finding of artifact.lossReport.findings) {
    if (isReplacedFolio(finding, ctx)) continue;
    if (isAccountedBoxFinding(finding, boxIndex)) continue;
    if (finding.disposition === 'unsupported' || !isAccountedProperty(finding.construct, ctx)) reviewRequired();
  }
}

export function allWordTables(ledger: DocxContentLedger) {
  const tables = ledger.blocks.flatMap(block=>block.table ? [block.table] : []);
  for (const table of tables) {
    for (const row of table.rows) for (const cell of row.cells) tables.push(...cell.nestedTables);
  }
  return tables;
}

function countVerticalRuns(ledger: DocxContentLedger, part: string, kind: string) {
  if (part === 'footnotes' || part === 'endnotes') return ledger.notes.filter(note=>note.kind+'s'===part).flatMap(note => note.runs)
    .filter(run => run.formattingHints?.vertAlign === kind).length;
  if (part !== 'body') return 0;
  const cells = allWordTables(ledger).flatMap(table => table.rows.flatMap(row => row.cells));
  const runs = cells.flatMap(cell => cell.paragraphs.flatMap(p => p.runs));
  return ledger.blocks.flatMap(block => block.table ? [] : block.runs).concat(runs)
    .filter(run => run.formattingHints?.vertAlign === kind).length;
}

function assertBoxCoverage(finding: Coverage, boxes: BoxProjection | null) {
  if (finding.part !== 'body' || !boxes) return reviewRequired();
  if (boxes.counts.get(finding.kind) !== finding.count) reviewRequired();
  if (finding.positions.some(position => !boxes.boxesByPosition.has(position))) reviewRequired();
}

function assertInlineCoverage(finding: Coverage, ledger: DocxContentLedger, boxes: BoxProjection | null) {
  if (finding.kind !== 'superscript' && finding.kind !== 'subscript') return assertBoxCoverage(finding, boxes);
  const boxCount = finding.part === 'body' ? boxes?.counts.get(finding.kind) ?? 0 : 0;
  if (countVerticalRuns(ledger, finding.part, finding.kind) + boxCount !== finding.count) reviewRequired();
}

function assertCoverage(findings: readonly Coverage[], ledger: DocxContentLedger, boxes: BoxProjection | null) {
  const tables = allWordTables(ledger);
  const counts = new Map([['body/table',tables.length]]);
  for (const kind of ['footnote','endnote']) {
    const total=ledger.notes.filter(note=>note.kind===kind).length;
    counts.set('body/'+kind,ledger.blocks.flatMap(block=>block.noteReferences).filter(ref=>ref.kind===kind).length);
    counts.set(kind+'s/note_definition',total);
    counts.set(kind+'s/note_marker',total);
  }
  for (const finding of findings) {
    const key = finding.part + '/' + finding.kind;
    if (!counts.has(key)) assertInlineCoverage(finding, ledger, boxes);
    else if (counts.get(key) !== finding.count) reviewRequired();
    counts.delete(key);
  }
  if ([...counts.values()].some(count => count > 0)) reviewRequired();
}

function isUnmergedCell(cell: SourceCell, column: number) {
  return cell.gridStart === column && cell.gridSpan === 1 && (cell.rowSpan ?? 1) === 1 &&
    cell.horizontalMerge === 'none' && cell.verticalMerge === 'none';
}

function tableWidth(table: SourceTable['table']) {
  const headers=table.headerRowIndices ?? [];
  if (headers.length>=table.rows.length || headers.some((row,index)=>row!==index)) return reviewRequired();
  const columns = table.rows[0]?.cells.length;
  if (!columns || table.rows.some(row => row.cells.length !== columns)) return reviewRequired();
  return columns;
}

function rectangularRows(table: SourceTable['table'], source: ContentLedgerBlock['table']) {
  const columns = tableWidth(table);
  const rows = source?.rows;
  if (rows?.length !== table.rows.length) return reviewRequired();
  if (rows.some(row => row.cells.length !== columns)) reviewRequired();
  return rows;
}

type Nested = NonNullable<ComposeMultiArticleBlockInput['nested']>[number];

function cellParts(cell: ContentLedgerCell, expected: SourceCell) {
  if (expected.noteReferences?.length || cell.text !== expected.text) return reviewRequired();
  if (cell.nestedTables.length !== expected.nestedTables.length) return reviewRequired();
  if (cell.contents.length !== expected.contents.length) return reviewRequired();
  return cell.contents.map((item,i)=>{
    if (item.kind !== expected.contents[i].kind) return reviewRequired();
    return item.kind==='paragraph' ? item.paragraph.text : '';
  });
}

function projectCell(cell: ContentLedgerCell, expected: SourceCell, ctx: Projection) {
  const parts=cellParts(cell,expected);
  const runs = cell.paragraphs.flatMap(p => {
    if (p.styleName || p.unsupportedConstructs.some(code => !isAccountedProperty(code, ctx))) reviewRequired();
    return p.runs;
  });
  return {parts,text:nativeParagraphText(parts),emphasis:projectWordRuns(parts,runs,ctx.templateTypography)};
}

function projectTableData(table: SourceTable['table'], source: ContentLedgerBlock['table'], ctx: Projection, depth:number): ComposeMultiArticleBlockInput {
  if (depth>8) return reviewRequired();
  const cellEmphasis: CellEmphasis[] = [];
  const nested:Nested[]=[];
  const rows = rectangularRows(table,source).map(({ cells }, row) => cells.map((cell, column) => {
    const expected = table.rows[row].cells[column];
    if (!isUnmergedCell(expected, column)) return reviewRequired();
    const { text, emphasis, parts } = projectCell(cell, expected, ctx);
    if (emphasis.length) cellEmphasis.push({ row, column, emphasis });
    let child=0,anchorUtf16=0;
    cell.contents.forEach((item,index)=>{
      if(item.kind==='table') nested.push({row,column,anchorUtf16,
        table:projectTableData(expected.nestedTables[child++],item.table,ctx,depth+1)});
      anchorUtf16+=parts[index].length+1;
    });
    return text;
  }));
  const headerRows=table.headerRowIndices?.length;
  return {kind:'table',rows,...(headerRows && {headerRows}),...(cellEmphasis.length && {cellEmphasis}),...(nested.length && {nested})};
}

function assertNoteContent(note: ContentLedgerNote, ctx: Projection) {
  if (note.unsupportedConstructs.some(code => !isAccountedProperty(code, ctx))) reviewRequired();
  if (note.hyperlinks.length || note.fieldReferences?.length) reviewRequired();
  if (note.media.length) reviewRequired();
  if (note.noteReferences.length || note.revisions.length) reviewRequired();
}

function projectFootnote(
  reference: SourceParagraph['noteReferences'][number],
  sourceId: string,
  ctx: Projection,
) {
  const note = ctx.notes.get(reference.kind+':'+reference.noteId);
  if (!note || note.kind !== reference.kind) return reviewRequired();
  if (note.referencedBy.length !== 1 || note.referencedBy[0] !== sourceId) return reviewRequired();
  assertNoteContent(note, ctx);
  const paragraphs = ctx.typography.noteParagraphs.get(note.kind+':'+note.id);
  if (!paragraphs || paragraphs.join('\n') !== note.text || !note.text.trim()) return reviewRequired();
  const emphasis = projectWordRuns(paragraphs, note.runs, ctx.templateTypography);
  ctx.notes.delete(note.kind+':'+note.id);
  return { ...(note.kind==='endnote' && {kind:'endnote' as const}), text: nativeParagraphText(paragraphs), anchorUtf16: reference.anchorUtf16, ...(emphasis.length && { emphasis }) };
}

function paragraphFootnotes(block: SourceParagraph, source: ContentLedgerBlock, ctx: Projection) {
  if (source.noteReferences.length !== block.noteReferences.length) return reviewRequired();
  return block.noteReferences.map((reference, index) => {
    const marker = source.noteReferences[index];
    if (reference.anchorCodePoint === null || reference.anchorUtf16 > block.text.length) return reviewRequired();
    if (marker?.kind !== reference.kind || marker.noteId !== reference.noteId || marker.startUtf16 !== reference.anchorUtf16) return reviewRequired();
    return projectFootnote(reference, source.id, ctx);
  });
}

function assignParagraphBoxes(block: SourceParagraph, ctx: Projection) {
  const position = block.sourceOrder + 1;
  const textBoxes = ctx.boxes?.boxesByPosition.get(position);
  if (!textBoxes) return undefined;
  if (ctx.assignedBoxes.has(position) || textBoxes.some(box => box.anchorUtf16 > block.text.length)) reviewRequired();
  ctx.assignedBoxes.add(position);
  return textBoxes;
}

function projectParagraph(block: SourceParagraph, source: ContentLedgerBlock, ctx: Projection): ComposeMultiArticleBlockInput {
  if (ctx.typography.bodyText.get(block.sourceOrder) !== block.text || source.text !== block.text) return reviewRequired();
  const emphasis = projectWordRuns([block.text], source.runs, ctx.templateTypography);
  const footnotes = paragraphFootnotes(block, source, ctx);
  const textBoxes = assignParagraphBoxes(block, ctx);
  return {
    kind: 'paragraph', text: block.text, ...(block.styleName && { styleName: block.styleName }),
    footnotes, ...(emphasis.length && { emphasis }), ...(textBoxes && { textBoxes }),
  };
}

function projectBlock(block: SourceBlock, source: ContentLedgerBlock, ctx: Projection) {
  if (source?.sourcePath !== block.sourcePath || source.kind !== block.kind) return reviewRequired();
  if (ctx.folioPaths.has(source.sourcePath)) return null;
  switch (block.kind) {
    case 'table': return projectTableData(block.table, source.table, ctx, 0);
    case 'paragraph': return projectParagraph(block, source, ctx);
    default: return reviewRequired();
  }
}

function assertProjectionComplete(blocks: readonly ComposeMultiArticleBlockInput[], ctx: Projection) {
  if (!blocks.length || ctx.notes.size) reviewRequired();
  if (ctx.assignedBoxes.size !== (ctx.boxes?.boxesByPosition.size ?? 0)) reviewRequired();
}

function projectBlocks(artifact: CompiledArticleArtifact, ledger: DocxContentLedger, ctx: Projection) {
  const { ir } = artifact.compilation;
  if (ledger.blocks.length !== ir.blocks.length || ctx.notes.size !== ledger.notes.length) reviewRequired();
  const blocks: ComposeMultiArticleBlockInput[] = [];
  for (const [index, block] of ir.blocks.entries()) {
    if (block.sourceOrder !== index) reviewRequired();
    const projected = projectBlock(block, ledger.blocks[index], ctx);
    if (projected) blocks.push(projected);
  }
  assertProjectionComplete(blocks, ctx);
  return blocks;
}

export async function projectNativeWordStructures(
  bytes: Buffer,
  artifact: CompiledArticleArtifact,
  options: { templateTypography?: boolean } = {},
): Promise<ComposeMultiArticleBlockInput[]> {
  return (await inspectNativeWordProjection(bytes, artifact, options)).blocks;
}

function assertSourceEvidence(ledger: DocxContentLedger, artifact: CompiledArticleArtifact) {
  const fingerprint = ledger.fingerprints.sourceBytesSha256;
  if (fingerprint !== artifact.compilation.ir.fingerprints.sourceBytesSha256) reviewRequired();
  if (fingerprint !== artifact.coverage.sourceSha256) reviewRequired();
  if (artifact.coverage.omittedFragments || artifact.coverage.textBoxes.omitted) reviewRequired();
}

// The review tool must report only decisions accepted by the same projection as native composition.
export async function inspectNativeWordProjection(
  bytes: Buffer,
  artifact: CompiledArticleArtifact,
  options: { templateTypography?: boolean },
) {
  const ledger = await buildDocxContentLedger(bytes);
  assertSourceEvidence(ledger, artifact);
  const { coverage } = artifact;
  const { findings, replacements } = options.templateTypography
    ? await resolveNativeMarginFolios(bytes, artifact.coverage)
    : { findings: artifact.coverage.findings, replacements: [] };
  const hasBoxes = coverage.textBoxes.rows.length > 0 || findings.some(f => f.kind === 'text_box');
  const boxes = hasBoxes ? await projectNativeWordTextBoxes(bytes, coverage) : null;
  const templateTypography = options.templateTypography === true;
  const ctx: Projection = {
    boxes, templateTypography, typography: await inspectNativeTypography(bytes).catch(reviewRequired),
    notes: new Map(ledger.notes.map(note => [note.kind+':'+note.id, note])), assignedBoxes: new Set(),
    folioPaths: new Set(replacements.map(row => row.part + '/unmodeled-text')),
  };
  assertCoverage(findings, ledger, boxes);
  assertSupportedStructure(artifact, ctx);
  return { blocks: projectBlocks(artifact, ledger, ctx), replacements, properties: ctx.typography.properties };
}
