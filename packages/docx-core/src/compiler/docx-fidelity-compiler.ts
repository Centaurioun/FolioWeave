import crypto from 'node:crypto';
import { XMLBuilder } from 'fast-xml-parser';
import {
  openValidatedZipArchive,
  type ValidatedZipEntry,
  type ZipSecurityLimits,
} from '../../../idml-core/src/index.ts';
import { loadDocxLedgerEntries } from '../docx-archive-loader.ts';
import { buildDocxContentLedgerFromEntries, type ContentLedgerBlock, type DocxContentLedger } from '../content-ledger.ts';
import { parseSafeDocxXml } from '../safe-xml-parser.ts';
import { prepareCharacterRunMapping } from '../run-fidelity.ts';
import { prepareDocxTablePlacement } from '../table-preparation.ts';
import { prepareDocxNotePlacement } from '../note-preparation.ts';
import { prepareDocxFieldReference } from '../reference-preparation.ts';
import { buildDocxMediaLibrary } from '../media-preparation.ts';
import {
  DocxFidelityBlock,
  DocxFidelityCompilationResult,
  DocxFidelityCompilationResultSchema,
  DocxFidelityCompilerOptions,
  DocxFidelityFieldReference,
  DocxFidelityHyperlink,
  DocxFidelityIR,
  DocxFidelityMediaOccurrence,
  DocxFidelityNoteReferenceRef,
  DocxFidelityParagraphBlock,
  DocxFidelityRevision,
  DocxFidelityRun,
  DocxFidelityTableBlock,
  DocxFidelityUnsupportedBlock,
  SCHEMA_VERSION,
} from './ir-types.ts';
import { generateDocxLossReport } from './loss-accounting.ts';
import { generateDocxNativePlacementPlan } from './placement-planner.ts';

type XmlNode = Record<string, unknown> & { ':@'?: Record<string, string> };

function tag(node: XmlNode): string | null {
  return Object.keys(node).find((key) => key !== ':@' && key !== '#text') ?? null;
}

function children(node: XmlNode): XmlNode[] {
  const name = tag(node);
  if (!name) return [];
  const value = node[name];
  return Array.isArray(value) ? (value as XmlNode[]) : [];
}

function is(node: XmlNode, localName: string): boolean {
  const name = tag(node);
  return name === localName || name?.endsWith(`:${localName}`) === true;
}

