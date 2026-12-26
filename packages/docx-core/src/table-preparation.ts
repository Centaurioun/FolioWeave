import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { ContentLedgerCell, ContentLedgerTable } from './content-ledger.ts';
import { decodeXmlEntities } from './xml-entities.ts';

type XmlNode = Record<string, unknown> & { ':@'?: Record<string, string> };
type MergeState = 'none' | 'restart' | 'continue';
const MAX_TABLE_NESTING_DEPTH = 16;

export interface PreparedDocxTableCell {
  sourceOrder: number;
  gridStart: number;
  gridSpan: number;
  horizontalMerge: MergeState;
  verticalMerge: MergeState;
  text: string;
  contents: Array<{ kind: 'paragraph' | 'table'; sourceOrder: number }>;
  nestedTables: PreparedDocxTable[];
}

export interface PreparedDocxTable {
  classification: 'preparation-ready' | 'review-required' | 'unsupported';
  nativePlacement: 'blocked-goal-a';
  rows: Array<{ sourceOrder: number; cells: PreparedDocxTableCell[] }>;
  unsupportedConstructs: string[];
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  preserveOrder: true,
  processEntities: false,
  trimValues: false,
  parseTagValue: false,
});

function nodeTag(node: XmlNode): string | null {
  return Object.keys(node).find((key) => key !== ':@' && key !== '#text') ?? null;
}

function children(node: XmlNode): XmlNode[] {
  const name = nodeTag(node);
  if (!name) return [];
  const value = node[name];
  return Array.isArray(value) ? value as XmlNode[] : [];
}

function is(node: XmlNode, localName: string): boolean {
  const name = nodeTag(node);
  return name === localName || name?.endsWith(`:${localName}`) === true;
}

function attr(node: XmlNode, localName: string): string | null {
  for (const [name, value] of Object.entries(node[':@'] ?? {})) {
    if (name === `@_${localName}` || name.endsWith(`:${localName}`)) return String(value);
  }
  return null;
}

function unique(values: string[]): string[] { return [...new Set(values)]; }

function acceptedText(nodes: XmlNode[]): string {
  let text = '';
  for (const node of nodes) {
    if ('#text' in node) {
      text += decodeXmlEntities(String(node['#text'] ?? ''));
      continue;
    }
    if (is(node, 'del') || is(node, 'moveFrom') || is(node, 'delText')) continue;
    if (is(node, 't')) text += acceptedText(children(node));
    else if (is(node, 'tab')) text += '\t';
    else if (is(node, 'br') || is(node, 'cr')) text += '\n';
    else text += acceptedText(children(node));
  }
  return text;
}

function acceptedCellText(cell: XmlNode, path: string, unsupported: string[], depth: number): string {
  if (depth > MAX_TABLE_NESTING_DEPTH) {
    unsupported.push(`table-text-nesting-depth-exceeded:${path}`);
    return '';
  }
  const parts: string[] = [];
  let nestedIndex = 0;
  for (const child of children(cell)) {
    if (is(child, 'p')) parts.push(acceptedText(children(child)));
    else if (is(child, 'tbl')) parts.push(acceptedTableText(child, `${path}:tbl${nestedIndex++}`, unsupported, depth + 1));
    else if (!is(child, 'tcPr')) unsupported.push(`table-cell-child-unsupported:${nodeTag(child) ?? 'unknown'}`);
  }
  return parts.join('\n');
}

function acceptedTableText(table: XmlNode, path: string, unsupported: string[], depth: number): string {
  if (depth > MAX_TABLE_NESTING_DEPTH) {
    unsupported.push(`table-text-nesting-depth-exceeded:${path}`);
    return '';
  }
  return children(table).filter((row) => is(row, 'tr')).map((row, rowIndex) =>
    children(row).filter((cell) => is(cell, 'tc')).map((cell, cellIndex) =>
      acceptedCellText(cell, `${path}:r${rowIndex}c${cellIndex}`, unsupported, depth)
    ).join('\t')
  ).join('\n');
}

function getTableNode(xml: string): XmlNode | null {
  const roots = parser.parse(xml) as XmlNode[];
  for (const root of roots) {
    if (is(root, 'tbl')) return root;
    const nestedRoot = children(root).find((child) => is(child, 'tbl'));
    if (nestedRoot) return nestedRoot;
  }
  return null;
}

function mergeProperties(cell: XmlNode, path: string, unsupported: string[]): { gridSpan: number; hMerge: MergeState; vMerge: MergeState } {
  const tcPr = children(cell).find((child) => is(child, 'tcPr'));
  const properties = tcPr ? children(tcPr) : [];
  const read = (name: 'gridSpan' | 'hMerge' | 'vMerge'): XmlNode[] => properties.filter((property) => is(property, name));
  let gridSpan = 1;
  const spans = read('gridSpan');
  if (spans.length > 1) unsupported.push(`duplicate-grid-span:${path}`);
  if (spans.length) {
    const raw = attr(spans[0], 'val');
    const value = raw === null ? NaN : Number(raw);
    if (!Number.isSafeInteger(value) || value < 1) unsupported.push(`invalid-grid-span:${path}`);
    else gridSpan = value;
  }
  const getMerge = (name: 'hMerge' | 'vMerge'): MergeState => {
    const nodes = read(name);
    if (nodes.length > 1) unsupported.push(`duplicate-${name}:${path}`);
    if (!nodes.length) return 'none';
    const value = attr(nodes[0], 'val');
    if (value === 'restart') return 'restart';
    if (value === null || value === '' || value === 'continue') return 'continue';
    unsupported.push(`invalid-${name}:${path}:${value}`);
    return 'none';
  };
  return { gridSpan, hMerge: getMerge('hMerge'), vMerge: getMerge('vMerge') };
}

