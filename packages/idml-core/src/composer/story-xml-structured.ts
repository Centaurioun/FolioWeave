import type { ComposeIdmlParagraph, ComposeIdmlStoryRequest } from './index.ts';

export interface ComposeIdmlTableCell {
  text: string;
  colSpan?: number;
  rowSpan?: number;
}

export interface ComposeIdmlTableRow {
  cells: ComposeIdmlTableCell[];
}

export interface ComposeIdmlTable {
  rows: ComposeIdmlTableRow[];
  tableStyleId?: string;
  cellStyleId?: string;
}

export interface ComposeIdmlEndnote {
  endnoteId: string;
  markerText?: string;
}

export interface OrderedXmlNode {
  ':@'?: Record<string, string>;
  '#text'?: string;
  [tag: string]: unknown;
}

export function buildTableParagraphStyleRangeNode(input: {
  table: ComposeIdmlTable;
  index: number;
  totalParagraphs: number;
  pStyleAttr: string;
  characterStyleId?: string;
  normalizeStyleIdForXmlAttribute: (styleId: string) => string;
  escapeXml: (value: string) => string;
  toIdmlText: (value: string) => string;
}): OrderedXmlNode {
  const {
    table,
    index,
    totalParagraphs,
    pStyleAttr,
    characterStyleId,
    normalizeStyleIdForXmlAttribute,
    escapeXml,
    toIdmlText,
  } = input;
  const bodyRowCount = table.rows.length;
  const columnCount = Math.max(
    1,
    ...table.rows.map((row) =>
      row.cells.reduce((sum, cell) => sum + Math.max(1, cell.colSpan ?? 1), 0)
    )
  );
  const tableSelf = `fw_tbl_${index}`;
  const tableChildren: OrderedXmlNode[] = [];
  for (let r = 0; r < bodyRowCount; r++) {
    tableChildren.push({
      Row: [],
      ':@': { '@_Self': `${tableSelf}_r${r}`, '@_Name': String(r) },
    });
  }
  for (let c = 0; c < columnCount; c++) {
    tableChildren.push({
      Column: [],
      ':@': { '@_Self': `${tableSelf}_c${c}`, '@_Name': String(c) },
    });
  }
  for (let r = 0; r < bodyRowCount; r++) {
    const row = table.rows[r]!;
    let colIdx = 0;
    for (const cell of row.cells) {
      const colSpan = Math.max(1, cell.colSpan ?? 1);
      const rowSpan = Math.max(1, cell.rowSpan ?? 1);
      const cellAttrs: Record<string, string> = {
        '@_Self': `${tableSelf}_c${colIdx}_r${r}`,
        '@_Name': `${colIdx}:${r}`,
        '@_RowSpan': String(rowSpan),
        '@_ColumnSpan': String(colSpan),
      };
      if (table.cellStyleId) {
        cellAttrs['@_AppliedCellStyle'] = normalizeStyleIdForXmlAttribute(table.cellStyleId);
      }
      const cellCharAttrs: Record<string, string> = {};
      if (characterStyleId) {
        cellCharAttrs['@_AppliedCharacterStyle'] = normalizeStyleIdForXmlAttribute(characterStyleId);
      }
      tableChildren.push({
        Cell: [
          {
            ParagraphStyleRange: [
              {
                CharacterStyleRange: [{ Content: [{ '#text': escapeXml(toIdmlText(cell.text)) }] }],
                ...(Object.keys(cellCharAttrs).length > 0 ? { ':@': cellCharAttrs } : {}),
              },
            ],
            ':@': { '@_AppliedParagraphStyle': pStyleAttr },
          },
        ],
        ':@': cellAttrs,
      });
      colIdx += colSpan;
    }
  }
  const tableAttrs: Record<string, string> = {
    '@_Self': tableSelf,
    '@_HeaderRowCount': '0',
    '@_FooterRowCount': '0',
    '@_BodyRowCount': String(bodyRowCount),
    '@_ColumnCount': String(columnCount),
  };
  if (table.tableStyleId) {
    tableAttrs['@_AppliedTableStyle'] = normalizeStyleIdForXmlAttribute(table.tableStyleId);
  }
  const charChildren: OrderedXmlNode[] = [{ Table: tableChildren, ':@': tableAttrs }];
  if (index < totalParagraphs - 1) {
    charChildren.push({ Br: [] });
  }
  const charAttrs: Record<string, string> = {};
  if (characterStyleId) {
    charAttrs['@_AppliedCharacterStyle'] = normalizeStyleIdForXmlAttribute(characterStyleId);
  }
  return {
    ParagraphStyleRange: [
      {
        CharacterStyleRange: charChildren,
        ...(Object.keys(charAttrs).length > 0 ? { ':@': charAttrs } : {}),
      },
    ],
    ':@': { '@_AppliedParagraphStyle': pStyleAttr },
  };
}

export function normalizeComposedParagraphs(
  request: Pick<ComposeIdmlStoryRequest, 'text' | 'paragraphs' | 'paragraphStyleId' | 'characterStyleId'>
): ComposeIdmlParagraph[] {
  if (request.text !== undefined && request.paragraphs !== undefined) throw new Error('Provide either text or paragraphs, not both.');
  if (request.text === undefined && request.paragraphs === undefined) throw new Error('Missing required Story composition input.');
  const inputParagraphs = request.paragraphs ?? [request.text!];
  if (!Array.isArray(inputParagraphs) || inputParagraphs.length === 0) throw new Error('Paragraphs must be a non-empty ordered array.');
  const paragraphs = inputParagraphs.map((item): ComposeIdmlParagraph => {
    if (typeof item === 'string') {
      if (!request.paragraphStyleId) throw new Error('paragraphStyleId is required when paragraphs are strings.');
      return { text: item, paragraphStyleId: request.paragraphStyleId, characterStyleId: request.characterStyleId };
    }
    if (!item || typeof item !== 'object' || typeof item.text !== 'string' || !item.paragraphStyleId) throw new Error('Mapped paragraphs require text and paragraphStyleId.');
    if ('runs' in item && (item as { runs?: unknown }).runs !== undefined) {
      throw new Error('Partial multi-run formatting is not supported by the offline Story composer.');
    }
    const characterRuns = item.characterRuns?.map((run) => ({
      text: run.text,
      ...(run.characterStyleId !== undefined ? { characterStyleId: run.characterStyleId } : {}),
    }));
    if (characterRuns && (
      characterRuns.length === 0 || characterRuns.some((run) =>
        typeof run.text !== 'string' ||
        (run.characterStyleId !== undefined && (typeof run.characterStyleId !== 'string' || run.characterStyleId.trim().length === 0))
      ) ||
      characterRuns.map((run) => run.text).join('') !== item.text
    )) {
      throw new Error('Character-style runs must be a non-empty ordered partition of paragraph text.');
    }
    return {
      text: item.text,
      paragraphStyleId: item.paragraphStyleId,
      characterStyleId: item.characterStyleId ?? request.characterStyleId,
      ...(characterRuns ? { characterRuns } : {}),
      ...(item.table ? { table: item.table } : {}),
      ...(item.endnote ? { endnote: item.endnote } : {}),
    };
  });
  const invalidControlChar = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;
  if (
    paragraphs.some(
      ({ text, table }) =>
        invalidControlChar.test(text) ||
        Boolean(table?.rows.some((row) => row.cells.some((cell) => invalidControlChar.test(cell.text))))
    )
  ) {
    throw new Error('Text contains XML-invalid control characters.');
  }
  return paragraphs;
}
