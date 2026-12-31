import type {
  DocxFidelityBlock,
  DocxFidelityParagraphBlock,
} from '../../../packages/docx-core/src/compiler/ir-types.ts';
import {
  MAX_CANDIDATES_PER_OCCURRENCE,
  type AssociatedMediaOccurrence,
  type AssociatedTextCandidate,
  type BlockIndex,
  type DocxMediaLibraryAsset,
  type PlacementIndex,
} from './types.ts';

const CAPTION_STYLE_RE = /(?:^|[\s_-])(?:caption|altyaz[ıi]|resim\s*yaz[ıi]s[ıi]|g[öo]rsel\s*yaz[ıi]s[ıi]|[şs]ekil\s*yaz[ıi]s[ıi]|figure\s*caption)(?:$|[\s_-])/iu;
const CREDIT_STYLE_RE = /(?:^|[\s_-])(?:credit|photo\s*credit|image\s*credit|k[üu]nye|kaynak|attribution)(?:$|[\s_-])/iu;
const CAPTION_PREFIX_RE = /^(?:şekil|görsel|resim|fotoğraf|figure|fig\.|image|img\.|plate)\s+(?:\d+[a-z]?|[ivxlcdm]+)(?:\s*[:.\-–—]|$)/iu;
const CREDIT_PREFIX_RE = /^(?:fotoğraf|foto|görsel(?:\s+kaynağı)?|kaynak|künye|arşiv|illüstrasyon|çizim|photo(?:\s+credit)?|photograph(?:y|ed)?\s+by|image(?:\s+credit)?|credit|source|courtesy(?:\s+of)?|archive|illustration(?:\s+by)?|copyright)\s*[:.\-–—]/iu;
const CREDIT_BYLINE_RE = /^(?:photograph(?:y|ed)?\s+by|illustration\s+by|courtesy\s+of|©)\s+\S/iu;
const INLINE_CREDIT_RE = /(?:^|[.;(\[\s])(?:fotoğraf|foto|görsel(?:\s+kaynağı)?|kaynak|künye|photo(?:\s+credit)?|image(?:\s+credit)?|credit|source|courtesy\s+of)\s*:\s*\S|©\s*\S/iu;

export interface CaptionCreditDetection {
  isCaption: boolean;
  isCredit: boolean;
}

export interface EvidenceClaimRegistry {
  captions: Map<string, string>;
  credits: Map<string, string>;
}

export interface PairingContext {
  blocks: readonly DocxFidelityBlock[];
  blockIndex: BlockIndex;
  placementIndex: PlacementIndex;
  claims: EvidenceClaimRegistry;
}

export function createEvidenceClaimRegistry(): EvidenceClaimRegistry {
  return { captions: new Map<string, string>(), credits: new Map<string, string>() };
}

function hasPrefixCredit(trimmed: string): boolean {
  if (CREDIT_PREFIX_RE.test(trimmed)) return true;
  return CREDIT_BYLINE_RE.test(trimmed);
}

function hasInlineCredit(isCaption: boolean, trimmed: string): boolean {
  if (!isCaption) return false;
  return INLINE_CREDIT_RE.test(trimmed);
}

function isCreditBlock(styleCredit: boolean, isCaption: boolean, trimmed: string): boolean {
  if (styleCredit) return true;
  if (hasPrefixCredit(trimmed)) return true;
  return hasInlineCredit(isCaption, trimmed);
}

export function detectCaptionOrCredit(block: { styleName: string | null; text: string }): CaptionCreditDetection {
  const trimmed = block.text.trim();
  if (!trimmed) return { isCaption: false, isCredit: false };
  const style = block.styleName?.trim() ?? '';
  const styleCaption = style.length > 0 && CAPTION_STYLE_RE.test(style);
  const styleCredit = style.length > 0 && CREDIT_STYLE_RE.test(style);
  const isCaption = styleCaption || CAPTION_PREFIX_RE.test(trimmed);
  const isCredit = isCreditBlock(styleCredit, isCaption, trimmed);
  return { isCaption, isCredit };
}

function hasAnyDetection(detected: CaptionCreditDetection): boolean {
  return detected.isCaption || detected.isCredit;
}

function isCreditOnly(detected: CaptionCreditDetection): boolean {
  return detected.isCredit && !detected.isCaption;
}

function isMediaBearingBlock(
  block: DocxFidelityBlock | undefined,
  mediaBlockIds: ReadonlySet<string>,
): boolean {
  if (!block) return false;
  if (block.kind === 'paragraph' && block.media.length > 0) return true;
  return mediaBlockIds.has(block.id);
}

function isPlainTextParagraph(
  block: DocxFidelityBlock | undefined,
  mediaBlockIds: ReadonlySet<string>,
): block is DocxFidelityParagraphBlock {
  if (!block || block.kind !== 'paragraph') return false;
  if (block.media.length > 0) return false;
  if (mediaBlockIds.has(block.id)) return false;
  return block.text.trim().length > 0;
}

function detectPlainParagraph(
  block: DocxFidelityBlock | undefined,
  mediaBlockIds: ReadonlySet<string>,
): CaptionCreditDetection {
  if (!isPlainTextParagraph(block, mediaBlockIds)) return { isCaption: false, isCredit: false };
  return detectCaptionOrCredit(block);
}

function hasOwnCaption(
  blockIndex: number,
  blocks: readonly DocxFidelityBlock[],
  mediaBlockIds: ReadonlySet<string>,
): boolean {
  const block = blocks[blockIndex];
  if (!block || block.kind !== 'paragraph') return false;
  if (detectCaptionOrCredit(block).isCaption) return true;
  return detectPlainParagraph(blocks[blockIndex + 1], mediaBlockIds).isCaption;
}

function hasFollowingCredit(
  blockIndex: number,
  blocks: readonly DocxFidelityBlock[],
  mediaBlockIds: ReadonlySet<string>,
): boolean {
  const next = blocks[blockIndex + 1];
  if (!isPlainTextParagraph(next, mediaBlockIds)) return false;
  const nextDetect = detectCaptionOrCredit(next);
  if (nextDetect.isCredit) return true;
  if (!nextDetect.isCaption) return false;
  return detectPlainParagraph(blocks[blockIndex + 2], mediaBlockIds).isCredit;
}

function hasOwnCredit(
  blockIndex: number,
  blocks: readonly DocxFidelityBlock[],
  mediaBlockIds: ReadonlySet<string>,
): boolean {
  const block = blocks[blockIndex];
  if (!block || block.kind !== 'paragraph') return false;
  if (detectCaptionOrCredit(block).isCredit) return true;
  return hasFollowingCredit(blockIndex, blocks, mediaBlockIds);
}

function claimEvidencePath(registry: Map<string, string>, evidencePath: string, ownerKey: string): void {
  const existing = registry.get(evidencePath);
  if (existing && existing !== ownerKey) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
  registry.set(evidencePath, ownerKey);
}

function makeOwnerKey(digest: string, occ: AssociatedMediaOccurrence): string {
  return `${digest}:${occ.sourceBlockId}:${occ.sourcePath}:${occ.relationshipId}`;
}

function getBlockMediaCount(block: DocxFidelityBlock | undefined, occurrencesPerBlock: ReadonlyMap<string, number>, blockId: string): number {
  const blockMedia = block && block.kind === 'paragraph' ? block.media.length : 0;
  return Math.max(blockMedia, occurrencesPerBlock.get(blockId) ?? 0);
}

function pushUniqueCandidate(
  list: AssociatedTextCandidate[],
  candidate: AssociatedTextCandidate,
): void {
  const exists = list.some(
    (item) => item.evidencePath === candidate.evidencePath && item.text === candidate.text,
  );
  if (!exists) list.push(candidate);
}

function resolveLedgerCaptionOccurrence(
  evidencePath: string,
  occurrencesByPath: ReadonlyMap<string, AssociatedMediaOccurrence[]>,
  occurrencesPerPath: ReadonlyMap<string, number>,
): AssociatedMediaOccurrence {
  const matched = occurrencesByPath.get(evidencePath);
  if (!matched || matched.length !== 1) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
  if ((occurrencesPerPath.get(evidencePath) ?? 0) > 1) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
  return matched[0];
}

function bindSingleLedgerCaption(
  ledgerCaption: DocxMediaLibraryAsset['captions'][number],
  digest: string,
  occurrencesByPath: ReadonlyMap<string, AssociatedMediaOccurrence[]>,
  ctx: PairingContext,
): void {
  const targetOcc = resolveLedgerCaptionOccurrence(
    ledgerCaption.evidencePath,
    occurrencesByPath,
    ctx.placementIndex.occurrencesPerPath,
  );
  const block = ctx.blockIndex.blocksById.get(targetOcc.sourceBlockId);
  validateLedgerCaptionBlock(targetOcc, block, ledgerCaption.text, ctx.placementIndex.occurrencesPerBlock);

  const ownerKey = makeOwnerKey(digest, targetOcc);
  const candidate: AssociatedTextCandidate = {
    text: ledgerCaption.text,
    evidencePath: ledgerCaption.evidencePath,
    sourceBlockId: targetOcc.sourceBlockId,
    sourceOrder: targetOcc.sourceOrder,
    relation: 'same-block',
    status: 'candidate',
  };
  claimEvidencePath(ctx.claims.captions, ledgerCaption.evidencePath, ownerKey);
  pushUniqueCandidate(targetOcc.captions, candidate);

  const styleName = block?.kind === 'paragraph' ? block.styleName : null;
  if (!detectCaptionOrCredit({ styleName, text: ledgerCaption.text }).isCredit) return;
  claimEvidencePath(ctx.claims.credits, ledgerCaption.evidencePath, ownerKey);
  pushUniqueCandidate(targetOcc.credits, candidate);
}

function validateLedgerCaptionBlock(
  targetOcc: AssociatedMediaOccurrence,
  block: DocxFidelityBlock | undefined,
  captionText: string,
  occurrencesPerBlock: ReadonlyMap<string, number>,
): void {
  if (targetOcc.scope !== 'paragraph') return;
  if (getBlockMediaCount(block, occurrencesPerBlock, targetOcc.sourceBlockId) > 1) {
    throw new Error('AMBIGUOUS_MEDIA_PAIRING');
  }
  if (!block || block.kind !== 'paragraph') return;
  if (captionText !== block.text) throw new Error('IMAGE_SELECTION_CHANGED');
}

export function bindLedgerCaptions(
  ledgerCaptions: DocxMediaLibraryAsset['captions'],
  digest: string,
  occurrencesByPath: ReadonlyMap<string, AssociatedMediaOccurrence[]>,
  ctx: PairingContext,
): void {
  for (const ledgerCaption of ledgerCaptions) {
    bindSingleLedgerCaption(ledgerCaption, digest, occurrencesByPath, ctx);
  }
}

function makeParagraphCandidate(
  block: DocxFidelityParagraphBlock,
  relation: AssociatedTextCandidate['relation'],
): AssociatedTextCandidate {
  return {
    text: block.text,
    evidencePath: block.sourcePath,
    sourceBlockId: block.id,
    sourceOrder: block.sourceOrder,
    relation,
    status: 'candidate',
  };
}

function attachSameBlockCandidates(
  occ: AssociatedMediaOccurrence,
  block: DocxFidelityParagraphBlock,
  selfDetect: CaptionCreditDetection,
  ownerKey: string,
  claims: EvidenceClaimRegistry,
): void {
  if (selfDetect.isCaption && !occ.captions.some((c) => c.evidencePath === block.sourcePath)) {
    claimEvidencePath(claims.captions, block.sourcePath, ownerKey);
    occ.captions.push(makeParagraphCandidate(block, 'same-block'));
  }
  if (selfDetect.isCredit && !occ.credits.some((c) => c.evidencePath === block.sourcePath)) {
    claimEvidencePath(claims.credits, block.sourcePath, ownerKey);
    occ.credits.push(makeParagraphCandidate(block, 'same-block'));
  }
}

function attachExclusiveAdjacentKind(
  targetList: AssociatedTextCandidate[],
  claimRegistry: Map<string, string>,
  adjacentBlock: DocxFidelityParagraphBlock,
  relation: 'following-block' | 'preceding-block',
  ownerKey: string,
): void {
  if (targetList.length > 0) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
  claimEvidencePath(claimRegistry, adjacentBlock.sourcePath, ownerKey);
  targetList.push(makeParagraphCandidate(adjacentBlock, relation));
}

function attachAdjacentCandidate(
  occ: AssociatedMediaOccurrence,
  adjacentBlock: DocxFidelityParagraphBlock,
  detected: CaptionCreditDetection,
  relation: 'following-block' | 'preceding-block',
  ownerKey: string,
  claims: EvidenceClaimRegistry,
): boolean {
  if (detected.isCaption) {
    attachExclusiveAdjacentKind(occ.captions, claims.captions, adjacentBlock, relation, ownerKey);
  }
  if (detected.isCredit) {
    attachExclusiveAdjacentKind(occ.credits, claims.credits, adjacentBlock, relation, ownerKey);
  }
  return detected.isCaption;
}

function assertNoForwardSandwichConflict(
  blockIndex: number,
  nextDetect: CaptionCreditDetection,
  blocks: readonly DocxFidelityBlock[],
  mediaBlockIds: ReadonlySet<string>,
): void {
  if (!isMediaBearingBlock(blocks[blockIndex + 2], mediaBlockIds)) return;
  if (nextDetect.isCaption && !hasOwnCaption(blockIndex + 2, blocks, mediaBlockIds)) {
    throw new Error('AMBIGUOUS_MEDIA_PAIRING');
  }
  if (isCreditOnly(nextDetect) && !hasOwnCredit(blockIndex + 2, blocks, mediaBlockIds)) {
    throw new Error('AMBIGUOUS_MEDIA_PAIRING');
  }
}

function pairFollowingBlock(
  occ: AssociatedMediaOccurrence,
  blockIndex: number,
  nextBlock: DocxFidelityBlock | undefined,
  nextDetect: CaptionCreditDetection,
  ownerKey: string,
  ctx: PairingContext,
): boolean {
  const { blocks, placementIndex, claims } = ctx;
  if (!isPlainTextParagraph(nextBlock, placementIndex.mediaBlockIds)) return false;
  if (!hasAnyDetection(nextDetect)) return false;
  assertNoForwardSandwichConflict(blockIndex, nextDetect, blocks, placementIndex.mediaBlockIds);
  return attachAdjacentCandidate(occ, nextBlock, nextDetect, 'following-block', ownerKey, claims);
}

function isMediaBlockMissingCaptionAndCredit(
  blockIndex: number,
  blocks: readonly DocxFidelityBlock[],
  mediaBlockIds: ReadonlySet<string>,
): boolean {
  if (!isMediaBearingBlock(blocks[blockIndex], mediaBlockIds)) return false;
  if (hasOwnCaption(blockIndex, blocks, mediaBlockIds)) return false;
  return !hasOwnCredit(blockIndex, blocks, mediaBlockIds);
}

function pairAfterCaptionCredit(
  occ: AssociatedMediaOccurrence,
  blockIndex: number,
  ownerKey: string,
  ctx: PairingContext,
): void {
  if (occ.credits.length > 0) return;
  const { blocks, placementIndex, claims } = ctx;
  const creditCandidate = blocks[blockIndex + 2];
  if (!isPlainTextParagraph(creditCandidate, placementIndex.mediaBlockIds)) return;
  if (!isCreditOnly(detectCaptionOrCredit(creditCandidate))) return;
  if (isMediaBlockMissingCaptionAndCredit(blockIndex + 3, blocks, placementIndex.mediaBlockIds)) {
    throw new Error('AMBIGUOUS_MEDIA_PAIRING');
  }
  claimEvidencePath(claims.credits, creditCandidate.sourcePath, ownerKey);
  occ.credits.push(makeParagraphCandidate(creditCandidate, 'after-caption-block'));
}

function isCreditAfterEarlierCaption(
  blockIndex: number,
  prevDetect: CaptionCreditDetection,
  blocks: readonly DocxFidelityBlock[],
  mediaBlockIds: ReadonlySet<string>,
): boolean {
  if (!isCreditOnly(prevDetect)) return false;
  if (!detectPlainParagraph(blocks[blockIndex - 2], mediaBlockIds).isCaption) return false;
  return isMediaBearingBlock(blocks[blockIndex - 3], mediaBlockIds);
}

function assertDirectBackwardSandwich(
  occ: AssociatedMediaOccurrence,
  prevDetect: CaptionCreditDetection,
): void {
  if (prevDetect.isCaption && occ.captions.length === 0) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
  if (isCreditOnly(prevDetect) && occ.credits.length === 0) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
}

function assertNoBackwardSandwichConflict(
  occ: AssociatedMediaOccurrence,
  prevDetect: CaptionCreditDetection,
  directlySandwiched: boolean,
  prevIsAfterEarlierCaption: boolean,
): void {
  if (directlySandwiched) assertDirectBackwardSandwich(occ, prevDetect);
  if (!prevIsAfterEarlierCaption) return;
  if (occ.captions.length === 0 && occ.credits.length === 0) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
}

function pairPrecedingBlock(
  occ: AssociatedMediaOccurrence,
  blockIndex: number,
  prevBlock: DocxFidelityBlock | undefined,
  prevDetect: CaptionCreditDetection,
  ownerKey: string,
  ctx: PairingContext,
): void {
  const { blocks, placementIndex, claims } = ctx;
  if (!isPlainTextParagraph(prevBlock, placementIndex.mediaBlockIds)) return;
  if (!hasAnyDetection(prevDetect)) return;
  const directlySandwiched = isMediaBearingBlock(blocks[blockIndex - 2], placementIndex.mediaBlockIds);
  const afterEarlierCaption = isCreditAfterEarlierCaption(
    blockIndex,
    prevDetect,
    blocks,
    placementIndex.mediaBlockIds,
  );
  if (directlySandwiched || afterEarlierCaption) {
    assertNoBackwardSandwichConflict(occ, prevDetect, directlySandwiched, afterEarlierCaption);
    return;
  }
  attachAdjacentCandidate(occ, prevBlock, prevDetect, 'preceding-block', ownerKey, claims);
}

function assertMultiImageParagraphUnambiguous(
  selfDetect: CaptionCreditDetection,
  prevDetect: CaptionCreditDetection,
  nextDetect: CaptionCreditDetection,
): void {
  if (hasAnyDetection(selfDetect)) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
  if (hasAnyDetection(prevDetect)) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
  if (hasAnyDetection(nextDetect)) throw new Error('AMBIGUOUS_MEDIA_PAIRING');
}

function resolveParagraphBlock(
  occ: AssociatedMediaOccurrence,
  ctx: PairingContext,
): { blockIndex: number; block: DocxFidelityParagraphBlock } {
  const blockIndex = ctx.blockIndex.blockIndexById.get(occ.sourceBlockId);
  if (blockIndex === undefined) throw new Error('MEDIA_NOT_AVAILABLE');
  const block = ctx.blocks[blockIndex];
  if (!block || block.kind !== 'paragraph') throw new Error('MEDIA_NOT_AVAILABLE');
  return { blockIndex, block };
}

function pairSingleParagraphOccurrence(
  occ: AssociatedMediaOccurrence,
  digest: string,
  ctx: PairingContext,
): void {
  const { blockIndex, block } = resolveParagraphBlock(occ, ctx);
  const selfDetect = detectCaptionOrCredit(block);
  const prevBlock = ctx.blocks[blockIndex - 1];
  const nextBlock = ctx.blocks[blockIndex + 1];
  const prevDetect = detectPlainParagraph(prevBlock, ctx.placementIndex.mediaBlockIds);
  const nextDetect = detectPlainParagraph(nextBlock, ctx.placementIndex.mediaBlockIds);

  if (getBlockMediaCount(block, ctx.placementIndex.occurrencesPerBlock, occ.sourceBlockId) > 1) {
    assertMultiImageParagraphUnambiguous(selfDetect, prevDetect, nextDetect);
    return;
  }

  const ownerKey = makeOwnerKey(digest, occ);
  attachSameBlockCandidates(occ, block, selfDetect, ownerKey, ctx.claims);
  const pairedFollowingCaption = pairFollowingBlock(occ, blockIndex, nextBlock, nextDetect, ownerKey, ctx);
  if (pairedFollowingCaption) pairAfterCaptionCredit(occ, blockIndex, ownerKey, ctx);
  pairPrecedingBlock(occ, blockIndex, prevBlock, prevDetect, ownerKey, ctx);

  if (occ.captions.length > MAX_CANDIDATES_PER_OCCURRENCE || occ.credits.length > MAX_CANDIDATES_PER_OCCURRENCE) {
    throw new Error('MEDIA_EXPORT_TOO_LARGE');
  }
}

function compareTextCandidates(a: AssociatedTextCandidate, b: AssociatedTextCandidate): number {
  const orderDiff = a.sourceOrder - b.sourceOrder;
  if (orderDiff !== 0) return orderDiff;
  const pathDiff = a.evidencePath.localeCompare(b.evidencePath);
  if (pathDiff !== 0) return pathDiff;
  const relDiff = a.relation.localeCompare(b.relation);
  if (relDiff !== 0) return relDiff;
  return a.text.localeCompare(b.text);
}

export function pairParagraphOccurrencesAndSort(
  occurrences: readonly AssociatedMediaOccurrence[],
  digest: string,
  ctx: PairingContext,
): void {
  for (const occ of occurrences) {
    if (occ.scope === 'paragraph') pairSingleParagraphOccurrence(occ, digest, ctx);
  }
  for (const occ of occurrences) {
    occ.captions.sort(compareTextCandidates);
    occ.credits.sort(compareTextCandidates);
  }
}