function buildPreparedTable(
  tableNode: XmlNode,
  ledger: ContentLedgerTable,
  path: string,
  unsupported: string[],
  depth: number,
): PreparedDocxTable {
  if (depth > MAX_TABLE_NESTING_DEPTH) {
    unsupported.push(`table-nesting-depth-exceeded:${path}`);
    return { classification: 'unsupported', nativePlacement: 'blocked-goal-a', rows: [], unsupportedConstructs: [`table-nesting-depth-exceeded:${path}`] };
  }

  const xmlRows = children(tableNode).filter((item) => is(item, 'tr'));
  const observedMerges = new Set<string>();
  if (xmlRows.length !== ledger.rows.length) unsupported.push(`table-row-shape-mismatch:${path}`);
  const rows: PreparedDocxTable['rows'] = [];
  let priorVerticalMerges = new Map<number, number>();

  for (let rowIndex = 0; rowIndex < xmlRows.length; rowIndex++) {
    const xmlCells = children(xmlRows[rowIndex]).filter((item) => is(item, 'tc'));
    const ledgerRow = ledger.rows[rowIndex];
    if (!ledgerRow) {
      unsupported.push(`table-row-missing-ledger:${path}:r${rowIndex}`);
      continue;
    }
    if (xmlCells.length !== ledgerRow.cells.length) unsupported.push(`table-cell-shape-mismatch:${path}:r${rowIndex}`);
    if (ledgerRow.sourceOrder !== rowIndex) unsupported.push(`table-row-order-mismatch:${path}:r${rowIndex}`);

    const cells: PreparedDocxTableCell[] = [];
    let gridCursor = 0;
    let previousHorizontalMerge: MergeState = 'none';
    const nextVerticalMerges = new Map<number, number>();
    for (let cellIndex = 0; cellIndex < xmlCells.length; cellIndex++) {
      const ledgerCell = ledgerRow.cells[cellIndex];
      if (!ledgerCell) {
        unsupported.push(`table-cell-missing-ledger:${path}:r${rowIndex}c${cellIndex}`);
        continue;
      }
      if (ledgerCell.sourceOrder !== cellIndex) unsupported.push(`table-cell-order-mismatch:${path}:r${rowIndex}c${cellIndex}`);
      const cellPath = `${path}:r${rowIndex}c${cellIndex}`;
      if (acceptedCellText(xmlCells[cellIndex], cellPath, unsupported, depth) !== ledgerCell.text) unsupported.push(`table-cell-text-mismatch:${cellPath}`);
      const properties = mergeProperties(xmlCells[cellIndex], cellPath, unsupported);
      if (properties.gridSpan > 1) observedMerges.add('gridSpan');
      if (properties.hMerge !== 'none') observedMerges.add('hMerge');
      if (properties.vMerge !== 'none') observedMerges.add('vMerge');
      if (properties.vMerge === 'continue' && priorVerticalMerges.get(gridCursor) !== properties.gridSpan) {
        unsupported.push(`invalid-vertical-merge-continuation:r${rowIndex}c${cellIndex}`);
      }
      if (properties.vMerge === 'restart' || (properties.vMerge === 'continue' && priorVerticalMerges.get(gridCursor) === properties.gridSpan)) {
        nextVerticalMerges.set(gridCursor, properties.gridSpan);
      }
      if (properties.hMerge === 'continue' && previousHorizontalMerge !== 'restart' && previousHorizontalMerge !== 'continue') {
        unsupported.push(`invalid-horizontal-merge-continuation:r${rowIndex}c${cellIndex}`);
      }
      previousHorizontalMerge = properties.hMerge;

      const rawContents = children(xmlCells[cellIndex]).filter((item) => is(item, 'p') || is(item, 'tbl'));
      for (const child of children(xmlCells[cellIndex])) {
        if (!is(child, 'p') && !is(child, 'tbl') && !is(child, 'tcPr')) {
          unsupported.push(`table-cell-child-unsupported:${nodeTag(child) ?? 'unknown'}`);
        }
      }
      if (rawContents.length !== ledgerCell.contents.length) unsupported.push(`table-cell-content-shape-mismatch:${cellPath}`);
      for (let contentIndex = 0; contentIndex < Math.max(rawContents.length, ledgerCell.contents.length); contentIndex++) {
        const xmlContent = rawContents[contentIndex];
        const ledgerContent = ledgerCell.contents[contentIndex];
        if (!xmlContent || !ledgerContent) continue;
        const xmlKind = is(xmlContent, 'p') ? 'paragraph' : 'table';
        if (ledgerContent.sourceOrder !== contentIndex || ledgerContent.kind !== xmlKind) {
          unsupported.push(`table-cell-content-order-mismatch:${cellPath}`);
          continue;
        }
        if (xmlKind === 'paragraph' && ledgerContent.kind === 'paragraph'
          && acceptedText(children(xmlContent)) !== ledgerContent.paragraph.text) {
          unsupported.push(`table-cell-paragraph-text-mismatch:${cellPath}:content${contentIndex}`);
        }
      }

      const rawNested = children(xmlCells[cellIndex]).filter((item) => is(item, 'tbl'));
      const ledgerNested = ledgerCell.contents.filter((content) => content.kind === 'table').map((content) => content.table);
      const nestedTables = ledgerNested.length ? ledgerNested : ledgerCell.nestedTables;
      if (rawNested.length !== nestedTables.length) unsupported.push(`nested-table-shape-mismatch:${cellPath}`);
      const preparedNested = rawNested.flatMap((nestedNode, index) => {
        const nestedLedger = nestedTables[index];
        return nestedLedger ? [buildPreparedTable(nestedNode, nestedLedger, `${cellPath}:tbl${index}`, unsupported, depth + 1)] : [];
      });
      const contents = ledgerCell.contents.map((content, contentIndex) => {
        if (content.sourceOrder !== contentIndex) unsupported.push(`table-cell-content-order-mismatch:${cellPath}`);
        return { kind: content.kind, sourceOrder: content.sourceOrder };
      });
      if (!contents.length && (ledgerCell.paragraphs.length || nestedTables.length)) {
        unsupported.push(`table-content-order-unavailable:${cellPath}`);
      }
      cells.push({
        sourceOrder: ledgerCell.sourceOrder,
        gridStart: gridCursor,
        gridSpan: properties.gridSpan,
        horizontalMerge: properties.hMerge,
        verticalMerge: properties.vMerge,
        text: ledgerCell.text,
        contents,
        nestedTables: preparedNested,
      });
      gridCursor += properties.gridSpan;
    }
    if (ledgerRow.cells.length > xmlCells.length) unsupported.push(`table-cell-missing-xml:${path}:r${rowIndex}`);
    rows.push({ sourceOrder: rowIndex, cells });
    priorVerticalMerges = nextVerticalMerges;
  }

  const nonMergeLedgerFindings = ledger.unsupportedConstructs.filter((item) => !item.startsWith('merged-or-spanned-table-cell:'));
  unsupported.push(...nonMergeLedgerFindings.map((item) => `ledger:${item}`));
  if (ledger.classification === 'unsupported' && ledger.unsupportedConstructs.length === 0) {
    unsupported.push(`ledger-unsupported-classification-unexplained:${path}`);
  }
  for (const finding of ledger.unsupportedConstructs.filter((item) => item.startsWith('merged-or-spanned-table-cell:'))) {
    const kind = finding.split(':').at(-1);
    if (kind && !observedMerges.has(kind)) unsupported.push(`unresolved-ledger-merge-construct:${finding}`);
  }
  return { classification: 'preparation-ready', nativePlacement: 'blocked-goal-a', rows, unsupportedConstructs: [] };
}