function digest(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function extractTableXmlByOrder(parsedDoc: XmlNode[]): Map<number, string> {
  const xmlBuilder = new XMLBuilder({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    preserveOrder: true,
    processEntities: true,
  });
  let bodyNode: XmlNode | undefined;
  for (const root of parsedDoc) {
    bodyNode = children(root).find((child) => is(child, 'body'));
    if (bodyNode) break;
  }
  const tableXmlByOrder = new Map<number, string>();
  if (!bodyNode) return tableXmlByOrder;
  let childOrder = 0;
  for (const child of children(bodyNode)) {
    if ('#text' in child || is(child, 'sectPr')) continue;
    if (is(child, 'tbl')) tableXmlByOrder.set(childOrder, xmlBuilder.build([child]));
    childOrder += 1;
  }
  return tableXmlByOrder;
}

function compileParagraphRuns(
  block: ContentLedgerBlock,
  unsupportedConstructs: string[],
  currentClass: DocxFidelityParagraphBlock['classification'],
): { runs: DocxFidelityRun[]; classification: DocxFidelityParagraphBlock['classification'] } {
  if (block.runs.length === 0 && block.text.length > 0) {
    return { runs: [], classification: 'unsupported' };
  }
  try {
    const mapping = prepareCharacterRunMapping(block);
    const runs = mapping.runs.map((r) => ({
      id: r.id ?? `${block.id}:run-${r.sourceOrder}`,
      sourceOrder: r.sourceOrder,
      text: r.text,
      startUtf16: r.startUtf16,
      endUtf16: r.endUtf16,
      startCodePoint: r.startCodePoint,
      endCodePoint: r.endCodePoint,
      formatting: {
        bold: r.formatting.bold,
        italic: r.formatting.italic,
        underline: r.formatting.underline,
        characterStyle: r.formatting.characterStyle,
      },
      ...(r.formattingHints ? { formattingHints: { ...r.formattingHints } } : {}),
      revision: r.revision ?? null,
    }));
    return { runs, classification: currentClass };
  } catch (err: unknown) {
    unsupportedConstructs.push(`character-run-mapping-failure:${err instanceof Error ? err.message : String(err)}`);
    return { runs: [], classification: 'unsupported' };
  }
}

function compileParagraphFields(
  block: ContentLedgerBlock,
  unsupportedConstructs: string[],
  currentClass: DocxFidelityParagraphBlock['classification'],
): { fieldReferences: DocxFidelityFieldReference[]; classification: DocxFidelityParagraphBlock['classification'] } {
  let classification = currentClass;
  const fieldReferences: DocxFidelityFieldReference[] = [];
  for (const fieldRef of block.fieldReferences ?? []) {
    const prepared = prepareDocxFieldReference(
      {
        instruction: fieldRef.instruction,
        cachedResult: fieldRef.cachedResult,
        startUtf16: fieldRef.startUtf16,
        startCodePoint: fieldRef.startCodePoint,
        sourcePath: fieldRef.sourcePath,
        revision: fieldRef.revision,
      },
      block.text,
    );
    if (prepared.classification === 'unsupported') {
      classification = 'unsupported';
      if (prepared.reason) unsupportedConstructs.push(prepared.reason);
    } else if (prepared.classification === 'review-required') {
      if (classification === 'supported-text') classification = 'review-required';
      if (prepared.reason) unsupportedConstructs.push(prepared.reason);
    }
    fieldReferences.push({
      instruction: fieldRef.instruction,
      kind: prepared.kind,
      displayText: prepared.displayText,
      target: prepared.target,
      range: prepared.range,
      classification: prepared.classification,
      sourcePath: prepared.sourcePath,
      revision: prepared.revision,
      reason: prepared.reason,
    });
  }
  return { fieldReferences, classification };
}

function compileParagraphBlock(block: ContentLedgerBlock): DocxFidelityParagraphBlock {
  const unsupportedConstructs = [...block.unsupportedConstructs];
  let classification = block.classification;

  const charStyles = new Set(
    block.runs.map((r) => r.formatting.characterStyle).filter((s): s is string => s !== null),
  );
  if (charStyles.size > 0) {
    if (classification === 'supported-text') classification = 'review-required';
    unsupportedConstructs.push(
      ...[...charStyles].map((style) => `character-style-not-representable-in-native-placement:${style}`),
    );
  }
  if (block.hyperlinks.length > 0) {
    if (classification === 'supported-text') classification = 'review-required';
    unsupportedConstructs.push('hyperlink-not-representable-in-native-placement');
  }

  const runOutcome = compileParagraphRuns(block, unsupportedConstructs, classification);
  const fieldOutcome = compileParagraphFields(block, unsupportedConstructs, runOutcome.classification);

  const noteReferences: DocxFidelityNoteReferenceRef[] = block.noteReferences.map((ref) => ({
    kind: ref.kind,
    noteId: ref.noteId,
    anchorUtf16: ref.startUtf16,
    anchorCodePoint: Array.from(block.text.slice(0, ref.startUtf16)).length,
    sourcePath: ref.sourcePath,
  }));
  const hyperlinks: DocxFidelityHyperlink[] = block.hyperlinks.map((h) => ({
    relationshipId: h.relationshipId,
    target: h.target,
    displayText: h.displayText,
    startUtf16: h.startUtf16,
    endUtf16: h.endUtf16,
    sourcePath: h.sourcePath,
  }));
  const media: DocxFidelityMediaOccurrence[] = block.media.map((m) => ({
    sourceBlockId: block.id,
    sourceOrder: block.sourceOrder,
    sourcePath: block.sourcePath,
    relationshipId: m.relationshipId,
  }));
  const revisions: DocxFidelityRevision[] = block.revisions.map((rev) => ({
    kind: rev.kind,
    revisionId: rev.revisionId,
    author: rev.author,
    date: rev.date,
    text: rev.text,
    startUtf16: rev.startUtf16,
    endUtf16: rev.endUtf16,
    sourcePath: rev.sourcePath,
  }));

  return {
    kind: 'paragraph',
    id: block.id,
    sourceOrder: block.sourceOrder,
    sourcePart: block.sourcePart,
    sourcePath: block.sourcePath,
    styleName: block.styleName,
    text: block.text,
    codePointCount: Array.from(block.text).length,
    runs: runOutcome.runs,
    hyperlinks,
    fieldReferences: fieldOutcome.fieldReferences,
    noteReferences,
    media,
    revisions,
    classification: fieldOutcome.classification,
    unsupportedConstructs: [...new Set(unsupportedConstructs)],
  };
}

function compileTableBlock(block: ContentLedgerBlock, tableXmlByOrder: ReadonlyMap<number, string>): DocxFidelityTableBlock {
  const tableXml = tableXmlByOrder.get(block.sourceOrder) ?? '<w:tbl></w:tbl>';
  const preparedTable = block.table
    ? prepareDocxTablePlacement(tableXml, block.table)
    : {
        classification: 'unsupported' as const,
        nativePlacement: 'blocked-goal-a' as const,
        rows: [],
        unsupportedConstructs: ['table-ledger-missing'],
      };
  return {
    kind: 'table',
    id: block.id,
    sourceOrder: block.sourceOrder,
    sourcePart: block.sourcePart,
    sourcePath: block.sourcePath,
    text: block.text,
    table: preparedTable,
    classification: preparedTable.classification,
    unsupportedConstructs: [...new Set([...block.unsupportedConstructs, ...preparedTable.unsupportedConstructs])],
  };
}

function compileLedgerBlock(
  block: ContentLedgerBlock,
  tableXmlByOrder: ReadonlyMap<number, string>,
): DocxFidelityBlock {
  if (block.kind === 'paragraph') return compileParagraphBlock(block);
  if (block.kind === 'table') return compileTableBlock(block, tableXmlByOrder);
  const unsupportedBlock: DocxFidelityUnsupportedBlock = {
    kind: 'unsupported',
    id: block.id,
    sourceOrder: block.sourceOrder,
    sourcePart: block.sourcePart,
    sourcePath: block.sourcePath,
    text: block.text,
    construct: block.unsupportedConstructs[0] ?? 'unsupported-block',
    evidenceText: block.text || null,
    classification: 'unsupported',
    unsupportedConstructs: block.unsupportedConstructs,
  };
  return unsupportedBlock;
}

function assembleFidelityIr(params: {
  ledger: DocxContentLedger;
  irBlocks: DocxFidelityBlock[];
  notePrep: ReturnType<typeof prepareDocxNotePlacement>;
  mediaLibrary: ReturnType<typeof buildDocxMediaLibrary>;
}): DocxFidelityIR {
  const { ledger, irBlocks, notePrep, mediaLibrary } = params;
  const totalCharacters = irBlocks.reduce((sum, b) => sum + b.text.length, 0);
  const totalCodePoints = irBlocks.reduce((sum, b) => sum + Array.from(b.text).length, 0);
  const totalRuns = irBlocks.reduce((sum, b) => (b.kind === 'paragraph' ? sum + b.runs.length : sum), 0);
  const fieldReferenceCount = irBlocks.reduce(
    (sum, b) => (b.kind === 'paragraph' ? sum + b.fieldReferences.length : sum),
    0,
  );

  return {
    schemaVersion: SCHEMA_VERSION,
    format: 'folioweave-docx-fidelity-ir',
    source: {
      articleId: ledger.source.articleId,
      fileId: ledger.source.fileId,
      fileName: ledger.source.fileName,
      sha256: ledger.source.sha256,
      byteLength: ledger.source.byteLength,
      importedAt: new Date().toISOString(),
    },
    fingerprints: {
      sourceBytesSha256: ledger.fingerprints.sourceBytesSha256,
      sourceTextSha256: ledger.fingerprints.sourceTextSha256,
      representationSha256: ledger.fingerprints.representationSha256,
    },
    blocks: irBlocks,
    notes: {
      references: notePrep.references,
      definitions: notePrep.definitions,
      unlinkedNotes: notePrep.unlinkedNotes,
      issues: notePrep.issues,
    },
    mediaLibrary,
    accounting: {
      totalBlocks: irBlocks.length,
      paragraphBlocks: irBlocks.filter((b) => b.kind === 'paragraph').length,
      tableBlocks: irBlocks.filter((b) => b.kind === 'table').length,
      unsupportedBlocks: irBlocks.filter((b) => b.kind === 'unsupported' || b.classification === 'unsupported').length,
      totalCharacters,
      totalCodePoints,
      totalRuns,
      footnoteCount: notePrep.definitions.filter((d) => d.kind === 'footnote').length,
      endnoteCount: notePrep.definitions.filter((d) => d.kind === 'endnote').length,
      mediaAssetCount: mediaLibrary.assets.length,
      fieldReferenceCount,
    },
  };
}

/**
 * Unified production-oriented DOCX Fidelity Compiler pipeline.
 */
export async function compileDocxFidelity(
  docxBuffer: Buffer,
  options: DocxFidelityCompilerOptions = {},
): Promise<DocxFidelityCompilationResult> {
  const initialHash = digest(docxBuffer);
  const maxUncompressed = options.maxUncompressedBytes ?? 60 * 1024 * 1024;
  const limits: ZipSecurityLimits = {
    archiveLabel: 'DOCX',
    maxCompressedBytes: options.maxCompressedBytes ?? 25 * 1024 * 1024,
    maxUncompressedBytes: maxUncompressed,
    maxSingleEntryUncompressedBytes:
      options.maxSingleEntryUncompressedBytes ?? Math.min(maxUncompressed, 25 * 1024 * 1024),
    maxEntries: options.maxEntries ?? 1000,
    maxCompressionRatio: options.maxCompressionRatio ?? 120,
  };

  const archive = openValidatedZipArchive(docxBuffer, limits);
  let entries: Map<string, ValidatedZipEntry>;
  let decodedXmlEntries: Map<string, string>;
  try {
    if (!archive.has('word/document.xml')) {
      throw new Error('GECERSIZ_DOCX_YAPISI: Arşivde "word/document.xml" bulunamadı.');
    }
    ({ entries, decodedXmlEntries } = await loadDocxLedgerEntries(archive));
  } finally {
    archive.close();
  }
  const parsedDoc = parseSafeDocxXml<XmlNode[]>(decodedXmlEntries.get('word/document.xml')!, 'word/document.xml');

  const ledger: DocxContentLedger = buildDocxContentLedgerFromEntries(
    { entries, sourceBytesSha256: initialHash, byteLength: docxBuffer.length, parsedDocumentXml: parsedDoc },
    { articleId: options.articleId, sourceFileId: options.sourceFileId, fileName: options.fileName },
  );

  const tableXmlByOrder = extractTableXmlByOrder(parsedDoc);
  const irBlocks = ledger.blocks.map((block) => compileLedgerBlock(block, tableXmlByOrder));
  const notePrep = prepareDocxNotePlacement(ledger);
  const mediaLibrary = buildDocxMediaLibrary(ledger, { rightsBySha256: options.rightsBySha256 });
  const ir = assembleFidelityIr({ ledger, irBlocks, notePrep, mediaLibrary });
  const lossReport = generateDocxLossReport({ ledger, blocks: irBlocks, notes: notePrep, mediaLibrary });
  const placementPlan = generateDocxNativePlacementPlan(ir, lossReport);

  if (digest(docxBuffer) !== initialHash) {
    throw new Error('IMMUTABILITY_VIOLATION: Kaynak DOCX baytları derleme sırasında değiştirildi.');
  }

  return DocxFidelityCompilationResultSchema.parse({
    ir,
    lossReport,
    placementPlan,
    compilationTimestamp: new Date().toISOString(),
  });
}
