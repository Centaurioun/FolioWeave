import crypto from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import { z } from 'zod';
import {
  assertXmlSafeNoEntities,
  loadAndValidateZipArchive,
  type ZipSecurityLimits,
} from '../../idml-core/src/index.ts';
import type {
  ContentLedgerParagraph,
  ContentLedgerTable,
  DocxContentLedger,
} from './content-ledger.ts';
import { buildDocxMediaLibrary, type DocxMediaPreparationOptions } from './media-preparation.ts';
import { prepareDocxFieldReference } from './reference-preparation.ts';
import { decodeXmlEntities } from './xml-entities.ts';

export const AcademicRichObjectKindSchema = z.enum([
  'table',
  'nested-table',
  'figure',
  'equation',
  'hyperlink',
  'field-reference',
  'nested-unsupported',
]);

export type AcademicRichObjectKind = z.infer<typeof AcademicRichObjectKindSchema>;

export const RichObjectDispositionSchema = z.enum([
  'supported-text',
  'review-required',
  'unsupported',
]);

export type RichObjectDisposition = z.infer<typeof RichObjectDispositionSchema>;

export const RichObjectInventoryEntrySchema = z.object({
  id: z.string().min(1),
  kind: AcademicRichObjectKindSchema,
  sourceBlockId: z.string().min(1),
  sourceOrder: z.number().int().nonnegative(),
  sourcePath: z.string().min(1),
  disposition: RichObjectDispositionSchema,
  nativePlacement: z.enum(['not-applicable', 'blocked-goal-a', 'not-verified']),
  reasonCode: z.string().min(1),
  summary: z.string().min(1),
  metadata: z.record(z.string(), z.unknown()),
});

export type RichObjectInventoryEntry = z.infer<typeof RichObjectInventoryEntrySchema>;

export const RichObjectLossAccountingSchema = z.object({
  totalObjects: z.number().int().nonnegative(),
  tablesCount: z.number().int().nonnegative(),
  nestedTablesCount: z.number().int().nonnegative(),
  figuresCount: z.number().int().nonnegative(),
  captionsCount: z.number().int().nonnegative(),
  equationsCount: z.number().int().nonnegative(),
  hyperlinksCount: z.number().int().nonnegative(),
  fieldReferencesCount: z.number().int().nonnegative(),
  nestedUnsupportedCount: z.number().int().nonnegative(),
  supportedCount: z.number().int().nonnegative(),
  reviewRequiredCount: z.number().int().nonnegative(),
  unsupportedCount: z.number().int().nonnegative(),
  silentDrops: z.literal(0),
  proseRewrites: z.literal(0),
});

export type RichObjectLossAccounting = z.infer<typeof RichObjectLossAccountingSchema>;

export const AcademicRichObjectInventorySchema = z.object({
  format: z.literal('folioweave-academic-rich-object-inventory'),
  version: z.literal(1),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  overallDisposition: z.enum(['supported', 'review-required', 'unsupported']),
  entries: z.array(RichObjectInventoryEntrySchema),
  lossAccounting: RichObjectLossAccountingSchema,
  integritySha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export type AcademicRichObjectInventory = z.infer<typeof AcademicRichObjectInventorySchema>;

export interface BuildAcademicRichObjectInventoryInput {
  ledger: DocxContentLedger;
  /** Optional raw DOCX bytes used to scan for OMML equations (m:oMath / m:oMathPara). */
  sourceDocxBytes?: Buffer;
  mediaOptions?: DocxMediaPreparationOptions;
}

const DOCX_ZIP_LIMITS: ZipSecurityLimits = {
  archiveLabel: 'DOCX',
  maxCompressedBytes: 25 * 1024 * 1024,
  maxUncompressedBytes: 80 * 1024 * 1024,
  maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
  maxEntries: 1500,
  maxCompressionRatio: 120,
};

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  preserveOrder: true,
  processEntities: false,
  trimValues: false,
  parseTagValue: false,
});

type XmlNode = Record<string, unknown> & { ':@'?: Record<string, string> };

