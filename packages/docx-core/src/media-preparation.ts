import type { DocxContentLedger, ContentLedgerMedia, ContentLedgerParagraph, ContentLedgerTable } from './content-ledger.ts';

export interface DocxMediaRightsDeclaration {
  status: 'cleared' | 'restricted';
  rightsHolder: string;
  evidence: string;
}

export interface DocxMediaPreparationOptions {
  /** Explicit rights declarations keyed by the SHA-256 of the exact embedded bytes. */
  rightsBySha256?: Readonly<Record<string, DocxMediaRightsDeclaration>>;
}

export interface DocxMediaOccurrence {
  sourceBlockId: string;
  sourceOrder: number;
  sourcePath: string;
  relationshipId: string;
}

export interface DocxMediaCaptionCandidate {
  text: string;
  evidencePath: string;
  method: 'content-ledger-caption-heuristic';
  status: 'candidate';
}

export interface DocxMediaAsset {
  id: string;
  sha256: string | null;
  byteLength: number | null;
  contentType: string | null;
  sourceTargets: string[];
  occurrences: DocxMediaOccurrence[];
  captions: DocxMediaCaptionCandidate[];
  altText?: string | null;
  objectTitle?: string | null;
  objectName?: string | null;
  rights: {
    status: 'unknown' | 'cleared' | 'restricted';
    rightsHolder: string | null;
    evidence: string | null;
    provenance: 'not-present-in-source-ledger' | 'explicit-preparation-input';
  };
  preparationStatus: 'ready' | 'blocked';
  blockedReasons: string[];
}

export interface DocxMediaLibrary {
  format: 'folioweave-docx-media-library';
  version: 1;
  sourceSha256: string;
  assets: DocxMediaAsset[];
  accounting: {
    uniqueAssets: number;
    occurrences: number;
    captionCandidates: number;
    blockedAssets: number;
  };
}

interface MediaOccurrenceInput {
  sourceBlockId: string;
  sourceOrder: number;
  relationshipScope: string;
  sourcePath: string;
  media: ContentLedgerMedia;
}

const SHA256 = /^[a-f0-9]{64}$/;
const SUPPORTED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/tiff']);

function paragraphsInTable(table: ContentLedgerTable): ContentLedgerParagraph[] {
  return table.rows.flatMap((row) =>
    row.cells.flatMap((cell) =>
      cell.contents.flatMap((content) =>
        content.kind === 'paragraph' ? [content.paragraph] : paragraphsInTable(content.table),
      ),
    ),
  );
}

function collectNoteOccurrences(ledger: DocxContentLedger): MediaOccurrenceInput[] {
  const output: MediaOccurrenceInput[] = [];
  for (const note of ledger.notes) {
    for (const media of note.media) {
      output.push({
        sourceBlockId: `note:${note.kind}:${note.id}`,
        sourceOrder: Number.MAX_SAFE_INTEGER,
        relationshipScope: `word/${note.kind}s.xml`,
        sourcePath: `word/${note.kind}s.xml/${note.kind}[${note.id}]`,
        media,
      });
    }
  }
  return output;
}

function collectTableBlockOccurrences(block: DocxContentLedger['blocks'][number], output: MediaOccurrenceInput[]): void {
  if (!block.table) return;
  for (const paragraph of paragraphsInTable(block.table)) {
    appendParagraphMedia(block, paragraph, output);
  }
}

function appendParagraphMedia(
  block: DocxContentLedger['blocks'][number],
  paragraph: ContentLedgerParagraph,
  output: MediaOccurrenceInput[],
): void {
  for (const media of paragraph.media) {
    output.push({ sourceBlockId: block.id, sourceOrder: block.sourceOrder, relationshipScope: block.sourcePart, sourcePath: paragraph.sourcePath, media });
  }
}

