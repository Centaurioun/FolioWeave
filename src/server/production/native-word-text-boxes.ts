import { loadAndValidateZipArchive, scanArchiveXmlEntries } from '../../../packages/idml-core/src/index.ts';
import { readWordTextBoxSources } from '../../../packages/docx-core/src/text-box-inventory.ts';
import type { ComposeMultiArticleBlockInput } from '../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import { IssueError } from './issue.ts';

type NativeBox = NonNullable<ComposeMultiArticleBlockInput['textBoxes']>[number];
type SourceRow = ReturnType<typeof readWordTextBoxSources>['rows'][number];
const EMU_PER_POINT = 12700;

function reviewBox(row: SourceRow | undefined, reason: string): never {
  throw new IssueError('NATIVE_WORD_TEXT_BOX_' + reason + ':' + (row?.bodyPosition ?? 'auxiliary'));
}

function projectBoxPlacement(row: SourceRow): NativeBox['placement'] {
  const anchor = row.anchor;
  if (anchor?.kind === 'inline') return undefined;
  if (row.bodyAnchorUtf16 !== 0 || row.wrapMode !== 'none' ||
      anchor?.horizontal?.relativeTo !== 'column' || anchor.vertical?.relativeTo !== 'paragraph') {
    return reviewBox(row, 'REFERENCE_UNSUPPORTED');
  }
  const x = anchor.horizontal.offsetEmu, y = anchor.vertical.offsetEmu;
  if (x === null || y === null || anchor.horizontal.alignment || anchor.vertical.alignment) {
    return reviewBox(row, 'OFFSET_UNSUPPORTED');
  }
  return { kind: 'column-leading-offset', xPt: x / EMU_PER_POINT, yPt: y / EMU_PER_POINT };
}

function projectBoxDecoration(row: SourceRow): NativeBox['decoration'] {
  const geometry = row.geometry;
  if (!geometry) return undefined;
  const { paint, insetsEmu } = geometry;
  if (geometry.rotationUnits !== 0 || !paint?.rectangular || !paint.fillRgb || !paint.strokeRgb || paint.strokeWidthEmu === null ||
      !insetsEmu || insetsEmu.length !== 4 || insetsEmu.some(inset => inset === null || inset < 0)) {
    return reviewBox(row, 'DECORATION_UNSUPPORTED');
  }
  const [top, left, bottom, right] = insetsEmu;
  return {
    insetPt: [top! / EMU_PER_POINT, left! / EMU_PER_POINT, bottom! / EMU_PER_POINT, right! / EMU_PER_POINT],
    fillRgb: paint.fillRgb, strokeRgb: paint.strokeRgb, strokeWidthPt: paint.strokeWidthEmu / EMU_PER_POINT,
  };
}

function projectBox(row: SourceRow, paragraphs: readonly string[] | null): NativeBox {
  if (!paragraphs || !row.anchor || row.bodyAnchorUtf16 === null) return reviewBox(row, 'CONTENT_UNSUPPORTED');
  if (!row.nativeLayoutRepresentable) return reviewBox(row, 'LAYOUT_UNSUPPORTED');
  const { widthEmu, heightEmu } = row.anchor;
  if (!widthEmu || widthEmu < 0 || !heightEmu || heightEmu < 0) return reviewBox(row, 'DIMENSIONS_UNSUPPORTED');
  const placement = projectBoxPlacement(row);
  const decoration = projectBoxDecoration(row);
  return {
    anchorUtf16: row.bodyAnchorUtf16, widthPt: widthEmu / EMU_PER_POINT, heightPt: heightEmu / EMU_PER_POINT, paragraphs,
    ...(placement ? { placement } : {}), ...(decoration ? { decoration } : {}),
  };
}

function selectRepresentations(rows: readonly SourceRow[]): SourceRow[] {
  const direct = rows.filter(row => row.variant === 'direct' && row.alternativeGroup === null);
  const groupIds = new Set(rows.flatMap(row => row.alternativeGroup === null ? [] : [row.alternativeGroup]));
  for (const id of groupIds) {
    const group = rows.filter(row => row.alternativeGroup === id);
    const choice = group.find(row => row.variant === 'choice');
    const fallback = group.find(row => row.variant === 'fallback');
    if (group.length !== 2 || !choice || !fallback || choice.structureSha256 !== fallback.structureSha256 ||
        choice.bodyPosition !== fallback.bodyPosition || choice.bodyAnchorUtf16 !== fallback.bodyAnchorUtf16) {
      return reviewBox(choice ?? fallback, 'ALTERNATIVES_DIFFER');
    }
    direct.push(choice);
  }
  if (rows.some(row => row.variant !== 'direct' && row.alternativeGroup === null)) reviewBox(undefined, 'ALTERNATIVE_UNBOUND');
  return direct.sort((a, b) => a.ordinal - b.ordinal);
}

export async function projectNativeWordTextBoxes(bytes: Buffer) {
  const { entries } = await loadAndValidateZipArchive(bytes, {
    archiveLabel: 'DOCX', maxCompressedBytes: 25 * 1024 * 1024, maxUncompressedBytes: 60 * 1024 * 1024,
    maxSingleEntryUncompressedBytes: 25 * 1024 * 1024, maxEntries: 1000, maxCompressionRatio: 120,
  });
  const { rows, plainParagraphs, omitted } = readWordTextBoxSources(scanArchiveXmlEntries(entries));
  if (omitted || !rows.length) reviewBox(undefined, 'INVENTORY_INCOMPLETE');
  const boxesByPosition = new Map<number, NativeBox[]>();
  for (const row of selectRepresentations(rows)) {
    if (row.part !== 'word/document.xml' || row.bodyPosition === null) reviewBox(row, 'BODY_BINDING_REQUIRED');
    const boxes = boxesByPosition.get(row.bodyPosition) ?? [];
    boxes.push(projectBox(row, plainParagraphs[row.ordinal - 1] ?? null));
    boxesByPosition.set(row.bodyPosition, boxes);
  }
  return {
    boxesByPosition,
    counts: new Map<string, number>([
      ['text_box', rows.length],
      ['drawing', rows.filter(row => row.anchor).length],
      ['legacy_graphic', rows.filter(row => row.variant === 'fallback').length],
      ['alternate_content', new Set(rows.flatMap(row => row.alternativeGroup === null ? [] : [row.alternativeGroup])).size],
    ]),
  };
}
