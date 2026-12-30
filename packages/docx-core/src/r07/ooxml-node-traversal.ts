import type { DocxTrackedRevision } from '../../../contracts/src/index.ts';
import {
  assertXmlTraversalDepth,
  DEFAULT_MAX_XML_DEPTH,
  type ValidatedXmlDocument,
} from '../../../idml-core/src/index.ts';
import {
  extractDirectText,
  extractRawNotes,
  getAttr,
  getChildren,
  getTagName,
  isUnsupportedConstructFlag,
  matchesTag,
  selectAlternateContentBranch,
  traverseTableNode,
  type OrderedXmlNode,
  type TraversedTable,
} from '../ooxml-traversal.ts';
import {
  captureDeletedText,
  captureEndnoteReference,
  captureFootnoteReference,
  captureInlineText,
  captureSpecialInlineToken,
  createEmptyParagraphExtraction,
  finalizeRunFormatting,
  inspectParagraphProperties,
  inspectRunProperties,
  type ExtractedNoteData,
  type ParagraphExtraction,
  type RunFormattingFlags,
  type TableExtractionSummary,
  type WalkContext,
} from './inline-capture.ts';

function walkTrackedRevisionNode(
  node: OrderedXmlNode,
  children: OrderedXmlNode[],
  acc: ParagraphExtraction,
  inDeletion: boolean,
  unsupportedFlag: string | null,
  depth: number,
  maxDepth: number
): void {
  acc.hasTrackedChanges = true;
  if (unsupportedFlag) {
    acc.unsupportedFlags.add(unsupportedFlag);
  }
  const author = getAttr(node, 'author');
  const date = getAttr(node, 'date');
  const revBuf = { text: '' };
  walkParagraphChildren(
    children,
    acc,
    {
      inDeletion,
      inInsertion: !inDeletion,
      revisionBuffer: revBuf,
    },
    depth + 1,
    maxDepth
  );
  acc.revisions.push({
    type: inDeletion ? 'deletion' : 'insertion',
    author,
    date,
    text: revBuf.text,
  });
}

function walkRunNode(
  runChildren: OrderedXmlNode[],
  acc: ParagraphExtraction,
  ctx: WalkContext,
  depth = 0,
  maxDepth = DEFAULT_MAX_XML_DEPTH
): void {
  assertXmlTraversalDepth(depth, maxDepth, 'OOXML run traversal');
  const flags: RunFormattingFlags = {
    bold: false,
    italic: false,
    underline: false,
  };
  let runText = '';

  for (const child of runChildren) {
    const tag = getTagName(child);
    const grandChildren = getChildren(child);

    if (matchesTag(tag, 'rPr')) {
      inspectRunProperties(grandChildren, acc, flags);
    } else if (matchesTag(tag, 't')) {
      const tVal = extractDirectText(grandChildren);
      runText += captureInlineText(tVal, acc, ctx);
    } else if (matchesTag(tag, 'delText')) {
      const delVal = extractDirectText(grandChildren);
      captureDeletedText(delVal, acc, ctx);
    } else if (matchesTag(tag, 'instrText')) {
      // Field instruction code (e.g. HYPERLINK / REF / PAGEREF) — do not pollute editorial prose
      acc.unsupportedFlags.add('fieldInstruction(w:instrText)');
    } else if (matchesTag(tag, 'footnoteReference')) {
      captureFootnoteReference(child, acc);
    } else if (matchesTag(tag, 'endnoteReference')) {
      captureEndnoteReference(child, acc);
    } else if (matchesTag(tag, 'commentReference')) {
      acc.unsupportedFlags.add('commentReference');
    } else if (matchesTag(tag, 'drawing') || matchesTag(tag, 'pict') || matchesTag(tag, 'object')) {
      acc.hasDrawingOrImage = true;
      walkParagraphChildren(grandChildren, acc, ctx, depth + 1, maxDepth);
    } else if (matchesTag(tag, 'oMath') || matchesTag(tag, 'oMathPara')) {
      acc.hasMath = true;
      acc.hasUnsupportedConstruct = true;
    } else if (matchesTag(tag, 'AlternateContent')) {
      acc.unsupportedFlags.add('mc:AlternateContent');
      acc.hasUnsupportedConstruct = true;
      const selected = selectAlternateContentBranch(grandChildren);
      if (selected.children.length > 0) {
        walkRunNode(selected.children, acc, ctx, depth + 1, maxDepth);
      }
    } else if (matchesTag(tag, 'r')) {
      walkRunNode(grandChildren, acc, ctx, depth + 1, maxDepth);
    } else {
      const special = captureSpecialInlineToken(child, acc, ctx);
      if (special.matched) {
        runText += special.appendedRunText;
      } else if (grandChildren.length > 0) {
        walkParagraphChildren(grandChildren, acc, ctx, depth + 1, maxDepth);
      }
    }
  }

  finalizeRunFormatting(acc, ctx, runText.length, flags);
}

