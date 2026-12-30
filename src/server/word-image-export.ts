import { XMLValidator } from 'fast-xml-parser';
import { parseSafeDocxXml } from '../../packages/docx-core/src/safe-xml-parser.ts';
import { getChildren, getTagName, type OrderedXmlNode } from '../../packages/docx-core/src/ooxml-traversal.ts';
import { rtfHeader, rtfText } from './production/editable-word.ts';
import JSZip from 'jszip';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { ProposalHash, ProposalId } from '../../packages/contracts/src/agent-proposals.ts';
import { loadAndValidateZipArchive } from '../../packages/idml-core/src/index.ts';
import type { DocxFidelityBlock, DocxFidelityIR } from '../../packages/docx-core/src/compiler/ir-types.ts';
import { wordReviewMaterial } from './word-review-material.ts';
import type { ProjectRepository } from './repository.ts';

export const WordImageSelection = z.object({
  projectId: ProposalId,
  fileId: ProposalId,
  sourceSha256: ProposalHash,
  approved: z.array(ProposalHash).min(1).max(100),
  localUseConfirmed: z.literal(true),
}).strict();

const IMAGE_RELATIONSHIP_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image';
const SHA256_RE = /^[a-f0-9]{64}$/;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MAX_RELS_BYTES = 2 * 1024 * 1024;
const MAX_RELS_ENTRIES = 5000;
const MAX_EXPORT_IMAGE_BYTES = 60 * 1024 * 1024;
const MAX_TOTAL_ASSETS = 1000;
const MAX_TOTAL_OCCURRENCES = 2000;
const MAX_CANDIDATES_PER_OCCURRENCE = 10;
const ALLOWED_REVIEW_BLOCKED_REASONS = new Set(['rights-unverified']);

