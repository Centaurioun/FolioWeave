import crypto from 'node:crypto';
import { XMLBuilder } from 'fast-xml-parser';
import {
  decodeAndValidateXmlBuffer,
  loadAndValidateZipArchive,
  ZipSecurityLimits,
} from '../../../idml-core/src/index.ts';
import { buildDocxContentLedgerFromEntries, DocxContentLedger } from '../content-ledger.ts';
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

/**
 * Unified production-oriented DOCX Fidelity Compiler pipeline.
 *
 * Unifies the PR #20 Content Ledger and PR #39 preparation modules into a
 * deterministic, typed DOCX-to-native-placement intermediate representation (IR),
 * comprehensive loss accounting report, and PR #40 compatible native placement plan.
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

  // 1. Unpack ZIP and validate security invariants
  const { entries } = await loadAndValidateZipArchive(docxBuffer, limits);
  if (!entries.has('word/document.xml')) {
    throw new Error('GECERSIZ_DOCX_YAPISI: Arşivde "word/document.xml" bulunamadı.');
  }

  let docXml: string | undefined;
  for (const [name, entry] of entries) {
    const lowerName = name.toLowerCase();
    if (lowerName.endsWith('.xml') || lowerName.endsWith('.rels')) {
      const decoded = decodeAndValidateXmlBuffer(entry.buffer, name);
      if (name === 'word/document.xml') {
        docXml = decoded;
      }
    }
  }

  // 2. Parse word/document.xml once with gated entity decoding and share validated entries + AST with the content ledger
  const parsedDoc = parseSafeDocxXml<XmlNode[]>(
    docXml ?? decodeAndValidateXmlBuffer(entries.get('word/document.xml')!.buffer, 'word/document.xml'),
    'word/document.xml',
    options.maxXmlDepth !== undefined ? { maxNestingDepth: options.maxXmlDepth } : undefined,
  );
  const xmlBuilder = new XMLBuilder({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    preserveOrder: true,
    processEntities: true,
  });

  // 3. Build base content ledger (PR #20 + PR #39) from pre-validated entries and AST
  const ledger: DocxContentLedger = buildDocxContentLedgerFromEntries(
    {
      entries,
      sourceBytesSha256: initialHash,
      byteLength: docxBuffer.length,
      parsedDocumentXml: parsedDoc,
    },
    {
      articleId: options.articleId,
      sourceFileId: options.sourceFileId,
      fileName: options.fileName,
      maxXmlDepth: options.maxXmlDepth,
    },
  );

  // Extract table XML nodes in exact body child order from the same parsed AST
  let bodyNode: XmlNode | undefined;
  for (const root of parsedDoc) {
    for (const child of children(root)) {
      if (is(child, 'body')) {
        bodyNode = child;
        break;
      }
    }
    if (bodyNode) break;
  }

  const tableXmlByOrder = new Map<number, string>();
  if (bodyNode) {
    let childOrder = 0;
    for (const child of children(bodyNode)) {
      if ('#text' in child || is(child, 'sectPr')) continue;
      if (is(child, 'tbl')) {
        const tableXml = xmlBuilder.build([child]);
        tableXmlByOrder.set(childOrder, tableXml);
      }
      childOrder += 1;
    }
  }

  // 4. Compile blocks into IR blocks
  const irBlocks: DocxFidelityBlock[] = [];

  for (const block of ledger.blocks) {
    if (block.kind === 'paragraph') {
      // Paragraph preparation
      const unsupportedConstructs = [...block.unsupportedConstructs];
      let classification = block.classification;

      // The PR #40 placement contract carries bold/italic/underline only. Keep
      // character styles in the fidelity IR, but require review before placing
      // them so style names are never silently dropped.
      const unrepresentedCharacterStyles = new Set(
        block.runs
          .map((run) => run.formatting.characterStyle)
          .filter((style): style is string => style !== null),
      );
      if (unrepresentedCharacterStyles.size > 0) {
        if (classification === 'supported-text') classification = 'review-required';
        unsupportedConstructs.push(
          ...[...unrepresentedCharacterStyles].map(
            (style) => `character-style-not-representable-in-native-placement:${style}`,
          ),
        );
      }

      // Hyperlink targets and ranges are represented in the IR, but not in the
      // PR #40 placement block. Require review for every such paragraph.
      if (block.hyperlinks.length > 0) {
        if (classification === 'supported-text') classification = 'review-required';
        unsupportedConstructs.push('hyperlink-not-representable-in-native-placement');
      }

      let runs: DocxFidelityRun[] = [];
      if (block.runs.length > 0 || block.text.length === 0) {
        try {
          const mapping = prepareCharacterRunMapping(block);
          runs = mapping.runs.map((r) => ({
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
            revision: r.revision ?? null,
          }));
        } catch (err: unknown) {
          classification = 'unsupported';
          unsupportedConstructs.push(
            `character-run-mapping-failure:${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else if (block.text.length > 0) {
        // Runs do not exist for unmodeled parts
        classification = 'unsupported';
      }

      // Inline field references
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

      // Note references
      const noteReferences: DocxFidelityNoteReferenceRef[] = block.noteReferences.map((ref) => ({
        kind: ref.kind,
        noteId: ref.noteId,
        anchorUtf16: ref.startUtf16,
        anchorCodePoint: Array.from(block.text.slice(0, ref.startUtf16)).length,
        sourcePath: ref.sourcePath,
      }));

      // Hyperlinks
      const hyperlinks: DocxFidelityHyperlink[] = block.hyperlinks.map((h) => ({
        relationshipId: h.relationshipId,
        target: h.target,
        displayText: h.displayText,
        startUtf16: h.startUtf16,
        endUtf16: h.endUtf16,
        sourcePath: h.sourcePath,
      }));

      // Media occurrences
      const media: DocxFidelityMediaOccurrence[] = block.media.map((m) => ({
        sourceBlockId: block.id,
        sourceOrder: block.sourceOrder,
        sourcePath: block.sourcePath,
        relationshipId: m.relationshipId,
      }));

      // Tracked revisions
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

      const codePointCount = Array.from(block.text).length;

      const paragraphBlock: DocxFidelityParagraphBlock = {
        kind: 'paragraph',
        id: block.id,
        sourceOrder: block.sourceOrder,
        sourcePart: block.sourcePart,
        sourcePath: block.sourcePath,
        styleName: block.styleName,
        text: block.text,
        codePointCount,
        runs,
        hyperlinks,
        fieldReferences,
        noteReferences,
        media,
        revisions,
        classification,
        unsupportedConstructs: [...new Set(unsupportedConstructs)],
      };

      irBlocks.push(paragraphBlock);
    } else if (block.kind === 'table') {
      // Table preparation
      const tableXml = tableXmlByOrder.get(block.sourceOrder) ?? '<w:tbl></w:tbl>';
      const preparedTable = block.table
        ? prepareDocxTablePlacement(tableXml, block.table)
        : {
            classification: 'unsupported' as const,
            nativePlacement: 'blocked-goal-a' as const,
            rows: [],
            unsupportedConstructs: ['table-ledger-missing'],
          };

      const tableBlock: DocxFidelityTableBlock = {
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

      irBlocks.push(tableBlock);
    } else {
      // Fallback for any other block kind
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

      irBlocks.push(unsupportedBlock);
    }
  }

  // 5. Notes Preparation (PR #39 note-preparation)
  const notePrep = prepareDocxNotePlacement(ledger);

  // 6. Media Library Preparation (PR #39 media-preparation)
  const mediaLibrary = buildDocxMediaLibrary(ledger, {
    rightsBySha256: options.rightsBySha256,
  });

  // 7. Assemble DocxFidelityIR
  const totalCharacters = irBlocks.reduce((sum, b) => sum + b.text.length, 0);
  const totalCodePoints = irBlocks.reduce((sum, b) => sum + Array.from(b.text).length, 0);
  const totalRuns = irBlocks.reduce((sum, b) => (b.kind === 'paragraph' ? sum + b.runs.length : sum), 0);
  const fieldReferenceCount = irBlocks.reduce(
    (sum, b) => (b.kind === 'paragraph' ? sum + b.fieldReferences.length : sum),
    0,
  );

  const ir: DocxFidelityIR = {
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

  // 8. Generate Loss Report
  const lossReport = generateDocxLossReport({
    ledger,
    blocks: irBlocks,
    notes: notePrep,
    mediaLibrary,
  });

  // 9. Generate Native Placement Plan
  const placementPlan = generateDocxNativePlacementPlan(ir, lossReport);

  // 10. Verify source immutability invariant
  const finalHash = digest(docxBuffer);
  if (finalHash !== initialHash) {
    throw new Error('IMMUTABILITY_VIOLATION: Kaynak DOCX baytları derleme sırasında değiştirildi.');
  }

  // 11. Validate all schemas and return result
  const result: DocxFidelityCompilationResult = {
    ir,
    lossReport,
    placementPlan,
    compilationTimestamp: new Date().toISOString(),
  };

  return DocxFidelityCompilationResultSchema.parse(result);
}