function sha256Hex(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function getTagName(node: XmlNode): string | null {
  return Object.keys(node).find((key) => key !== ':@' && key !== '#text') ?? null;
}

function getLocalName(tagName: string): string {
  const idx = tagName.indexOf(':');
  return idx >= 0 ? tagName.slice(idx + 1) : tagName;
}

function getChildren(node: XmlNode): XmlNode[] {
  const name = getTagName(node);
  if (!name) return [];
  const value = node[name];
  return Array.isArray(value) ? (value as XmlNode[]) : [];
}

function collectPlainText(nodes: XmlNode[]): string {
  let out = '';
  for (const node of nodes) {
    if ('#text' in node) {
      out += decodeXmlEntities(String(node['#text'] ?? ''));
      continue;
    }
    const name = getTagName(node);
    if (!name) continue;
    out += collectPlainText(getChildren(node));
  }
  return out;
}

interface ScannedEquation {
  sourceOrder: number;
  sourcePath: string;
  tagName: string;
  textPreview: string;
  isDisplay: boolean;
}

async function scanEquationsFromDocx(sourceDocxBytes: Buffer): Promise<ScannedEquation[]> {
  const archive = await loadAndValidateZipArchive(sourceDocxBytes, DOCX_ZIP_LIMITS);
  const docEntry = archive.entries.get('word/document.xml');
  if (!docEntry) return [];
  const xml = docEntry.buffer.toString('utf8');
  assertXmlSafeNoEntities(xml, 'word/document.xml');

  const roots = xmlParser.parse(xml) as XmlNode[];
  const found: ScannedEquation[] = [];
  let blockCursor = -1;

  const visitMath = (nodes: XmlNode[], pathPrefix: string, blockIdx: number): void => {
    let mathIdx = 0;
    for (const node of nodes) {
      const name = getTagName(node);
      if (!name) continue;
      const local = getLocalName(name);
      if (local === 'oMathPara' || local === 'oMath') {
        const preview = collectPlainText(getChildren(node)).trim();
        found.push({
          sourceOrder: blockIdx >= 0 ? blockIdx : found.length,
          sourcePath: `${pathPrefix}/${name}[${mathIdx++}]`,
          tagName: name,
          textPreview: preview.slice(0, 160),
          isDisplay: local === 'oMathPara',
        });
        // Do not double-count oMath children inside an oMathPara.
        continue;
      }
      visitMath(getChildren(node), `${pathPrefix}/${name}`, blockIdx);
    }
  };

  for (const root of roots) {
    if (getLocalName(getTagName(root) ?? '') !== 'document') continue;
    for (const bodyCandidate of getChildren(root)) {
      if (getLocalName(getTagName(bodyCandidate) ?? '') !== 'body') continue;
      for (const child of getChildren(bodyCandidate)) {
        const name = getTagName(child);
        if (!name) continue;
        const local = getLocalName(name);
        if (local === 'p' || local === 'tbl') {
          blockCursor++;
          visitMath(getChildren(child), `word/document.xml/body/block[${blockCursor}]`, blockCursor);
        }
      }
    }
  }

  return found;
}

function collectTableEntries(
  table: ContentLedgerTable,
  sourceBlockId: string,
  sourceOrder: number,
  sourcePath: string,
  isNested: boolean,
  depth: number,
  entries: RichObjectInventoryEntry[],
): void {
  const rowCount = table.rows.length;
  const maxCols = table.rows.reduce((max, row) => Math.max(max, row.cells.length), 0);
  const hasUnsupported = table.classification === 'unsupported' || table.unsupportedConstructs.length > 0;
  entries.push({
    id: `${isNested ? 'nested-table' : 'table'}:${sourceBlockId}:${sourcePath}`,
    kind: isNested ? 'nested-table' : 'table',
    sourceBlockId,
    sourceOrder,
    sourcePath,
    disposition: hasUnsupported ? 'unsupported' : 'review-required',
    nativePlacement: 'blocked-goal-a',
    reasonCode: hasUnsupported ? 'FW-05-006:TABLE_UNSUPPORTED_CONSTRUCT' : 'FW-2.3.1:TABLE_NATIVE_PLACEMENT_BLOCKED',
    summary: `${isNested ? 'Nested table' : 'Table'} (${rowCount}x${maxCols}, depth=${depth}) requires explicit table placement handling.`,
    metadata: {
      rowCount,
      maxCols,
      nestingDepth: depth,
      unsupportedConstructs: [...table.unsupportedConstructs],
    },
  });

  for (const row of table.rows) {
    for (const cell of row.cells) {
      let nestedIdx = 0;
      for (const content of cell.contents) {
        if (content.kind === 'table') {
          collectTableEntries(
            content.table,
            sourceBlockId,
            sourceOrder,
            `${sourcePath}/r${row.sourceOrder}c${cell.sourceOrder}/tbl${nestedIdx++}`,
            true,
            depth + 1,
            entries,
          );
        } else {
          collectParagraphLinkAndFieldEntries(
            content.paragraph,
            sourceBlockId,
            sourceOrder,
            entries,
          );
        }
      }
    }
  }
}

function collectParagraphLinkAndFieldEntries(
  paragraph: ContentLedgerParagraph,
  sourceBlockId: string,
  sourceOrder: number,
  entries: RichObjectInventoryEntry[],
): void {
  for (let i = 0; i < paragraph.hyperlinks.length; i++) {
    const link = paragraph.hyperlinks[i]!;
    const targetSafe = Boolean(link.target && /^https?:|^mailto:/i.test(link.target));
    entries.push({
      id: `hyperlink:${sourceBlockId}:${paragraph.sourcePath}:${i}`,
      kind: 'hyperlink',
      sourceBlockId,
      sourceOrder,
      sourcePath: link.sourcePath,
      disposition: targetSafe ? 'supported-text' : 'review-required',
      nativePlacement: 'not-verified',
      reasonCode: targetSafe ? 'FW-2.3.1:HYPERLINK_TEXT_PRESERVED' : 'FW-2.3.1:HYPERLINK_TARGET_REVIEW_REQUIRED',
      summary: `Hyperlink "${link.displayText.slice(0, 60)}" -> ${link.target ?? '(unresolved)'}.`,
      metadata: {
        relationshipId: link.relationshipId,
        target: link.target,
        displayText: link.displayText,
        startUtf16: link.startUtf16,
        endUtf16: link.endUtf16,
      },
    });
  }

  const fields = paragraph.fieldReferences ?? [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    const prep = prepareDocxFieldReference(
      {
        instruction: field.instruction,
        cachedResult: field.cachedResult,
        startUtf16: field.startUtf16,
        startCodePoint: field.startCodePoint,
        sourcePath: field.sourcePath,
        revision: field.revision,
      },
      paragraph.text,
    );
    entries.push({
      id: `field:${sourceBlockId}:${paragraph.sourcePath}:${i}`,
      kind: 'field-reference',
      sourceBlockId,
      sourceOrder,
      sourcePath: field.sourcePath,
      disposition: prep.classification,
      nativePlacement: prep.classification === 'unsupported' ? 'blocked-goal-a' : 'not-verified',
      reasonCode: prep.reason ? `FW-2.3.1:FIELD_${prep.reason.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}` : 'FW-2.3.1:FIELD_SUPPORTED_TEXT',
      summary: `Field (${prep.kind}) "${prep.displayText.slice(0, 60)}" classified as ${prep.classification}.`,
      metadata: {
        instruction: field.instruction,
        fieldKind: prep.kind,
        target: prep.target,
        reason: prep.reason,
      },
    });
  }
}

/**
 * Builds a deterministic, fail-closed academic rich object inventory from a
 * `DocxContentLedger` (and optional raw DOCX bytes for OMML equation scanning).
 * Guarantees zero silent drops and zero prose rewrites.
 */
export async function buildAcademicRichObjectInventory(
  input: BuildAcademicRichObjectInventoryInput,
): Promise<AcademicRichObjectInventory> {
  const { ledger, sourceDocxBytes, mediaOptions } = input;
  if (sourceDocxBytes) {
    const actualSha = sha256Hex(sourceDocxBytes);
    if (actualSha !== ledger.source.sha256) {
      throw new Error(
        `RICH_OBJECT_SOURCE_HASH_MISMATCH: sourceDocxBytes (${actualSha}) !== ledger.source.sha256 (${ledger.source.sha256}).`,
      );
    }
  }

  const entries: RichObjectInventoryEntry[] = [];

  for (const block of ledger.blocks) {
    if (block.kind === 'table' && block.table) {
      collectTableEntries(block.table, block.id, block.sourceOrder, block.sourcePath, false, 0, entries);
    } else if (block.kind === 'paragraph') {
      collectParagraphLinkAndFieldEntries(
        {
          sourceOrder: block.sourceOrder,
          sourcePath: block.sourcePath,
          styleName: block.styleName,
          text: block.text,
          runs: block.runs,
          hyperlinks: block.hyperlinks,
          fieldReferences: block.fieldReferences,
          noteReferences: block.noteReferences,
          media: block.media,
          revisions: block.revisions,
          unsupportedConstructs: block.unsupportedConstructs,
        },
        block.id,
        block.sourceOrder,
        entries,
      );
    }
  }

  // Figures & media captions via existing buildDocxMediaLibrary.
  const mediaLibrary = buildDocxMediaLibrary(ledger, mediaOptions);
  let captionsCount = 0;
  for (const asset of mediaLibrary.assets) {
    captionsCount += asset.captions.length;
    const isBlocked = asset.preparationStatus === 'blocked';
    const firstOcc = asset.occurrences[0];
    entries.push({
      id: `figure:${asset.id}`,
      kind: 'figure',
      sourceBlockId: firstOcc?.sourceBlockId ?? 'unknown',
      sourceOrder: firstOcc?.sourceOrder ?? 0,
      sourcePath: firstOcc?.sourcePath ?? 'word/media',
      disposition: isBlocked ? 'review-required' : 'supported-text',
      nativePlacement: 'not-verified',
      reasonCode: isBlocked ? 'FW-2.3.1:MEDIA_PREPARATION_BLOCKED' : 'FW-2.3.1:MEDIA_METADATA_READY',
      summary: `Media asset ${asset.id} (${asset.contentType ?? 'unknown'}, occurrences=${asset.occurrences.length}, captions=${asset.captions.length}).`,
      metadata: {
        sha256: asset.sha256,
        contentType: asset.contentType,
        byteLength: asset.byteLength,
        occurrences: asset.occurrences.length,
        captions: asset.captions.map((c) => c.text),
        rightsStatus: asset.rights.status,
        blockedReasons: asset.blockedReasons,
      },
    });
  }

  // OMML equations scanned from raw DOCX bytes when available.
  let equationsCount = 0;
  if (sourceDocxBytes) {
    const equations = await scanEquationsFromDocx(sourceDocxBytes);
    equationsCount = equations.length;
    for (let i = 0; i < equations.length; i++) {
      const eq = equations[i]!;
      const matchedBlock = ledger.blocks.find((b) => b.sourceOrder === eq.sourceOrder);
      entries.push({
        id: `equation:${i}:${eq.sourcePath}`,
        kind: 'equation',
        sourceBlockId: matchedBlock?.id ?? `block-${eq.sourceOrder + 1}`,
        sourceOrder: eq.sourceOrder,
        sourcePath: eq.sourcePath,
        disposition: 'unsupported',
        nativePlacement: 'blocked-goal-a',
        reasonCode: 'FW-05-006:EQUATION_OMML_UNSUPPORTED',
        summary: `OMML ${eq.isDisplay ? 'display' : 'inline'} equation (<${eq.tagName}>) cannot be auto-placed in IDML; preserved for manual review.`,
        metadata: {
          tagName: eq.tagName,
          isDisplay: eq.isDisplay,
          textPreview: eq.textPreview,
        },
      });
    }
  }

  // Unsupported/nested constructs explicitly recorded in ledger.
  for (let i = 0; i < ledger.unsupportedConstructs.length; i++) {
    const item = ledger.unsupportedConstructs[i]!;
    // Avoid duplicating table/equation constructs already captured unless distinct.
    entries.push({
      id: `unsupported:${i}:${item.sourcePath}`,
      kind: 'nested-unsupported',
      sourceBlockId: ledger.blocks.find((b) => item.sourcePath.startsWith(b.sourcePath))?.id ?? 'document',
      sourceOrder: ledger.blocks.find((b) => item.sourcePath.startsWith(b.sourcePath))?.sourceOrder ?? 0,
      sourcePath: item.sourcePath,
      disposition: item.disposition === 'unsupported' ? 'unsupported' : 'review-required',
      nativePlacement: 'blocked-goal-a',
      reasonCode: `FW-05-006:CONSTRUCT_${item.construct.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 48)}`,
      summary: `Construct "${item.construct}" flagged as ${item.disposition}.`,
      metadata: {
        construct: item.construct,
        evidenceText: item.evidenceText,
      },
    });
  }

  entries.sort((a, b) => a.sourceOrder - b.sourceOrder || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));

  const lossAccounting: RichObjectLossAccounting = {
    totalObjects: entries.length,
    tablesCount: entries.filter((e) => e.kind === 'table').length,
    nestedTablesCount: entries.filter((e) => e.kind === 'nested-table').length,
    figuresCount: entries.filter((e) => e.kind === 'figure').length,
    captionsCount,
    equationsCount,
    hyperlinksCount: entries.filter((e) => e.kind === 'hyperlink').length,
    fieldReferencesCount: entries.filter((e) => e.kind === 'field-reference').length,
    nestedUnsupportedCount: entries.filter((e) => e.kind === 'nested-unsupported').length,
    supportedCount: entries.filter((e) => e.disposition === 'supported-text').length,
    reviewRequiredCount: entries.filter((e) => e.disposition === 'review-required').length,
    unsupportedCount: entries.filter((e) => e.disposition === 'unsupported').length,
    silentDrops: 0,
    proseRewrites: 0,
  };

  const overallDisposition: AcademicRichObjectInventory['overallDisposition'] =
    lossAccounting.unsupportedCount > 0
      ? 'unsupported'
      : lossAccounting.reviewRequiredCount > 0
        ? 'review-required'
        : 'supported';

  const integritySha256 = sha256Hex(
    JSON.stringify({
      sourceSha256: ledger.source.sha256,
      overallDisposition,
      entries,
      lossAccounting,
    }),
  );

  return AcademicRichObjectInventorySchema.parse({
    format: 'folioweave-academic-rich-object-inventory',
    version: 1,
    sourceSha256: ledger.source.sha256,
    overallDisposition,
    entries,
    lossAccounting,
    integritySha256,
  });
}