function collectOccurrences(ledger: DocxContentLedger): MediaOccurrenceInput[] {
  const output: MediaOccurrenceInput[] = [];
  for (const block of ledger.blocks) {
    if (block.kind === 'paragraph') {
      for (const media of block.media) {
        output.push({ sourceBlockId: block.id, sourceOrder: block.sourceOrder, relationshipScope: block.sourcePart, sourcePath: block.sourcePath, media });
      }
      continue;
    }
    collectTableBlockOccurrences(block, output);
  }
  output.push(...collectNoteOccurrences(ledger));
  return output;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidRightsDeclaration(declaration: DocxMediaRightsDeclaration | undefined): declaration is DocxMediaRightsDeclaration {
  if (!declaration) return false;
  if (declaration.status !== 'cleared' && declaration.status !== 'restricted') return false;
  return isNonEmptyString(declaration.rightsHolder) && isNonEmptyString(declaration.evidence);
}

function validateRightsDeclarations(declarations: DocxMediaPreparationOptions['rightsBySha256']): Map<string, DocxMediaRightsDeclaration> {
  const normalized = new Map<string, DocxMediaRightsDeclaration>();
  for (const [rawHash, declaration] of Object.entries(declarations ?? {})) {
    const hash = rawHash.toLowerCase();
    if (!SHA256.test(hash)) throw new Error(`Invalid rights metadata key: expected a SHA-256 digest, got "${rawHash}"`);
    if (!isValidRightsDeclaration(declaration)) {
      throw new Error(`Invalid rights metadata for ${hash}: rights holder and evidence are required`);
    }
    normalized.set(hash, { status: declaration.status, rightsHolder: declaration.rightsHolder.trim(), evidence: declaration.evidence.trim() });
  }
  return normalized;
}

function safePackageTarget(target: string | null): boolean {
  if (!target || target.startsWith('/') || target.includes('\\') || /^[a-z][a-z0-9+.-]*:/i.test(target)) return false;
  const parts = target.split('/');
  return parts.every((part) => part.length > 0 && part !== '.' && part !== '..');
}

function firstNonEmptyMeta(
  occurrences: readonly MediaOccurrenceInput[],
  pick: (media: ContentLedgerMedia) => string | null | undefined,
): string | null {
  for (const item of occurrences) {
    const val = pick(item.media);
    if (val) return val;
  }
  return null;
}

function buildOccurrenceKey(occurrence: MediaOccurrenceInput): string {
  const sha = occurrence.media.sha256;
  return sha && SHA256.test(sha)
    ? `sha256:${sha}`
    : `unresolved:${occurrence.relationshipScope}:${occurrence.media.relationshipId}`;
}

function buildRightsRecord(declaration: DocxMediaRightsDeclaration | undefined): DocxMediaAsset['rights'] {
  if (!declaration) {
    return { status: 'unknown', rightsHolder: null, evidence: null, provenance: 'not-present-in-source-ledger' };
  }
  return {
    status: declaration.status,
    rightsHolder: declaration.rightsHolder,
    evidence: declaration.evidence,
    provenance: 'explicit-preparation-input',
  };
}

function buildMediaCaptions(occurrences: readonly MediaOccurrenceInput[]): DocxMediaCaptionCandidate[] {
  return occurrences.flatMap(({ media, sourcePath }) =>
    media.captionText === null
      ? []
      : [{ text: media.captionText, evidencePath: sourcePath, method: 'content-ledger-caption-heuristic' as const, status: 'candidate' as const }],
  );
}

function buildSortedOccurrences(occurrences: readonly MediaOccurrenceInput[]): DocxMediaOccurrence[] {
  return occurrences
    .map(({ sourceBlockId, sourceOrder, sourcePath, media }) => ({
      sourceBlockId, sourceOrder, sourcePath, relationshipId: media.relationshipId,
    }))
    .sort((a, b) => a.sourceOrder - b.sourceOrder || a.sourcePath.localeCompare(b.sourcePath) || a.relationshipId.localeCompare(b.relationshipId));
}

function buildMediaAssetEntry(
  key: string,
  group: { first: ContentLedgerMedia; occurrences: MediaOccurrenceInput[] },
  rightsDeclarations: ReadonlyMap<string, DocxMediaRightsDeclaration>,
): DocxMediaAsset {
  const rawSha = group.first.sha256;
  const sha256 = rawSha && SHA256.test(rawSha) ? rawSha : null;
  const declaration = sha256 ? rightsDeclarations.get(sha256) : undefined;
  const blockedReasons = collectAssetBlockedReasons(group, sha256, declaration);
  const targets = [...new Set(group.occurrences.map(({ media }) => media.target).filter((t): t is string => Boolean(t)))].sort();
  const altText = firstNonEmptyMeta(group.occurrences, (m) => m.altText);
  const objectTitle = firstNonEmptyMeta(group.occurrences, (m) => m.objectTitle);
  const objectName = firstNonEmptyMeta(group.occurrences, (m) => m.objectName);

  return {
    id: key, sha256, byteLength: group.first.byteLength, contentType: group.first.contentType,
    sourceTargets: targets,
    occurrences: buildSortedOccurrences(group.occurrences),
    captions: buildMediaCaptions(group.occurrences),
    ...(altText ? { altText } : {}),
    ...(objectTitle ? { objectTitle } : {}),
    ...(objectName ? { objectName } : {}),
    rights: buildRightsRecord(declaration),
    preparationStatus: blockedReasons.size === 0 ? 'ready' : 'blocked',
    blockedReasons: [...blockedReasons].sort(),
  };
}

function hasMetadataConflict(
  group: { first: ContentLedgerMedia; occurrences: MediaOccurrenceInput[] },
): boolean {
  return group.occurrences.some(
    ({ media }) =>
      media.sha256 !== group.first.sha256 ||
      media.byteLength !== group.first.byteLength ||
      media.contentType !== group.first.contentType,
  );
}

function collectAssetBlockedReasons(
  group: { first: ContentLedgerMedia; occurrences: MediaOccurrenceInput[] },
  sha256: string | null,
  declaration: DocxMediaRightsDeclaration | undefined,
): Set<string> {
  const blockedReasons = new Set<string>();
  if (group.occurrences.some(({ media }) => !safePackageTarget(media.target))) blockedReasons.add('relationship-unresolved');
  if (hasMetadataConflict(group)) blockedReasons.add('asset-metadata-conflict');
  if (!sha256) blockedReasons.add('content-hash-unavailable');
  const validByteLen = Number.isSafeInteger(group.first.byteLength) && (group.first.byteLength ?? 0) > 0;
  if (!validByteLen) blockedReasons.add('asset-byte-length-invalid');
  if (!group.first.contentType || !SUPPORTED_IMAGE_TYPES.has(group.first.contentType)) {
    blockedReasons.add('image-content-type-unsupported');
  }
  if (!declaration) blockedReasons.add('rights-unverified');
  if (declaration?.status === 'restricted') blockedReasons.add('rights-restricted');
  return blockedReasons;
}

/**
 * Builds a deterministic, source-linked media inventory from the existing content ledger.
 * It does not place media or infer copyright permission; absent rights stay explicitly unknown.
 */
export function buildDocxMediaLibrary(ledger: DocxContentLedger, options: DocxMediaPreparationOptions = {}): DocxMediaLibrary {
  if (!SHA256.test(ledger.source.sha256)) throw new Error('Invalid DOCX source SHA-256 in content ledger');
  const rightsDeclarations = validateRightsDeclarations(options.rightsBySha256);
  const grouped = new Map<string, { first: ContentLedgerMedia; occurrences: MediaOccurrenceInput[] }>();
  for (const occurrence of collectOccurrences(ledger)) {
    const key = buildOccurrenceKey(occurrence);
    const group = grouped.get(key) ?? { first: occurrence.media, occurrences: [] };
    group.occurrences.push(occurrence);
    grouped.set(key, group);
  }

  const assets = [...grouped.entries()]
    .map(([key, group]) => buildMediaAssetEntry(key, group, rightsDeclarations))
    .sort((a, b) => a.id.localeCompare(b.id));

  return {
    format: 'folioweave-docx-media-library',
    version: 1,
    sourceSha256: ledger.source.sha256,
    assets,
    accounting: {
      uniqueAssets: assets.length,
      occurrences: assets.reduce((sum, asset) => sum + asset.occurrences.length, 0),
      captionCandidates: assets.reduce((sum, asset) => sum + asset.captions.length, 0),
      blockedAssets: assets.filter((asset) => asset.preparationStatus === 'blocked').length,
    },
  };
}

/** Check metadata readiness only; this does not authorize or attest native media placement. */
export function assertDocxMediaPreparationReady(library: DocxMediaLibrary): void {
  const blocked = library.assets.filter((asset) => asset.preparationStatus !== 'ready');
  if (blocked.length > 0) {
    const reasons = [...new Set(blocked.flatMap((asset) => asset.blockedReasons))].sort();
    throw new Error(`DOCX media preparation is blocked: ${reasons.join(', ')}`);
  }
}