/**
 * Maps Word table merge declarations onto the Content Ledger's ordered cell tree.
 * This is structural preparation only; native placement still requires Goal A.
 */
export function prepareDocxTablePlacement(tableXml: string, ledger: ContentLedgerTable): PreparedDocxTable {
  const unsupported: string[] = [];
  if (tableXml.length > 16 * 1024 * 1024) {
    return { classification: 'unsupported', nativePlacement: 'blocked-goal-a', rows: [], unsupportedConstructs: ['table-xml-size-limit-exceeded'] };
  }
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(tableXml)) {
    return { classification: 'unsupported', nativePlacement: 'blocked-goal-a', rows: [], unsupportedConstructs: ['unsafe-xml-declaration'] };
  }
  if (XMLValidator.validate(tableXml) !== true) {
    return { classification: 'unsupported', nativePlacement: 'blocked-goal-a', rows: [], unsupportedConstructs: ['malformed-table-xml'] };
  }
  let tableNode: XmlNode | null;
  try {
    tableNode = getTableNode(tableXml);
  } catch {
    return { classification: 'unsupported', nativePlacement: 'blocked-goal-a', rows: [], unsupportedConstructs: ['table-xml-parser-refused'] };
  }
  if (!tableNode) {
    return { classification: 'unsupported', nativePlacement: 'blocked-goal-a', rows: [], unsupportedConstructs: ['table-xml-root-missing'] };
  }
  const result = buildPreparedTable(tableNode, ledger, 'table', unsupported, 0);
  const findings = unique(unsupported);
  if (findings.length) return { ...result, classification: 'unsupported', unsupportedConstructs: findings };
  if (ledger.classification === 'review-required') return { ...result, classification: 'review-required' };
  return result;
}
