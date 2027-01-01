import { isDeepStrictEqual } from 'node:util';
import { loadAndValidateZipArchive, scanArchiveXmlEntries } from '../../../packages/idml-core/src/index.ts';
import { readWordTextBoxSources } from '../../../packages/docx-core/src/text-box-inventory.ts';
import type { ComposeMultiArticleBlockInput } from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import type { CompiledArticleArtifact } from '../compiled-manuscript-composition.ts';
import { IssueError } from './issue-error.ts';

type NativeBox = NonNullable<ComposeMultiArticleBlockInput['textBoxes']>[number];
type SourceRow = ReturnType<typeof readWordTextBoxSources>['rows'][number];
const EMU_PER_POINT = 12700;

function reviewBox(row: SourceRow | undefined, reason: string): never {
  throw new IssueError('NATIVE_WORD_TEXT_BOX_' + reason + ':' + (row?.bodyPosition ?? 'auxiliary'));
}

type AnchorAxis = NonNullable<SourceRow['anchor']>['horizontal'];

function offsetPoints(row: SourceRow, axis: AnchorAxis, reference: 'column' | 'paragraph'): number {
  if (axis?.relativeTo !== reference) return reviewBox(row, 'REFERENCE_UNSUPPORTED');
  if (axis.alignment || axis.offsetEmu === null) return reviewBox(row, 'OFFSET_UNSUPPORTED');
  const points = axis.offsetEmu / EMU_PER_POINT;
  if (Math.abs(points) > 2000) return reviewBox(row, 'OFFSET_UNSUPPORTED');
  return points;
}

function projectBoxPlacement(row: SourceRow): NativeBox['placement'] {
  if (row.anchor?.kind === 'inline') return undefined;
  if (!row.anchor || row.bodyAnchorUtf16 !== 0 || row.wrapMode !== 'none') return reviewBox(row, 'REFERENCE_UNSUPPORTED');
  return {
    kind: 'column-leading-offset',
    xPt: offsetPoints(row, row.anchor.horizontal, 'column'),
    yPt: offsetPoints(row, row.anchor.vertical, 'paragraph'),
  };
}

function validMeasure(emu: number | null, maxPt: number): emu is number {
  return emu !== null && emu >= 0 && emu <= maxPt * EMU_PER_POINT;
}

type Dimensions = Pick<NativeBox, 'widthPt' | 'heightPt'>;
type Decoration = NonNullable<NativeBox['decoration']>;
type BoxContent = NonNullable<ReturnType<typeof readWordTextBoxSources>['contents'][number]>;

function dimensionPoints(row: SourceRow, value: number | null) {
  if (!value || !validMeasure(value, 2000)) return reviewBox(row, 'DIMENSIONS_UNSUPPORTED');
  return value / EMU_PER_POINT;
}

function projectBoxInsets(row: SourceRow, size: Dimensions): Decoration['insetPt'] {
  const insets = row.geometry?.insetsEmu;
  if (insets?.length !== 4 || !insets.every(inset => validMeasure(inset, 100))) {
    return reviewBox(row, 'DECORATION_UNSUPPORTED');
  }
  const [top, left, bottom, right] = insets.map(inset => inset / EMU_PER_POINT);
  if (top + bottom >= size.heightPt || left + right >= size.widthPt) return reviewBox(row, 'DECORATION_UNSUPPORTED');
  return [top, left, bottom, right];
}

function projectBoxDecoration(row: SourceRow, size: Dimensions): Decoration {
  if (row.geometry?.rotationUnits !== 0) return reviewBox(row, 'DECORATION_UNSUPPORTED');
  const paint = row.geometry.paint;
  if (!paint?.rectangular) return reviewBox(row, 'DECORATION_UNSUPPORTED');
  if (!paint.fillRgb || !paint.strokeRgb) return reviewBox(row, 'DECORATION_UNSUPPORTED');
  if (!validMeasure(paint.strokeWidthEmu, 50)) return reviewBox(row, 'DECORATION_UNSUPPORTED');
  return {
    insetPt: projectBoxInsets(row, size), fillRgb: paint.fillRgb, strokeRgb: paint.strokeRgb,
    strokeWidthPt: paint.strokeWidthEmu / EMU_PER_POINT,
  };
}

function projectBox(row: SourceRow, content: BoxContent | null): NativeBox {
  if (!content || row.bodyAnchorUtf16 === null) return reviewBox(row, 'CONTENT_UNSUPPORTED');
  if (!row.anchor || !row.nativeLayoutRepresentable) return reviewBox(row, 'LAYOUT_UNSUPPORTED');
  const size = {
    widthPt: dimensionPoints(row, row.anchor.widthEmu),
    heightPt: dimensionPoints(row, row.anchor.heightEmu),
  };
  const placement = projectBoxPlacement(row);
  return {
    anchorUtf16: row.bodyAnchorUtf16, ...size, paragraphs: content.paragraphs,
    ...(content.emphasis.length ? { emphasis: content.emphasis } : {}),
    ...(placement ? { placement } : {}), decoration: projectBoxDecoration(row, size),
  };
}

