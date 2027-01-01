import {buildDocxContentLedger} from '../../../packages/docx-core/src/index.ts';
import type { ComposeMultiArticleBlockInput, NativeWordEmphasis } from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import type { CompiledArticleArtifact } from '../compiled-manuscript-composition.ts';
import { IssueError } from './issue.ts';
import { allWordTables, inspectNativeWordProjection } from './native-word-structures.ts';

type Location =
  | { container: 'body' }
  | { container: 'footnote' | 'endnote' | 'text-box'; ordinal: number }
  | { container: 'table-cell'; tablePath?: number[]; row: number; column: number };

function emphasisRows(block: ComposeMultiArticleBlockInput, index: number) {
  const rows: Array<NativeWordEmphasis & Location & { kind: 'emphasis'; blockPosition: number }> = [];
  function add(location: Location, spans: readonly NativeWordEmphasis[] = []) {
    for (const { startUtf16, endUtf16, bold, italic, underline, position, hyperlink, style } of spans) {
      rows.push({ kind: 'emphasis', blockPosition: index + 1, ...location, startUtf16, endUtf16,
        bold, italic, underline, position, ...(hyperlink && {webLink:true}), ...(style && {namedStyle:true}) });
    }
  }
  add({ container: 'body' }, block.emphasis);
  block.footnotes?.forEach((note, i) => add({ container: note.kind ?? 'footnote', ordinal: i + 1 }, note.emphasis));
  block.textBoxes?.forEach((box, i) => add({ container: 'text-box', ordinal: i + 1 }, box.emphasis));
  function visitTable(table: ComposeMultiArticleBlockInput, path: number[]) {
    for (const cell of table.cellEmphasis ?? []) {
      add({ container: 'table-cell', ...(path.length && { tablePath: path }),
        row: cell.row + 1, column: cell.column + 1 }, cell.emphasis);
    }
    table.nested?.forEach((child, i) => visitTable(child.table, [...path, i + 1]));
  }
  visitTable(block, []);
  return rows;
}

export async function reviewNativeTransfer(bytes: Buffer, artifact: CompiledArticleArtifact) {
  const basis = {
    sourceSha256: artifact.compilation.ir.fingerprints.sourceBytesSha256,
    lossReportDigest: artifact.lossReportDigest,
    editorReviewRequired: true, placementVerified: false, mappedTemplateRequired: true,
  };
  try {
    const { blocks, replacements, properties } = await inspectNativeWordProjection(bytes, artifact, { templateTypography: true });
    // Relationship IDs, part names, display styles, text and field caches stay local.
    const folios = replacements.map(({ kind, fieldType, referenceCount, sourcePartSha256, replacement }) => ({
      kind: 'margin-folio', margin: kind, fieldType, referenceCount, sourcePartSha256, replacement,
    }));
    const typography = properties.map(property => ({
      kind: property.startsWith('metadata/') || property.endsWith('/mirrored') ? 'source-metadata' : 'template-override',
      property,
    }));
    const emphasis = blocks.flatMap(emphasisRows);
    return {
      summary: { ...basis, state: 'candidate', marginFolios: folios.length,
        templateOverrides: typography.filter(row => row.kind === 'template-override').length,
        emphasisRanges: emphasis.length },
      items: [...folios, ...typography, ...emphasis],
    };
  } catch (error) {
    if (!(error instanceof IssueError)) throw error;
    const reason = error.message.startsWith('NATIVE_WORD_TEXT_BOX_')
      ? 'NATIVE_WORD_TEXT_BOX_REQUIRES_REVIEW' : 'NATIVE_ARTICLE_CONTENT_REQUIRES_REVIEW';
    const ledger=await buildDocxContentLedger(bytes);
    const cells=allWordTables(ledger).flatMap(table => table.rows.flatMap(row => row.cells));
    const review={
      noteMedia:ledger.notes.reduce((n,note)=>n+note.media.length,0),
      noteFields:ledger.notes.reduce((n,note)=>n+(note.fieldReferences?.length ?? 0),0),
      objectsForInspection:artifact.coverage.findings
        .filter(row=>['equation','equation_paragraph','embedded_object','field','field_boundary','drawing'].includes(row.kind))
        .map(({part,kind,count})=>({part,kind,count})).slice(0,24),
      representationSha256:ledger.fingerprints.representationSha256,
      endnotes:ledger.notes.filter(note=>note.kind==='endnote').length,
      nestedTables:cells.reduce((total,cell)=>total+cell.nestedTables.length,0),
      ...ledger.accounting,
      next:'inspect_word_objects',
    };
    return { summary: { ...basis, state: 'blocked-review', reason, review }, items: [] };
  }
}