export function walkParagraphChildren(
  nodes: OrderedXmlNode[],
  acc: ParagraphExtraction,
  ctx: WalkContext = { inDeletion: false, inInsertion: false, revisionBuffer: null },
  depth = 0,
  maxDepth = DEFAULT_MAX_XML_DEPTH
): void {
  assertXmlTraversalDepth(depth, maxDepth, 'OOXML paragraph traversal');
  for (const node of nodes) {
    if ('#text' in node) {
      continue;
    }
    const tag = getTagName(node);
    const children = getChildren(node);

    if (matchesTag(tag, 'pPr')) {
      inspectParagraphProperties(children, acc);
    } else if (matchesTag(tag, 'r')) {
      walkRunNode(children, acc, ctx, depth + 1, maxDepth);
    } else if (matchesTag(tag, 'ins')) {
      walkTrackedRevisionNode(node, children, acc, false, null, depth, maxDepth);
    } else if (matchesTag(tag, 'del')) {
      walkTrackedRevisionNode(node, children, acc, true, null, depth, maxDepth);
    } else if (matchesTag(tag, 'moveFrom')) {
      walkTrackedRevisionNode(node, children, acc, true, 'moveFrom', depth, maxDepth);
    } else if (matchesTag(tag, 'moveTo')) {
      walkTrackedRevisionNode(node, children, acc, false, 'moveTo', depth, maxDepth);
    } else if (matchesTag(tag, 'hyperlink')) {
      acc.hasLinks = true;
      walkParagraphChildren(children, acc, ctx, depth + 1, maxDepth);
    } else if (matchesTag(tag, 'fldSimple')) {
      acc.unsupportedFlags.add('fldSimple');
      walkParagraphChildren(children, acc, ctx, depth + 1, maxDepth);
    } else if (matchesTag(tag, 'sdt')) {
      acc.unsupportedFlags.add('structuredDocumentTag(w:sdt)');
      walkParagraphChildren(children, acc, ctx, depth + 1, maxDepth);
    } else if (matchesTag(tag, 'smartTag')) {
      acc.unsupportedFlags.add('smartTag');
      walkParagraphChildren(children, acc, ctx, depth + 1, maxDepth);
    } else if (matchesTag(tag, 'drawing') || matchesTag(tag, 'pict')) {
      acc.hasDrawingOrImage = true;
      walkParagraphChildren(children, acc, ctx, depth + 1, maxDepth);
    } else if (matchesTag(tag, 'blip')) {
      const embed = getAttr(node, 'embed');
      if (embed) acc.embedRelIds.push(embed);
    } else if (matchesTag(tag, 'oMath') || matchesTag(tag, 'oMathPara')) {
      acc.hasMath = true;
      acc.hasUnsupportedConstruct = true;
    } else if (matchesTag(tag, 'AlternateContent')) {
      acc.unsupportedFlags.add('mc:AlternateContent');
      acc.hasUnsupportedConstruct = true;
      const selected = selectAlternateContentBranch(children);
      if (selected.children.length > 0) {
        walkParagraphChildren(selected.children, acc, ctx, depth + 1, maxDepth);
      }
    } else if (children.length > 0) {
      walkParagraphChildren(children, acc, ctx, depth + 1, maxDepth);
    }
  }
}

function formatTraversedTableText(table: TraversedTable<ParagraphExtraction>): string {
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

function collectTraversedTableParagraphs(
  table: TraversedTable<ParagraphExtraction>
): ParagraphExtraction[] {
  const out: ParagraphExtraction[] = [];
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

export function extractTableSummary(
  tblNode: OrderedXmlNode,
  prefix: string
): TableExtractionSummary {
  const traversed = traverseTableNode<ParagraphExtraction>(tblNode, prefix, {
    parseParagraph: (pNode) => {
      const acc = createEmptyParagraphExtraction();
      walkParagraphChildren(getChildren(pNode), acc);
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
  });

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

export function extractDocumentBodyChildren(docTree: OrderedXmlNode[]): OrderedXmlNode[] {
  let bodyChildren: OrderedXmlNode[] = [];
  for (const rootNode of docTree) {
    if (matchesTag(getTagName(rootNode), 'document')) {
      for (const child of getChildren(rootNode)) {
        if (matchesTag(getTagName(child), 'body')) {
          bodyChildren = getChildren(child);
          break;
        }
      }
    }
  }
  return bodyChildren;
}

export function loadNoteMap(
  entries: Parameters<typeof extractRawNotes>[0],
  partPath: 'word/footnotes.xml' | 'word/endnotes.xml',
  kind: 'footnote' | 'endnote',
  validatedXmlDocs?: ReadonlyMap<string, ValidatedXmlDocument>
): Map<string, ExtractedNoteData> {
  const map = new Map<string, ExtractedNoteData>();
  for (const rawNote of extractRawNotes(entries, partPath, kind, validatedXmlDocs)) {
    const paraTexts: string[] = [];
    const noteRevisions: DocxTrackedRevision[] = [];
    const noteUnsupported = new Set<string>();
    const noteEmbedRelIds: string[] = [];
    let noteHasUnsupported = false;
    for (const pNode of rawNote.paragraphs) {
      const acc = createEmptyParagraphExtraction();
      walkParagraphChildren(getChildren(pNode), acc);
      if (acc.text.length > 0) {
        paraTexts.push(acc.text.replace(/\r\n/g, '\n'));
      }
      noteRevisions.push(...acc.revisions);
      noteEmbedRelIds.push(...acc.embedRelIds);
      if (acc.hasMath || acc.hasUnsupportedConstruct) {
        noteHasUnsupported = true;
      }
      for (const flag of acc.unsupportedFlags) {
        noteUnsupported.add(flag);
        if (isUnsupportedConstructFlag(flag)) {
          noteHasUnsupported = true;
        }
      }
    }
    const combinedText = paraTexts.join('\n');
    if (
      combinedText.length > 0 ||
      noteRevisions.length > 0 ||
      noteEmbedRelIds.length > 0 ||
      noteHasUnsupported
    ) {
      map.set(rawNote.id, {
        text: combinedText,
        revisions: noteRevisions,
        unsupportedFlags: Array.from(noteUnsupported),
        hasUnsupportedConstruct: noteHasUnsupported,
        embedRelIds: noteEmbedRelIds,
        rels: rawNote.rels,
      });
    }
  }
  return map;
}