function sameSourceBox(choice: SourceRow, fallback: SourceRow) {
  return choice.structureSha256 === fallback.structureSha256 && choice.part === fallback.part &&
    choice.bodyPosition === fallback.bodyPosition && choice.bodyAnchorUtf16 === fallback.bodyAnchorUtf16;
}

function assertMatchingAlternatives(group: readonly SourceRow[]) {
  const [choice, fallback] = group;
  if (group.length !== 2) return reviewBox(choice, 'ALTERNATIVES_DIFFER');
  if (choice.variant !== 'choice' || fallback.variant !== 'fallback') return reviewBox(choice, 'ALTERNATIVES_DIFFER');
  if (!choice.anchor || fallback.anchor) return reviewBox(choice, 'ALTERNATIVES_DIFFER');
  if (!sameSourceBox(choice, fallback)) return reviewBox(choice, 'ALTERNATIVES_DIFFER');
}

function selectRepresentations(rows: readonly SourceRow[]) {
  const groups = new Map<number, SourceRow[]>();
  for (const row of rows) {
    if (row.alternativeGroup === null) {
      if (row.variant !== 'direct') reviewBox(row, 'ALTERNATIVE_UNBOUND');
      continue;
    }
    const group = groups.get(row.alternativeGroup) ?? [];
    group.push(row);
    groups.set(row.alternativeGroup, group);
  }
  for (const group of groups.values()) assertMatchingAlternatives(group);
  return rows.filter(row => row.variant !== 'fallback');
}

// Editorial coverage counts XML occurrences, including both sides of an admitted alternate.
function coverageCounts(rows: readonly SourceRow[], contents: readonly (BoxContent | null)[]) {
  const fallbacks = rows.filter(row => row.variant === 'fallback').length;
  const counts = new Map<string, number>([
    ['text_box', rows.length], ['drawing', rows.length - fallbacks],
    ['legacy_graphic', fallbacks], ['alternate_content', fallbacks],
  ]);
  for (const content of contents) {
    for (const { position } of content?.emphasis ?? []) {
      if (position) counts.set(position, (counts.get(position) ?? 0) + 1);
    }
  }
  return counts;
}

// Match each XML occurrence, including fallback copies, before projecting only
// the selected stories. Aggregate counts alone cannot detect exchanged anchors.
function assertBoxEvidence(
  coverage: CompiledArticleArtifact['coverage'],
  source: ReturnType<typeof readWordTextBoxSources>,
  counts: ReadonlyMap<string, number>,
) {
  const fragments = coverage.reviewFragments.filter(item => item.kind === 'text_box');
  if (fragments.length !== source.rows.length || !isDeepStrictEqual(coverage.textBoxes.rows, source.rows)) {
    reviewBox(undefined, 'INVENTORY_INCOMPLETE');
  }
  for (const [index, row] of source.rows.entries()) {
    const fragment = fragments[index];
    const content = source.contents[index];
    if (!content || fragment.part !== 'body' || fragment.position !== row.bodyPosition ||
        fragment.text !== content.paragraphs.join('\n') + '\n') reviewBox(row, 'EVIDENCE_MISMATCH');
  }
  verifyBoxCounts(coverage, counts);
}

function verifyBoxCounts(coverage: CompiledArticleArtifact['coverage'], counts: ReadonlyMap<string, number>) {
  for (const kind of ['text_box', 'drawing', 'legacy_graphic', 'alternate_content']) {
    const expected = counts.get(kind) ?? 0;
    if (!expected) continue;
    const findings = coverage.findings.filter(row => row.part === 'body' && row.kind === kind);
    if (findings.length !== 1 || findings[0].count !== expected) reviewBox(undefined, 'EVIDENCE_MISMATCH');
  }
}

export async function projectNativeWordTextBoxes(bytes: Buffer, coverage?: CompiledArticleArtifact['coverage']) {
  const { entries } = await loadAndValidateZipArchive(bytes, {
    archiveLabel: 'DOCX', maxCompressedBytes: 25 * 1024 * 1024, maxUncompressedBytes: 60 * 1024 * 1024,
    maxSingleEntryUncompressedBytes: 25 * 1024 * 1024, maxEntries: 1000, maxCompressionRatio: 120,
  });
  const source = readWordTextBoxSources(scanArchiveXmlEntries(entries));
  const { rows, contents, omitted } = source;
  if (omitted || !rows.length) reviewBox(undefined, 'INVENTORY_INCOMPLETE');
  const boxesByPosition = new Map<number, NativeBox[]>();
  for (const row of selectRepresentations(rows)) {
    if (row.part !== 'word/document.xml' || row.bodyPosition === null) reviewBox(row, 'BODY_BINDING_REQUIRED');
    const boxes = boxesByPosition.get(row.bodyPosition) ?? [];
    if (boxes.length >= 128) reviewBox(row, 'COUNT_UNSUPPORTED');
    boxes.push(projectBox(row, contents[row.ordinal - 1] ?? null));
    boxesByPosition.set(row.bodyPosition, boxes);
  }
  const counts = coverageCounts(rows, contents);
  if (coverage) assertBoxEvidence(coverage, source, counts);
  return { boxesByPosition, counts };
}
