import type { DocxTrackedRevision } from '../../contracts/src/index.ts';
import {
  isUnsupportedConstructFlag,
  traverseTableNode,
  type OrderedXmlNode,
  type TraversedTable,
} from './ooxml-traversal.ts';
import { DEFAULT_MAX_XML_NESTING_DEPTH } from './safe-xml-parser.ts';

export interface TableParagraphExtraction {
  text: string;
  revisions: DocxTrackedRevision[];
  footnoteIds: string[];
  endnoteIds: string[];
  embedRelIds: string[];
  hasMath: boolean;
  hasBold: boolean;
  hasItalic: boolean;
  hasUnderline: boolean;
  hasLinks: boolean;
  hasDrawingOrImage: boolean;
  hasUnsupportedConstruct: boolean;
  unsupportedFlags: Set<string>;
}

export interface TableExtractionSummary {
  text: string;
  rows: number;
  cols: number;
  revisions: DocxTrackedRevision[];
  footnoteIds: string[];
  endnoteIds: string[];
  embedRelIds: string[];
  hasMath: boolean;
  hasBold: boolean;
  hasItalic: boolean;
  hasUnderline: boolean;
  hasLinks: boolean;
  hasDrawingOrImage: boolean;
  unsupportedFlags: string[];
  hasUnsupportedConstruct: boolean;
}

function formatTraversedTableText<T extends TableParagraphExtraction>(
  table: TraversedTable<T>
): string {
  return table.rows
    .map((row) =>
      row.cells
        .map((cell) =>
          cell.contents
            .map((content) =>
              content.kind === 'paragraph'
                ? content.paragraph.text.replace(/\r\n/g, '\n')
                : formatTraversedTableText(content.table)
            )
            .join(' / ')
        )
        .join(' | ')
    )
    .join('\n');
}

function collectTraversedTableParagraphs<T extends TableParagraphExtraction>(
  table: TraversedTable<T>
): T[] {
  const out: T[] = [];
  for (const row of table.rows) {
    for (const cell of row.cells) {
      for (const content of cell.contents) {
        if (content.kind === 'paragraph') {
          out.push(content.paragraph);
        } else {
          out.push(...collectTraversedTableParagraphs(content.table));
        }
      }
    }
  }
  return out;
}

export function extractTableSummary<T extends TableParagraphExtraction>(
  tblNode: OrderedXmlNode,
  prefix: string,
  extractParagraph: (pNode: OrderedXmlNode, maxXmlDepth: number) => T,
  maxXmlDepth = DEFAULT_MAX_XML_NESTING_DEPTH
): TableExtractionSummary {
  const traversed = traverseTableNode<T>(
    tblNode,
    prefix,
    {
      parseParagraph: (pNode) => {
        const acc = extractParagraph(pNode, maxXmlDepth);
        const flags = Array.from(acc.unsupportedFlags);
        return {
          paragraph: acc,
          unsupportedFlags: flags,
          hasUnsupportedConstruct:
            acc.hasMath ||
            acc.hasUnsupportedConstruct ||
            flags.some(isUnsupportedConstructFlag),
        };
      },
    },
    0,
    maxXmlDepth
  );

  const allParagraphs = collectTraversedTableParagraphs(traversed);
  const revisions: DocxTrackedRevision[] = [];
  const footnoteIds: string[] = [];
  const endnoteIds: string[] = [];
  const embedRelIds: string[] = [];
  const unsupportedFlags = new Set<string>(traversed.unsupportedFlags);
  let hasMath = false;
  let hasBold = false;
  let hasItalic = false;
  let hasUnderline = false;
  let hasLinks = false;
  let hasDrawingOrImage = false;
  let hasUnsupportedConstruct = traversed.hasUnsupportedConstruct;

  for (const p of allParagraphs) {
    revisions.push(...p.revisions);
    for (const fnId of p.footnoteIds) {
      if (!footnoteIds.includes(fnId)) footnoteIds.push(fnId);
    }
    for (const enId of p.endnoteIds) {
      if (!endnoteIds.includes(enId)) endnoteIds.push(enId);
    }
    embedRelIds.push(...p.embedRelIds);
    if (p.hasMath) {
      hasMath = true;
      unsupportedFlags.add('oMath');
      hasUnsupportedConstruct = true;
    }
    if (p.hasBold) hasBold = true;
    if (p.hasItalic) hasItalic = true;
    if (p.hasUnderline) hasUnderline = true;
    if (p.hasLinks) hasLinks = true;
    if (p.hasDrawingOrImage) hasDrawingOrImage = true;
    if (p.hasUnsupportedConstruct) hasUnsupportedConstruct = true;
    for (const flag of p.unsupportedFlags) unsupportedFlags.add(flag);
  }

  return {
    text: formatTraversedTableText(traversed),
    rows: traversed.rowCount,
    cols: traversed.maxCols,
    revisions,
    footnoteIds,
    endnoteIds,
    embedRelIds,
    hasMath,
    hasBold,
    hasItalic,
    hasUnderline,
    hasLinks,
    hasDrawingOrImage,
    unsupportedFlags: Array.from(unsupportedFlags),
    hasUnsupportedConstruct,
  };
}