const CAPTION_STYLE_RE = /(?:^|[\s_-])(?:caption|altyaz[ıi]|resim\s*yaz[ıi]s[ıi]|g[öo]rsel\s*yaz[ıi]s[ıi]|[şs]ekil\s*yaz[ıi]s[ıi]|figure\s*caption)(?:$|[\s_-])/iu;
const CREDIT_STYLE_RE = /(?:^|[\s_-])(?:credit|photo\s*credit|image\s*credit|k[üu]nye|kaynak|attribution)(?:$|[\s_-])/iu;
const CAPTION_PREFIX_RE = /^(?:şekil|görsel|resim|fotoğraf|figure|fig\.|image|img\.|plate)\s+(?:\d+[a-z]?|[ivxlcdm]+)(?:\s*[:.\-–—]|$)/iu;
const CREDIT_PREFIX_RE = /^(?:fotoğraf|foto|görsel(?:\s+kaynağı)?|kaynak|künye|arşiv|illüstrasyon|çizim|photo(?:\s+credit)?|photograph(?:y|ed)?\s+by|image(?:\s+credit)?|credit|source|courtesy(?:\s+of)?|archive|illustration(?:\s+by)?|copyright)\s*[:.\-–—]/iu;
const CREDIT_BYLINE_RE = /^(?:photograph(?:y|ed)?\s+by|illustration\s+by|courtesy\s+of|©)\s+\S/iu;
const INLINE_CREDIT_RE = /(?:^|[.;(\[\s])(?:fotoğraf|foto|görsel(?:\s+kaynağı)?|kaynak|künye|photo(?:\s+credit)?|image(?:\s+credit)?|credit|source|courtesy\s+of)\s*:\s*\S|©\s*\S/iu;

export interface ParsedImageRelationship {
  id: string;
  type: string;
  rawTarget: string;
  resolvedTarget: string | null;
  external: boolean;
  ambiguous: boolean;
}

export interface AssociatedTextCandidate {
  text: string;
  evidencePath: string;
  sourceBlockId: string;
  sourceOrder: number;
  relation: 'same-block' | 'following-block' | 'preceding-block' | 'after-caption-block';
  status: 'candidate';
}

export interface AssociatedMediaOccurrence {
  occurrenceIndex: number;
  sourceBlockId: string;
  sourceOrder: number;
  sourcePosition: number | null;
  scope: 'paragraph' | 'table' | 'note';
  sourcePath: string;
  sourcePart: string;
  relationshipId: string;
  captions: AssociatedTextCandidate[];
  credits: AssociatedTextCandidate[];
}

export interface AssociatedMediaAssetPlan {
  sha256: string;
  byteLength: number;
  contentType: 'image/png' | 'image/jpeg';
  sourceTargets: string[];
  repeatedAsset: boolean;
  occurrenceCount: number;
  firstSourceOrder: number;
  occurrences: AssociatedMediaOccurrence[];
  rights: {
    status: 'unknown' | 'cleared' | 'restricted';
    rightsHolder: string | null;
    evidence: string | null;
    provenance: 'not-present-in-source-ledger' | 'explicit-preparation-input';
  };
}

export interface AssociatedWordMediaPlan {
  sourceSha256: string;
  sourceAssets: number;
  excludedAssets: number;
  assets: AssociatedMediaAssetPlan[];
}

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export function isExternalTarget(target: string | null | undefined): boolean {
  if (!target) return false;
  const trimmed = target.trim();
  return URL_SCHEME_RE.test(trimmed) || trimmed.startsWith('//');
}

const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;

export function isSafeInternalMediaTarget(target: string | null | undefined): target is string {
  if (!target || typeof target !== 'string') return false;
  if (CONTROL_CHAR_RE.test(target) || ENCODED_TRAVERSAL_RE.test(target)) return false;
  if (isExternalTarget(target)) return false;
  if (target.startsWith('/') || target.includes('\\') || target.includes('?') || target.includes('#')) return false;
  const parts = target.split('/');
  if (parts.length < 3 || parts[0] !== 'word' || parts[1] !== 'media') return false;
  return parts.every((part) => part.length > 0 && part !== '.' && part !== '..');
}

function resolveInternalPackageTarget(sourcePart: string, rawTarget: string): string | null {
  if (!rawTarget || CONTROL_CHAR_RE.test(rawTarget) || ENCODED_TRAVERSAL_RE.test(rawTarget) || isExternalTarget(rawTarget)) return null;
  if (rawTarget.startsWith('/') || rawTarget.includes('\\') || rawTarget.includes('?') || rawTarget.includes('#')) return null;
  const rawParts = rawTarget.split('/');
  if (rawParts.some((part) => part.length === 0 || part === '.' || part === '..')) return null;
  const dirParts = sourcePart.split('/').slice(0, -1);
  const resolved = [...dirParts, ...rawParts].join('/');
  return isSafeInternalMediaTarget(resolved) ? resolved : null;
}

export function sourcePartFromPath(sourcePath: string): string | null {
  const match = /^(word\/[^/]+\.xml)(?:\/|$)/.exec(sourcePath);
  return match ? match[1] : null;
}

export function relsPathForSourcePart(sourcePart: string): string {
  const slash = sourcePart.lastIndexOf('/');
  const dir = slash >= 0 ? sourcePart.slice(0, slash) : '';
  const file = slash >= 0 ? sourcePart.slice(slash + 1) : sourcePart;
  return dir ? `${dir}/_rels/${file}.rels` : `_rels/${file}.rels`;
}

export function parseSafeRelsRelationships(
  relsXml: Buffer,
  sourcePart: string,
): Map<string, ParsedImageRelationship> {
  if (relsXml.length > MAX_RELS_BYTES) throw new Error('MEDIA_EXPORT_TOO_LARGE');
  const invalid = () => new Error('UNSAFE_MEDIA_RELATIONSHIPS');
  let root: OrderedXmlNode;
  try {
    const raw = new TextDecoder('utf-8', { fatal:true }).decode(relsXml);
    if (raw.includes('\0') || /<!(?:DOCTYPE|ENTITY|\[CDATA\[)/i.test(raw) || XMLValidator.validate(raw)!==true) throw invalid();
    const roots = parseSafeDocxXml<OrderedXmlNode[]>(raw,relsPathForSourcePart(sourcePart))
      .filter(n=>getTagName(n)!=='?xml');
    if (roots.length!==1 || !/^(?:[\w-]+:)?Relationships$/.test(getTagName(roots[0])??'')) throw invalid();
    root=roots[0];
  } catch { throw invalid(); }
  const prefix=(getTagName(root)??'').slice(0,-'Relationships'.length);
  const ns=prefix?'@_xmlns:'+prefix.slice(0,-1):'@_xmlns';
  const namespace=root[':@']?.[ns];
  if ((prefix && !namespace) || (namespace!==undefined && namespace!=='http://schemas.openxmlformats.org/package/2006/relationships')) throw invalid();
  const map = new Map<string, ParsedImageRelationship>();
  let seenRelationships=0;
  for (const node of getChildren(root)) {
    if ('#text' in node && !String(node['#text']).trim()) continue;
    if (++seenRelationships>MAX_RELS_ENTRIES) throw new Error('MEDIA_EXPORT_TOO_LARGE');
    if (getTagName(node)!==prefix+'Relationship' || getChildren(node).length || node[':@']?.[ns]!==undefined) throw invalid();
    const attrs=node[':@']??{};
    const id=attrs['@_Id'], type=attrs['@_Type'], rawTarget=attrs['@_Target'];
    const mode=attrs['@_TargetMode']??'Internal';
    if (!id || !type || !rawTarget || !['Internal','External'].includes(mode)) throw invalid();
    const external=mode==='External' || isExternalTarget(rawTarget);
    const resolvedTarget = external ? null : resolveInternalPackageTarget(sourcePart, rawTarget);
    const existing = map.get(id);
    if (existing) {
      existing.ambiguous = true;
      continue;
    }
    map.set(id, { id, type, rawTarget, resolvedTarget, external, ambiguous: false });
  }
  return map;
}

export function detectCaptionOrCredit(block: { styleName: string | null; text: string }): {
  isCaption: boolean;
  isCredit: boolean;
} {
  const trimmed = block.text.trim();
  if (!trimmed) return { isCaption: false, isCredit: false };
  const style = block.styleName?.trim() ?? '';
  const styleCaption = style.length > 0 && CAPTION_STYLE_RE.test(style);
  const styleCredit = style.length > 0 && CREDIT_STYLE_RE.test(style);
  const prefixCaption = CAPTION_PREFIX_RE.test(trimmed);
  const prefixCredit = CREDIT_PREFIX_RE.test(trimmed) || CREDIT_BYLINE_RE.test(trimmed);
  const isCaption = styleCaption || prefixCaption;
  const isCredit = styleCredit || prefixCredit || (isCaption && INLINE_CREDIT_RE.test(trimmed));
  return { isCaption, isCredit };
}

function placementTupleKey(occ: {
  sourceBlockId: string;
  sourceOrder: number;
  sourcePath: string;
  relationshipId: string;
}): string {
  return `${occ.sourceBlockId}\0${occ.sourceOrder}\0${occ.sourcePath}\0${occ.relationshipId}`;
}

function classifyOccurrenceScope(
  occ: { sourceBlockId: string; sourceOrder: number; sourcePath: string },
  blocksById: ReadonlyMap<string, DocxFidelityBlock>,
): { scope: 'paragraph' | 'table' | 'note'; sourcePosition: number | null; sourcePart: string } {
  const sourcePart = sourcePartFromPath(occ.sourcePath);
  if (!sourcePart) throw new Error('MEDIA_NOT_AVAILABLE');
  if (occ.sourceBlockId.startsWith('note:')) {
    if (sourcePart !== 'word/footnotes.xml' && sourcePart !== 'word/endnotes.xml') {
      throw new Error('MEDIA_NOT_AVAILABLE');
    }
    return { scope: 'note', sourcePosition: null, sourcePart };
  }
  const block = blocksById.get(occ.sourceBlockId);
  if (!block || block.sourceOrder !== occ.sourceOrder || !Number.isSafeInteger(occ.sourceOrder) || occ.sourceOrder < 0) {
    throw new Error('MEDIA_NOT_AVAILABLE');
  }
  if (block.kind === 'paragraph') {
    return { scope: 'paragraph', sourcePosition: occ.sourceOrder + 1, sourcePart };
  }
  if (block.kind === 'table') {
    return { scope: 'table', sourcePosition: occ.sourceOrder + 1, sourcePart };
  }
  throw new Error('MEDIA_NOT_AVAILABLE');
}

function isMediaBearingBlock(
  block: DocxFidelityBlock | undefined,
  mediaBlockIds: ReadonlySet<string>,
): boolean {
  if (!block) return false;
  if (block.kind === 'paragraph' && block.media.length > 0) return true;
  return mediaBlockIds.has(block.id);
}

function isPlainTextParagraph(block: DocxFidelityBlock | undefined, mediaBlockIds: ReadonlySet<string>): block is Extract<DocxFidelityBlock, { kind: 'paragraph' }> {
  return Boolean(block && block.kind === 'paragraph' && block.media.length === 0 && !mediaBlockIds.has(block.id) && block.text.trim().length > 0);
}

function hasOwnCaption(
  blockIndex: number,
  blocks: readonly DocxFidelityBlock[],
  mediaBlockIds: ReadonlySet<string>,
): boolean {
  const block = blocks[blockIndex];
  if (!block || block.kind !== 'paragraph') return false;
  if (detectCaptionOrCredit(block).isCaption) return true;
  const next = blocks[blockIndex + 1];
  return isPlainTextParagraph(next, mediaBlockIds) && detectCaptionOrCredit(next).isCaption;
}

function hasOwnCredit(
  blockIndex: number,
  blocks: readonly DocxFidelityBlock[],
  mediaBlockIds: ReadonlySet<string>,
): boolean {
  const block = blocks[blockIndex];
  if (!block || block.kind !== 'paragraph') return false;
  if (detectCaptionOrCredit(block).isCredit) return true;
  const next = blocks[blockIndex + 1];
  if (isPlainTextParagraph(next, mediaBlockIds)) {
    const nextDetect = detectCaptionOrCredit(next);
    if (nextDetect.isCredit) return true;
    if (nextDetect.isCaption) {
      const afterNext = blocks[blockIndex + 2];
      if (isPlainTextParagraph(afterNext, mediaBlockIds) && detectCaptionOrCredit(afterNext).isCredit) return true;
    }
  }
  return false;
}

export function associateWordMediaLibrary(
  ir: DocxFidelityIR,
  approvedDigests: readonly string[],
): AssociatedWordMediaPlan {
  if (!SHA256_RE.test(ir.mediaLibrary.sourceSha256)) throw new Error('IMAGE_SELECTION_CHANGED');
  if (approvedDigests.length === 0 || approvedDigests.length > 100) throw new Error('IMAGE_SELECTION_CHANGED');
  if (new Set(approvedDigests).size !== approvedDigests.length) throw new Error('IMAGE_SELECTION_CHANGED');
  for (const digest of approvedDigests) {
    if (!SHA256_RE.test(digest)) throw new Error('IMAGE_SELECTION_CHANGED');
  }

  const blocksById = new Map<string, DocxFidelityBlock>();
  const blockIndexById = new Map<string, number>();
  for (let i = 0; i < ir.blocks.length; i++) {
    const block = ir.blocks[i];
    if (blocksById.has(block.id)) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
    if (i > 0 && block.sourceOrder <= ir.blocks[i - 1].sourceOrder) throw new Error('IMAGE_SELECTION_CHANGED');
    blocksById.set(block.id, block);
    blockIndexById.set(block.id, i);
  }

  // Detect duplicate placements across the entire media library before association.
  const globalPlacements = new Map<string, string>();
  const mediaBlockIds = new Set<string>();
  const occurrencesPerBlock = new Map<string, number>();
  const occurrencesPerPath = new Map<string, number>();
  if (ir.mediaLibrary.assets.length > MAX_TOTAL_ASSETS) throw new Error('MEDIA_EXPORT_TOO_LARGE');
  let totalOccurrences = 0;
  for (const asset of ir.mediaLibrary.assets) {
    for (const occ of asset.occurrences) {
      totalOccurrences += 1;
      if (totalOccurrences > MAX_TOTAL_OCCURRENCES) throw new Error('MEDIA_EXPORT_TOO_LARGE');
      const key = placementTupleKey(occ);
      if (globalPlacements.has(key)) throw new Error('DUPLICATE_MEDIA_PLACEMENT');
      globalPlacements.set(key, asset.id);
      occurrencesPerPath.set(occ.sourcePath, (occurrencesPerPath.get(occ.sourcePath) ?? 0) + 1);
      if (!occ.sourceBlockId.startsWith('note:')) {
        mediaBlockIds.add(occ.sourceBlockId);
        occurrencesPerBlock.set(occ.sourceBlockId, (occurrencesPerBlock.get(occ.sourceBlockId) ?? 0) + 1);
      }
    }
  }

  const claimedCaptionPaths = new Map<string, string>();
  const claimedCreditPaths = new Map<string, string>();
  const claimEvidencePath = (
    registry: Map<string, string>,
    evidencePath: string,
    ownerKey: string,
  ): void => {
    const existing = registry.get(evidencePath);
    if (existing && existing !== ownerKey) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
    registry.set(evidencePath, ownerKey);
  };

  const approvedPlans: AssociatedMediaAssetPlan[] = [];
  for (const digest of approvedDigests) {
    const matches = ir.mediaLibrary.assets.filter((a) => a.sha256 === digest);
    if (matches.length !== 1) throw new Error('MEDIA_NOT_AVAILABLE');
    const asset = matches[0];

    // Check external or unsafe targets before generic blocked reasons so external targets fail explicitly.
    if (asset.sourceTargets.some((target) => isExternalTarget(target) || !isSafeInternalMediaTarget(target))) {
      throw new Error('EXTERNAL_MEDIA_TARGET');
    }
    if (asset.rights.status === 'restricted' || asset.blockedReasons.includes('rights-restricted')) {
      throw new Error('MEDIA_NOT_AVAILABLE');
    }
    const blockingReasons = asset.blockedReasons.filter((reason) => !ALLOWED_REVIEW_BLOCKED_REASONS.has(reason));
    if (blockingReasons.length > 0) throw new Error('MEDIA_NOT_AVAILABLE');
    if (asset.sourceTargets.length === 0 || !asset.occurrences.length) throw new Error('MEDIA_NOT_AVAILABLE');
    if (!Number.isSafeInteger(asset.byteLength) || (asset.byteLength ?? 0) <= 0) throw new Error('MEDIA_NOT_AVAILABLE');
    if (asset.contentType !== 'image/png' && asset.contentType !== 'image/jpeg') throw new Error('UNSUPPORTED_WORD_IMAGE');

    const sortedOccurrences = [...asset.occurrences].sort(
      (a, b) => a.sourceOrder - b.sourceOrder || a.sourcePath.localeCompare(b.sourcePath) || a.relationshipId.localeCompare(b.relationshipId),
    );

    const associatedOccurrences: AssociatedMediaOccurrence[] = [];
    const occurrencesByPath = new Map<string, AssociatedMediaOccurrence[]>();
    for (let idx = 0; idx < sortedOccurrences.length; idx++) {
      const occ = sortedOccurrences[idx];
      if (!occ.sourceBlockId || !occ.sourcePath || !occ.relationshipId) throw new Error('MEDIA_NOT_AVAILABLE');
      const { scope, sourcePosition, sourcePart } = classifyOccurrenceScope(occ, blocksById);
      const entry: AssociatedMediaOccurrence = {
        occurrenceIndex: idx + 1,
        sourceBlockId: occ.sourceBlockId,
        sourceOrder: occ.sourceOrder,
        sourcePosition,
        scope,
        sourcePath: occ.sourcePath,
        sourcePart,
        relationshipId: occ.relationshipId,
        captions: [],
        credits: [],
      };
      associatedOccurrences.push(entry);
      const list = occurrencesByPath.get(occ.sourcePath) ?? [];
      list.push(entry);
      occurrencesByPath.set(occ.sourcePath, list);
    }

    // 1. Bind explicit ledger caption candidates to their exact occurrence.
    for (const ledgerCaption of asset.captions) {
      const matched = occurrencesByPath.get(ledgerCaption.evidencePath);
      if (!matched || matched.length !== 1) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
      if ((occurrencesPerPath.get(ledgerCaption.evidencePath) ?? 0) > 1) {
        throw new Error('AMBIGUOUS_MEDIA_PAIRING');
      }
      const targetOcc = matched[0];
      const block = blocksById.get(targetOcc.sourceBlockId);
      const blockMediaCount = Math.max(
        block && block.kind === 'paragraph' ? block.media.length : 0,
        occurrencesPerBlock.get(targetOcc.sourceBlockId) ?? 0,
      );
      if (targetOcc.scope === 'paragraph' && blockMediaCount > 1) {
        throw new Error('AMBIGUOUS_MEDIA_PAIRING');
      }
      if (targetOcc.scope === 'paragraph' && block && block.kind === 'paragraph' && ledgerCaption.text !== block.text) {
        throw new Error('IMAGE_SELECTION_CHANGED');
      }
      const ownerKey = `${digest}:${targetOcc.sourceBlockId}:${targetOcc.sourcePath}:${targetOcc.relationshipId}`;
      claimEvidencePath(claimedCaptionPaths, ledgerCaption.evidencePath, ownerKey);
      if (!targetOcc.captions.some((c) => c.evidencePath === ledgerCaption.evidencePath && c.text === ledgerCaption.text)) {
        targetOcc.captions.push({
          text: ledgerCaption.text,
          evidencePath: ledgerCaption.evidencePath,
          sourceBlockId: targetOcc.sourceBlockId,
          sourceOrder: targetOcc.sourceOrder,
          relation: 'same-block',
          status: 'candidate',
        });
      }
      const detected = detectCaptionOrCredit({ styleName: block?.kind === 'paragraph' ? block.styleName : null, text: ledgerCaption.text });
      if (detected.isCredit) {
        claimEvidencePath(claimedCreditPaths, ledgerCaption.evidencePath, ownerKey);
        if (!targetOcc.credits.some((c) => c.evidencePath === ledgerCaption.evidencePath && c.text === ledgerCaption.text)) {
          targetOcc.credits.push({
            text: ledgerCaption.text,
            evidencePath: ledgerCaption.evidencePath,
            sourceBlockId: targetOcc.sourceBlockId,
            sourceOrder: targetOcc.sourceOrder,
            relation: 'same-block',
            status: 'candidate',
          });
        }
      }
    }

    // 2. Inspect paragraph occurrences for inline credits and adjacent caption/credit blocks.
    for (const occ of associatedOccurrences) {
      if (occ.scope !== 'paragraph') continue;
      const blockIndex = blockIndexById.get(occ.sourceBlockId);
      if (blockIndex === undefined) throw new Error('MEDIA_NOT_AVAILABLE');
      const block = ir.blocks[blockIndex];
      if (!block || block.kind !== 'paragraph') throw new Error('MEDIA_NOT_AVAILABLE');
      const blockMediaCount = Math.max(block.media.length, occurrencesPerBlock.get(occ.sourceBlockId) ?? 0);
      const ownerKey = `${digest}:${occ.sourceBlockId}:${occ.sourcePath}:${occ.relationshipId}`;

      const selfDetect = detectCaptionOrCredit(block);
      const prevBlock = ir.blocks[blockIndex - 1];
      const nextBlock = ir.blocks[blockIndex + 1];
      const prevDetect = isPlainTextParagraph(prevBlock, mediaBlockIds) ? detectCaptionOrCredit(prevBlock) : { isCaption: false, isCredit: false };
      const nextDetect = isPlainTextParagraph(nextBlock, mediaBlockIds) ? detectCaptionOrCredit(nextBlock) : { isCaption: false, isCredit: false };

      // Multiple images in a single paragraph cannot unambiguously share an inline or adjacent caption/credit.
      if (blockMediaCount > 1) {
        if (selfDetect.isCaption || selfDetect.isCredit || prevDetect.isCaption || prevDetect.isCredit || nextDetect.isCaption || nextDetect.isCredit) {
          throw new Error('AMBIGUOUS_MEDIA_PAIRING');
        }
        continue;
      }

      // Same-block caption/credit detection (preserves exact original text).
      if (selfDetect.isCaption && !occ.captions.some((c) => c.evidencePath === block.sourcePath)) {
        claimEvidencePath(claimedCaptionPaths, block.sourcePath, ownerKey);
        occ.captions.push({
          text: block.text,
          evidencePath: block.sourcePath,
          sourceBlockId: block.id,
          sourceOrder: block.sourceOrder,
          relation: 'same-block',
          status: 'candidate',
        });
      }
      if (selfDetect.isCredit && !occ.credits.some((c) => c.evidencePath === block.sourcePath)) {
        claimEvidencePath(claimedCreditPaths, block.sourcePath, ownerKey);
        occ.credits.push({
          text: block.text,
          evidencePath: block.sourcePath,
          sourceBlockId: block.id,
          sourceOrder: block.sourceOrder,
          relation: 'same-block',
          status: 'candidate',
        });
      }

      // Check following block for caption or credit.
      let pairedFollowingCaption = false;
      if (isPlainTextParagraph(nextBlock, mediaBlockIds) && (nextDetect.isCaption || nextDetect.isCredit)) {
        // Reject if this block is sandwiched between two media blocks and the next media block lacks its own matching kind.
        const afterNext = ir.blocks[blockIndex + 2];
        if (isMediaBearingBlock(afterNext, mediaBlockIds)) {
          if (nextDetect.isCaption && !hasOwnCaption(blockIndex + 2, ir.blocks, mediaBlockIds)) {
            throw new Error('AMBIGUOUS_MEDIA_PAIRING');
          }
          if (nextDetect.isCredit && !nextDetect.isCaption && !hasOwnCredit(blockIndex + 2, ir.blocks, mediaBlockIds)) {
            throw new Error('AMBIGUOUS_MEDIA_PAIRING');
          }
        }
        if (nextDetect.isCaption) {
          if (occ.captions.length > 0) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
          claimEvidencePath(claimedCaptionPaths, nextBlock.sourcePath, ownerKey);
          occ.captions.push({
            text: nextBlock.text,
            evidencePath: nextBlock.sourcePath,
            sourceBlockId: nextBlock.id,
            sourceOrder: nextBlock.sourceOrder,
            relation: 'following-block',
            status: 'candidate',
          });
          pairedFollowingCaption = true;
        }
        if (nextDetect.isCredit) {
          if (occ.credits.length > 0) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
          claimEvidencePath(claimedCreditPaths, nextBlock.sourcePath, ownerKey);
          occ.credits.push({
            text: nextBlock.text,
            evidencePath: nextBlock.sourcePath,
            sourceBlockId: nextBlock.id,
            sourceOrder: nextBlock.sourceOrder,
            relation: 'following-block',
            status: 'candidate',
          });
        }
      }

      // If following block was a caption without a credit, check blockIndex + 2 for a credit-only line.
      if (pairedFollowingCaption && occ.credits.length === 0) {
        const creditCandidate = ir.blocks[blockIndex + 2];
        if (isPlainTextParagraph(creditCandidate, mediaBlockIds)) {
          const creditDetect = detectCaptionOrCredit(creditCandidate);
          if (creditDetect.isCredit && !creditDetect.isCaption) {
            const afterCredit = ir.blocks[blockIndex + 3];
            if (
              isMediaBearingBlock(afterCredit, mediaBlockIds) &&
              !hasOwnCaption(blockIndex + 3, ir.blocks, mediaBlockIds) &&
              !hasOwnCredit(blockIndex + 3, ir.blocks, mediaBlockIds)
            ) {
              throw new Error('AMBIGUOUS_MEDIA_PAIRING');
            }
            claimEvidencePath(claimedCreditPaths, creditCandidate.sourcePath, ownerKey);
            occ.credits.push({
              text: creditCandidate.text,
              evidencePath: creditCandidate.sourcePath,
              sourceBlockId: creditCandidate.id,
              sourceOrder: creditCandidate.sourceOrder,
              relation: 'after-caption-block',
              status: 'candidate',
            });
          }
        }
      }

      // Check preceding block; reject if sandwiched between two media blocks (directly or after an earlier image's caption) and this occurrence lacks its own matching kind.
      if (isPlainTextParagraph(prevBlock, mediaBlockIds) && (prevDetect.isCaption || prevDetect.isCredit)) {
        const beforePrev = ir.blocks[blockIndex - 2];
        const beforeBeforePrev = ir.blocks[blockIndex - 3];
        const prevIsAfterEarlierCaption =
          prevDetect.isCredit &&
          !prevDetect.isCaption &&
          isPlainTextParagraph(beforePrev, mediaBlockIds) &&
          detectCaptionOrCredit(beforePrev).isCaption &&
          isMediaBearingBlock(beforeBeforePrev, mediaBlockIds);
        const directlySandwiched = isMediaBearingBlock(beforePrev, mediaBlockIds);
        if (directlySandwiched || prevIsAfterEarlierCaption) {
          if (directlySandwiched && prevDetect.isCaption && occ.captions.length === 0) {
            throw new Error('AMBIGUOUS_MEDIA_PAIRING');
          }
          if (directlySandwiched && prevDetect.isCredit && !prevDetect.isCaption && occ.credits.length === 0) {
            throw new Error('AMBIGUOUS_MEDIA_PAIRING');
          }
          if (prevIsAfterEarlierCaption && occ.captions.length === 0 && occ.credits.length === 0) {
            throw new Error('AMBIGUOUS_MEDIA_PAIRING');
          }
        } else {
          if (prevDetect.isCaption) {
            if (occ.captions.length > 0) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
            claimEvidencePath(claimedCaptionPaths, prevBlock.sourcePath, ownerKey);
            occ.captions.push({
              text: prevBlock.text,
              evidencePath: prevBlock.sourcePath,
              sourceBlockId: prevBlock.id,
              sourceOrder: prevBlock.sourceOrder,
              relation: 'preceding-block',
              status: 'candidate',
            });
          }
          if (prevDetect.isCredit) {
            if (occ.credits.length > 0) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
            claimEvidencePath(claimedCreditPaths, prevBlock.sourcePath, ownerKey);
            occ.credits.push({
              text: prevBlock.text,
              evidencePath: prevBlock.sourcePath,
              sourceBlockId: prevBlock.id,
              sourceOrder: prevBlock.sourceOrder,
              relation: 'preceding-block',
              status: 'candidate',
            });
          }
        }
      }

      if (occ.captions.length > MAX_CANDIDATES_PER_OCCURRENCE || occ.credits.length > MAX_CANDIDATES_PER_OCCURRENCE) {
        throw new Error('MEDIA_EXPORT_TOO_LARGE');
      }
    }

    const sortCandidates = (items: AssociatedTextCandidate[]) =>
      items.sort(
        (a, b) =>
          a.sourceOrder - b.sourceOrder ||
          a.evidencePath.localeCompare(b.evidencePath) ||
          a.relation.localeCompare(b.relation) ||
          a.text.localeCompare(b.text),
      );
    for (const occ of associatedOccurrences) {
      sortCandidates(occ.captions);
      sortCandidates(occ.credits);
    }

    approvedPlans.push({
      sha256: digest,
      byteLength: asset.byteLength!,
      contentType: asset.contentType,
      sourceTargets: [...asset.sourceTargets].sort(),
      repeatedAsset: associatedOccurrences.length > 1,
      occurrenceCount: associatedOccurrences.length,
      firstSourceOrder: associatedOccurrences[0].sourceOrder,
      occurrences: associatedOccurrences,
      rights: {
        status: asset.rights.status,
        rightsHolder: asset.rights.rightsHolder,
        evidence: asset.rights.evidence,
        provenance: asset.rights.provenance,
      },
    });
  }

  approvedPlans.sort((a, b) => a.firstSourceOrder - b.firstSourceOrder || a.sha256.localeCompare(b.sha256));

  return {
    sourceSha256: ir.mediaLibrary.sourceSha256,
    sourceAssets: ir.mediaLibrary.assets.length,
    excludedAssets: ir.mediaLibrary.assets.length - approvedPlans.length,
    assets: approvedPlans,
  };
}

export function validateEmbeddedImageBytes(
  image: Buffer,
  contentType: 'image/png' | 'image/jpeg',
): 'png' | 'jpg' {
  const png =
    contentType === 'image/png' &&
    image.length >= 45 &&
    image.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
    image.subarray(12, 16).toString('ascii') === 'IHDR' &&
    image.subarray(-12).toString('hex') === '0000000049454e44ae426082';
  const jpeg =
    contentType === 'image/jpeg' &&
    image.length >= 5 &&
    image.readUIntBE(0, 3) === 0xffd8ff &&
    image.readUInt16BE(image.length - 2) === 0xffd9;
  if (!png && !jpeg) throw new Error('UNSUPPORTED_WORD_IMAGE');
  return png ? 'png' : 'jpg';
}

export async function exportWordImages(repo: ProjectRepository, input: z.infer<typeof WordImageSelection>) {
  const parsedInput = WordImageSelection.parse(input);
  const { projectId, fileId, sourceSha256, approved } = parsedInput;
  const { ir } = await wordReviewMaterial(repo, projectId, fileId, sourceSha256);
  const source = repo.getFileBuffer(fileId);
  if (
    !source ||
    sha(source) !== sourceSha256 ||
    new Set(approved).size !== approved.length ||
    ir.mediaLibrary.sourceSha256 !== sourceSha256 ||
    ir.fingerprints.sourceBytesSha256 !== sourceSha256 ||
    ir.source.sha256 !== sourceSha256
  ) {
    throw new Error('IMAGE_SELECTION_CHANGED');
  }

  const plan = associateWordMediaLibrary(ir, approved);

  const { entries } = await loadAndValidateZipArchive(source, {
    archiveLabel: 'DOCX',
    maxCompressedBytes: 25 * 1024 * 1024,
    maxUncompressedBytes: 60 * 1024 * 1024,
    maxSingleEntryUncompressedBytes: 25 * 1024 * 1024,
    maxEntries: 1000,
    maxCompressionRatio: 120,
  });

  const relsCache = new Map<string, Map<string, ParsedImageRelationship>>();
  const getRelsForPart = (sourcePart: string): Map<string, ParsedImageRelationship> => {
    const cached = relsCache.get(sourcePart);
    if (cached) return cached;
    const relsPath = relsPathForSourcePart(sourcePart);
    const relsEntry = entries.get(relsPath);
    if (!relsEntry) throw new Error('MEDIA_NOT_AVAILABLE');
    const parsed = parseSafeRelsRelationships(relsEntry.buffer, sourcePart);
    relsCache.set(sourcePart, parsed);
    return parsed;
  };

  const zip = new JSZip();
  const inventory = [];
  const date = new Date('2000-01-01T00:00:00Z');
  let totalExportedImageBytes = 0;

  for (const asset of plan.assets) {
    let verifiedImage: Buffer | null = null;
    const verifiedTargets = new Set<string>();
    const resolvedOccurrences = [];

    for (const occ of asset.occurrences) {
      const rels = getRelsForPart(occ.sourcePart);
      const rel = rels.get(occ.relationshipId);
      if (!rel) throw new Error('MEDIA_NOT_AVAILABLE');
      if (rel.ambiguous) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
      if (rel.external) throw new Error('EXTERNAL_MEDIA_TARGET');
      if (rel.type !== IMAGE_RELATIONSHIP_TYPE) throw new Error('MEDIA_NOT_AVAILABLE');
      if (!rel.resolvedTarget || !isSafeInternalMediaTarget(rel.resolvedTarget)) {
        throw new Error('EXTERNAL_MEDIA_TARGET');
      }
      if (!asset.sourceTargets.includes(rel.resolvedTarget)) throw new Error('MEDIA_NOT_AVAILABLE');
      const entry = entries.get(rel.resolvedTarget);
      if (!entry) throw new Error('MEDIA_NOT_AVAILABLE');
      if (entry.buffer.length !== asset.byteLength || sha(entry.buffer) !== asset.sha256) {
        throw new Error('MEDIA_NOT_AVAILABLE');
      }
      if (verifiedImage && Buffer.compare(verifiedImage, entry.buffer) !== 0) {
        throw new Error('MEDIA_NOT_AVAILABLE');
      }
      verifiedImage = entry.buffer;
      verifiedTargets.add(rel.resolvedTarget);
      resolvedOccurrences.push({
        occurrenceIndex: occ.occurrenceIndex,
        sourceBlockId: occ.sourceBlockId,
        sourceOrder: occ.sourceOrder,
        sourcePosition: occ.sourcePosition,
        scope: occ.scope,
        sourcePath: occ.sourcePath,
        relationshipId: occ.relationshipId,
        target: rel.resolvedTarget,
        captions: occ.captions,
        credits: occ.credits,
      });
    }

    // Also verify every declared sourceTarget exists, is safe, and holds identical bytes.
    for (const target of asset.sourceTargets) {
      if (!isSafeInternalMediaTarget(target)) throw new Error('EXTERNAL_MEDIA_TARGET');
      const entry = entries.get(target);
      if (!entry || entry.buffer.length !== asset.byteLength || sha(entry.buffer) !== asset.sha256) {
        throw new Error('MEDIA_NOT_AVAILABLE');
      }
      if (verifiedImage && Buffer.compare(verifiedImage, entry.buffer) !== 0) {
        throw new Error('MEDIA_NOT_AVAILABLE');
      }
      verifiedImage = entry.buffer;
      verifiedTargets.add(target);
    }

    if (!verifiedImage) throw new Error('MEDIA_NOT_AVAILABLE');
    totalExportedImageBytes += verifiedImage.length;
    if (totalExportedImageBytes > MAX_EXPORT_IMAGE_BYTES) throw new Error('MEDIA_EXPORT_TOO_LARGE');

    const ext = validateEmbeddedImageBytes(verifiedImage, asset.contentType);
    const name = `fw-${asset.sha256}.${ext}`;
    // Store original immutable bytes verbatim without re-encoding.
    zip.file(name, verifiedImage, { date, compression: 'STORE' });

    const captionCandidates = resolvedOccurrences.flatMap((o) => o.captions.map((c) => c.text));
    const creditCandidates = resolvedOccurrences.flatMap((o) => o.credits.map((c) => c.text));
    const sourcePositions = resolvedOccurrences
      .map((o) => o.sourcePosition)
      .filter((pos): pos is number => pos !== null);

    inventory.push({
      name,
      sha256: asset.sha256,
      bytes: verifiedImage.length,
      contentType: asset.contentType,
      sourceTargets: [...verifiedTargets].sort(),
      repeatedAsset: asset.repeatedAsset,
      occurrenceCount: asset.occurrenceCount,
      sourcePositions,
      occurrences: resolvedOccurrences,
      captionCandidates,
      creditCandidates,
      sourceRights: asset.rights.status,
      rights: asset.rights,
      placementApproved: false,
      publicationApproved: false,
      placementEvidence: false,
    });
  }

  const reviewEntries = inventory.flatMap((row) =>
    row.occurrences.flatMap((occ) => {
      const combinedCreditKeys = new Set<string>();
      const captionItems = occ.captions.map((candidate, index) => {
        const key = `${candidate.evidencePath}\0${candidate.text}`;
        const hasMatchingCredit = occ.credits.some((credit) => `${credit.evidencePath}\0${credit.text}` === key);
        if (hasMatchingCredit) combinedCreditKeys.add(key);
        return {
          kind: (hasMatchingCredit ? 'caption+credit' : 'caption') as 'caption' | 'caption+credit' | 'credit',
          name: row.name,
          occurrenceIndex: occ.occurrenceIndex,
          index: index + 1,
          text: candidate.text,
        };
      });
      const creditItems = occ.credits
        .filter((candidate) => !combinedCreditKeys.has(`${candidate.evidencePath}\0${candidate.text}`))
        .map((candidate, index) => ({
          kind: 'credit' as const,
          name: row.name,
          occurrenceIndex: occ.occurrenceIndex,
          index: index + 1,
          text: candidate.text,
        }));
      return [...captionItems, ...creditItems];
    }),
  );

  const reviewBody = reviewEntries.map(
    (item) =>
      `${rtfText(item.name)}\\tab ${item.kind}#${item.occurrenceIndex}.${item.index}\\par ${rtfText(item.text)}\\par\\par `,
  );
  const review = reviewBody.length ? Buffer.from(rtfHeader + reviewBody.join('') + '}', 'ascii') : null;
  if (review && review.length > 8 * 1024 * 1024) throw new Error('CAPTION_REVIEW_TOO_LARGE');

  const captionCount = inventory.reduce((sum, row) => sum + row.captionCandidates.length, 0);
  const creditCount = inventory.reduce((sum, row) => sum + row.creditCandidates.length, 0);
  const captionReview = review
    ? {
        name: 'caption-candidates-' + sha(review).slice(0, 16) + '.rtf',
        sha256: sha(review),
        validationStatus: 'editor-review-required' as const,
        placementEvidence: false as const,
        count: reviewEntries.length,
        captionCount,
        creditCount,
      }
    : null;
  if (review && captionReview) zip.file(captionReview.name, review, { date, compression: 'DEFLATE' });

  const manifest = Buffer.from(
    JSON.stringify(
      {
        format: 'folioweave-word-images-v1',
        sourceSha256,
        validationStatus: 'editor-review-required',
        placementEvidence: false,
        sourceAssets: plan.sourceAssets,
        captionReview,
        excludedAssets: plan.excludedAssets,
        inventory,
      },
      null,
      2,
    ),
  );
  if (manifest.length > 4 * 1024 * 1024) throw new Error('MEDIA_INVENTORY_TOO_LARGE');
  zip.file('manifest.json', manifest, { date, compression: 'STORE' });
  const bytes = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
  return { bytes, sha256: sha(bytes) };
}
