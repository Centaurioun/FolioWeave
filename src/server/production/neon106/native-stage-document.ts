import { stampNativeStoryAnchors } from '../../../../packages/idml-core/src/composer/native-story-anchors.ts';
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  SUPPORTED_NON_FONT_LINK_EXTENSIONS,
  type NativeFontReconciliationEntry,
  type NativeStoryTargetCheck,
  type UploadedFileRecord,
} from '../../../../packages/contracts/src/index.ts';
import { verifyAndHashRegularFile, type AppleEventScriptRunner } from '../../../../packages/native-bridge/src/appleevent-runner.ts';
import { inspectComposedNativeDocument } from '../../../../packages/native-bridge/src/r12/document-lineage-observation.ts';
import type { NativeComposedInspectionReport } from '../../../../packages/native-bridge/src/r12/native-verification-contracts.ts';
import { applySelectiveStoryRevision } from '../../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import { extractRetouchedParagraphsFromNativeStory } from '../../editorial-reconciliation.ts';
import { LocalArtifactStore } from '../../artifact-store.ts';
import { nativeImageFrameAnchors } from '../../native-image-selection.ts';
import { IssueError } from '../issue.ts';
import { assertRevisionProjection, editableRevisionText, verifyRevisionStructures, type RevisionArticles } from '../revision-native-structures.ts';
import type { RetouchEditRecord } from './retouched-layout-helpers.ts';
import type { NativeStageContext } from './native-stage-executor.ts';
import type { NativeImageQcRecordSchema } from './native-run-stages.ts';

const OpenTargetDocumentReplySchema = z.object({
  ok: z.literal(true),
  operation: z.literal('open-target-document').optional(),
  documentId: z.union([
    z.string().min(1),
    z.number().int().nonnegative().transform((n) => String(n)),
  ]),
  filePath: z.string().nullable().optional(),
});

export interface TargetDocumentHandle {
  readonly nativeDocumentId: string;
  readonly filePath: string | null;
  readonly storyAnchors?: ReadonlyMap<string, string>;
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function assertPathContained(canonicalRoot: string, canonicalTarget: string): void {
  const rel = path.relative(canonicalRoot, canonicalTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new IssueError('NATIVE_DOCUMENT_PATH_OUTSIDE_RUN_DIR');
  }
}

export async function resolveContainedRunDocumentPath(
  runDir: string,
  rawPath: string,
): Promise<string> {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || /[\u0000-\u001f\u007f]/.test(rawPath)) {
    throw new IssueError('NATIVE_DOCUMENT_PATH_OUTSIDE_RUN_DIR');
  }
  const canonicalRunDir = await realpath(runDir);
  const candidate = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(canonicalRunDir, rawPath);
  assertPathContained(canonicalRunDir, candidate);
  let statInfo: Awaited<ReturnType<typeof lstat>>;
  try {
    statInfo = await lstat(candidate);
  } catch {
    throw new IssueError('NATIVE_DOCUMENT_PATH_OUTSIDE_RUN_DIR');
  }
  if (statInfo.isSymbolicLink() || !statInfo.isFile()) {
    throw new IssueError('NATIVE_DOCUMENT_PATH_OUTSIDE_RUN_DIR');
  }
  const checked = await verifyAndHashRegularFile(candidate);
  assertPathContained(canonicalRunDir, checked.canonicalPath);
  return checked.canonicalPath;
}

async function writeImmutableReadOnlyCopy(
  destPath: string,
  bytes: Buffer,
  expectedSha256: string,
): Promise<string> {
  try {
    const handle = await open(
      destPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
      0o400,
    );
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const existing = await verifyAndHashRegularFile(destPath);
    if (existing.sha256 !== expectedSha256) {
      throw new IssueError('SOURCE_FILE_PROTECTION_HASH_MISMATCH');
    }
    return existing.canonicalPath;
  }
  const verified = await verifyAndHashRegularFile(destPath);
  if (verified.sha256 !== expectedSha256) {
    throw new IssueError('SOURCE_FILE_PROTECTION_HASH_MISMATCH');
  }
  return verified.canonicalPath;
}

function addProtectedPathIfNotDestination(
  protectedPaths: Set<string>,
  candidatePath: string,
  resolvedDest: string,
): void {
  if (path.resolve(candidatePath) !== resolvedDest) {
    protectedPaths.add(candidatePath);
  }
}

async function materializeProtectedArticleSource(
  ctx: NativeStageContext,
  articleId: string,
  protectedDir: string,
): Promise<string | null> {
  const article = ctx.repo.getArticle(articleId);
  const file = article ? ctx.repo.getFile(article.sourceFileId) : undefined;
  const bytes = file ? ctx.repo.getFileBuffer(file.fileId) : undefined;
  if (!file || !bytes) return null;
  const digest = sha256Hex(bytes);
  if (digest !== file.sha256) {
    throw new IssueError('SOURCE_FILE_PROTECTION_HASH_MISMATCH');
  }
  const docxCopyPath = path.join(protectedDir, `source-${digest.slice(0, 16)}.docx`);
  return writeImmutableReadOnlyCopy(docxCopyPath, bytes, digest);
}

async function collectProtectedArticleSources(
  ctx: NativeStageContext,
  protectedDir: string,
  resolvedDest: string,
  protectedPaths: Set<string>,
): Promise<void> {
  for (const item of ctx.plan.articles) {
    const canonicalDocx = await materializeProtectedArticleSource(ctx, item.articleId, protectedDir);
    if (canonicalDocx) {
      addProtectedPathIfNotDestination(protectedPaths, canonicalDocx, resolvedDest);
    }
  }
}

async function collectProtectedComposedSource(
  ctx: NativeStageContext,
  canonicalRunDir: string,
  protectedDir: string,
  resolvedDest: string,
  protectedPaths: Set<string>,
): Promise<void> {
  const composedWorking = ctx.ledger.stages.native_compose?.workingDocumentPath;
  if (composedWorking) {
    const canonicalComposed = await resolveContainedRunDocumentPath(canonicalRunDir, composedWorking);
    addProtectedPathIfNotDestination(protectedPaths, canonicalComposed, resolvedDest);
    return;
  }
  if (!('derivativeArtifactId' in ctx.composition) || !ctx.composition.derivativeArtifactId) return;
  const reader = await LocalArtifactStore.openProductionReader(path.join(ctx.root, 'artifacts-v1'));
  const composedBytes = await reader.read(ctx.composition.derivativeArtifactId);
  const composedSha = sha256Hex(composedBytes);
  if (composedSha !== ctx.composition.derivativeSha256) {
    throw new IssueError('COMPOSITION_DERIVATIVE_CORRUPT');
  }
  const composedCopy = path.join(protectedDir, `composed-${composedSha.slice(0, 16)}.idml`);
  const canonicalComposed = await writeImmutableReadOnlyCopy(composedCopy, composedBytes, composedSha);
  addProtectedPathIfNotDestination(protectedPaths, canonicalComposed, resolvedDest);
}

async function collectProtectedPriorDerivatives(
  ctx: NativeStageContext,
  canonicalRunDir: string,
  targetFilePath: string | null,
  resolvedDest: string,
  protectedPaths: Set<string>,
): Promise<void> {
  const candidates = [ctx.ledger.stages.native_proof_render?.derivativeInddPath, targetFilePath];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const canonicalCandidate = await resolveContainedRunDocumentPath(canonicalRunDir, candidate);
    addProtectedPathIfNotDestination(protectedPaths, canonicalCandidate, resolvedDest);
  }
}

export async function collectCanonicalSourceFilesToProtect(
  ctx: NativeStageContext,
  destinationInddPath: string,
  targetFilePath: string | null,
): Promise<string[]> {
  const canonicalRunDir = await realpath(ctx.runDir);
  const resolvedDest = path.resolve(destinationInddPath);
  const protectedDir = path.join(canonicalRunDir, 'protected-sources');
  await mkdir(protectedDir, { recursive: true, mode: 0o700 });
  const protectedPaths = new Set<string>();

  await collectProtectedArticleSources(ctx, protectedDir, resolvedDest, protectedPaths);
  await collectProtectedComposedSource(ctx, canonicalRunDir, protectedDir, resolvedDest, protectedPaths);
  await collectProtectedPriorDerivatives(ctx, canonicalRunDir, targetFilePath, resolvedDest, protectedPaths);

  if (protectedPaths.size === 0) {
    throw new IssueError('SOURCE_FILES_TO_PROTECT_REQUIRED');
  }
  return [...protectedPaths];
}

async function ensureMaterializedDerivativeIdml(
  bytes: Buffer,
  runDir: string,
  expectedSha256: string,
  storyIds: readonly string[],
  imageAnchors: ReadonlyMap<string, string>,
): Promise<{ filePath: string; storyAnchors: ReadonlyMap<string, string> }> {
  if (sha256Hex(bytes) !== expectedSha256) {
    throw new IssueError('COMPOSITION_DERIVATIVE_CORRUPT');
  }
  const anchored = await stampNativeStoryAnchors(bytes, storyIds, imageAnchors);
  const workingSha256 = sha256Hex(anchored.bytes);
  const destPath = path.join(runDir, `composed-${workingSha256.slice(0, 12)}.idml`);
  try {
    const handle = await open(
      destPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
      0o400,
    );
    try {
      await handle.writeFile(anchored.bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const existingStat = await verifyAndHashRegularFile(destPath);
    if (existingStat.sha256 !== workingSha256) {
      throw new IssueError('COMPOSITION_DERIVATIVE_CORRUPT');
    }
  }
  const verified = await verifyAndHashRegularFile(destPath);
  if (verified.sha256 !== workingSha256) {
    throw new IssueError('COMPOSITION_DERIVATIVE_CORRUPT');
  }
  return { filePath: verified.canonicalPath, storyAnchors: anchored.anchors };
}

async function openTargetDocumentInNativeHost(params: {
  runDir: string;
  runner: AppleEventScriptRunner;
  filePath: string;
  allowUnsaved: boolean;
  stepName: string;
}): Promise<TargetDocumentHandle> {
  const dispatch = await params.runner({
    runDir: params.runDir,
    stepName: params.stepName,
    params: {
      operation: 'open-target-document',
      filePath: params.filePath,
      allowedFolder: params.runDir,
      allowUnsaved: params.allowUnsaved,
    },
    // IDML conversion can outlast 30 seconds on a busy host.
    timeoutMs: 60_000,
  });
  const parsed = OpenTargetDocumentReplySchema.safeParse(dispatch.parsedResult);
  if (!parsed.success) {
    throw new IssueError('NATIVE_TARGET_DOCUMENT_OPEN_FAILED');
  }
  return {
    nativeDocumentId: parsed.data.documentId,
    filePath: parsed.data.filePath ?? params.filePath,
  };
}

async function readNativeComposeInput(ctx: NativeStageContext): Promise<Buffer> {
  if (ctx.composition.inputKind === 'bound-template') {
    const bytes = ctx.repo.getFileBuffer(ctx.composition.idmlSourceFileId);
    if (!bytes) throw new IssueError('NATIVE_WORD_LAYOUT_SOURCE_CHANGED');
    return bytes;
  }
  if (!ctx.composition.derivativeArtifactId) throw new IssueError('COMPOSITION_DERIVATIVE_MISSING');
  const reader = await LocalArtifactStore.openProductionReader(path.join(ctx.root, 'artifacts-v1'));
  return reader.read(ctx.composition.derivativeArtifactId);
}

export async function resolveOrOpenComposeTargetDocument(
  ctx: NativeStageContext,
  storyIds: readonly string[],
): Promise<TargetDocumentHandle> {
  if (ctx.options.nativeDocumentId !== undefined) {
    const filePath =
      ctx.options.nativeDocumentPath !== undefined
        ? ctx.options.nativeDocumentPath
        : (ctx.ledger.stages.native_compose?.workingDocumentPath ?? null);
    if (filePath) {
      const canonicalPath = await resolveContainedRunDocumentPath(ctx.runDir, filePath);
      return { nativeDocumentId: String(ctx.options.nativeDocumentId), filePath: canonicalPath };
    }
    return {
      nativeDocumentId: String(ctx.options.nativeDocumentId),
      filePath: null,
    };
  }
  const bytes = await readNativeComposeInput(ctx);
  const { filePath, storyAnchors } = await ensureMaterializedDerivativeIdml(
    bytes, ctx.runDir, ctx.composition.derivativeSha256, storyIds,
    nativeImageFrameAnchors(ctx.repo, ctx.plan, ctx.composition.idmlSourceFileId),
  );
  const target = await openTargetDocumentInNativeHost({
    runDir: ctx.runDir,
    runner: ctx.runner,
    filePath,
    allowUnsaved: true,
    stepName: 'open-composed-idml',
  });
  return { ...target, storyAnchors };
}

export async function resolveTargetDocumentForStage(
  ctx: NativeStageContext,
): Promise<TargetDocumentHandle> {
  const prevProof = ctx.ledger.stages.native_proof_render;
  const prevCompose = ctx.ledger.stages.native_compose;
  const docId = ctx.options.nativeDocumentId ?? prevProof?.documentId ?? prevCompose?.documentId;
  const docPath =
    ctx.options.nativeDocumentPath !== undefined
      ? ctx.options.nativeDocumentPath
      : (prevProof?.derivativeInddPath ?? prevCompose?.workingDocumentPath ?? null);
  if (docId !== undefined && docId !== null && String(docId).trim().length > 0) {
    if (docPath) {
      const canonicalPath = await resolveContainedRunDocumentPath(ctx.runDir, docPath);
      return { nativeDocumentId: String(docId), filePath: canonicalPath };
    }
    return { nativeDocumentId: String(docId), filePath: null };
  }
  if (docPath) {
    const canonicalPath = await resolveContainedRunDocumentPath(ctx.runDir, docPath);
    return openTargetDocumentInNativeHost({
      runDir: ctx.runDir,
      runner: ctx.runner,
      filePath: canonicalPath,
      allowUnsaved: true,
      stepName: 'open-resumed-native-document',
    });
  }
  throw new IssueError('NATIVE_TARGET_DOCUMENT_REQUIRED');
}

function classifyFontReconciliationStatus(
  font: NativeComposedInspectionReport['fonts'][number],
): {
  documentStatus: NativeFontReconciliationEntry['documentStatus'];
  reconciliationStatus: NativeFontReconciliationEntry['reconciliationStatus'];
  inCharacterRangeFonts: boolean;
} {
  const unavailable = font.rangeUse?.unavailable ?? 0;
  const installed = font.rangeUse?.installed ?? 0;
  if (font.status !== 'installed') {
    const substituted = /substitut/i.test(font.rawStatus ?? '');
    return {
      documentStatus: substituted ? 'substituted' : 'missing',
      reconciliationStatus: 'missing-from-system',
      inCharacterRangeFonts: false,
    };
  }
  if (unavailable > 0) {
    return {
      documentStatus: 'installed',
      reconciliationStatus: 'character-range-mismatch',
      inCharacterRangeFonts: false,
    };
  }
  if (font.rangeUse && installed === 0) {
    return {
      documentStatus: 'installed',
      reconciliationStatus: 'document-list-only',
      inCharacterRangeFonts: false,
    };
  }
  return {
    documentStatus: 'installed',
    reconciliationStatus: 'verified-installed',
    inCharacterRangeFonts: true,
  };
}

function buildFontReconciliationEntries(
  report: NativeComposedInspectionReport,
): NativeFontReconciliationEntry[] {
  if (report.fontReconciliation?.length) {
    return [...report.fontReconciliation];
  }
  const entries: NativeFontReconciliationEntry[] = report.fonts.map((font) => {
    const fullName = font.name ?? font.postScriptName ?? font.fontFamily ?? 'unknown-font';
    const fontFamily = font.fontFamily ?? fullName;
    const classified = classifyFontReconciliationStatus(font);
    return {
      fontFamily,
      fullName,
      inDocumentFontList: true,
      inCharacterRangeFonts: classified.inCharacterRangeFonts,
      documentStatus: classified.documentStatus,
      reconciliationStatus: classified.reconciliationStatus,
      affectedStoryIds: [],
    };
  });
  const known = new Set(entries.map((entry) => entry.fullName.toLowerCase()));
  for (const missingFont of report.preflightSummary.missingFonts) {
    if (known.has(missingFont.toLowerCase())) continue;
    entries.push({
      fontFamily: missingFont,
      fullName: missingFont,
      inDocumentFontList: false,
      inCharacterRangeFonts: false,
      documentStatus: 'missing',
      reconciliationStatus: 'missing-from-system',
      affectedStoryIds: [],
    });
  }
  return entries;
}

function isPlannedRaster(file: UploadedFileRecord | undefined, ext: string): boolean {
  return file?.mimeType === 'image/jpeg' || file?.mimeType === 'image/png' ||
    ['jpg', 'jpeg', 'png', 'tif', 'tiff', 'psd'].includes(ext);
}

function matchesPlannedImage(
  file: UploadedFileRecord | undefined, bytes: Buffer | undefined, projectId: string, sourceSha256: string,
): boolean {
  if (!file || !bytes) return false;
  return file.projectId === projectId && file.sha256 === sourceSha256 && sha256Hex(bytes) === sourceSha256;
}

function inspectPlannedImageLinks(ctx: NativeStageContext) {
  const planned = ctx.plan.plannedImages ?? [];
  const supportedExts = new Set<string>(SUPPORTED_NON_FONT_LINK_EXTENSIONS);
  const warnings: string[] = [];
  let brokenLinks = 0, plannedRasters = 0;
  for (const image of planned) {
    const file = ctx.repo.getFile(image.fileId);
    const ext = file ? path.extname(file.sanitizedName).slice(1).toLowerCase() : '';
    if (isPlannedRaster(file, ext)) plannedRasters++;
    const bytes = ctx.repo.getFileBuffer(image.fileId);
    if (!matchesPlannedImage(file, bytes, ctx.plan.projectId, image.sourceSha256)) {
      brokenLinks += 1;
      warnings.push(`MISSING_LINK:${image.fileId}`);
    } else if (ext && !supportedExts.has(ext)) {
      warnings.push(`UNSUPPORTED_EXTENSION:${ext}`);
    }
  }
  return { totalImages: planned.length, plannedRasters, brokenLinks, warnings };
}

function measureGraphicPpiWarnings(
  report: NativeComposedInspectionReport,
  minimumPpi: number,
): { belowMinimumPpi: number; measuredRasters:number; warnings: string[] } {
  const measurements = report.graphicMeasurements ?? [];
  const warnings: string[] = [];
  const pages = new Map(report.pages.map(page => [page.id, page.index + 1]));
  let belowMinimumPpi = 0, measuredRasters = 0;
  for (const graphic of measurements) {
    if (!graphic.effectivePpi) {
      const code = graphic.mediaKind === 'placed-artwork' ? 'ARTWORK_INTERNAL_PPI_UNVERIFIED' : 'UNMEASURED_EFFECTIVE_PPI';
      warnings.push(code + ':page=' + (pages.get(graphic.pageId ?? '') ?? 'unknown'));
      continue;
    }
    if (graphic.mediaKind !== 'placed-artwork') measuredRasters++;
    const minEffective = Math.min(graphic.effectivePpi[0], graphic.effectivePpi[1]);
    if (minEffective < minimumPpi) {
      belowMinimumPpi += 1;
      warnings.push(`BELOW_MINIMUM_PPI:${Math.round(minEffective)}<${minimumPpi}`);
    }
  }
  return { belowMinimumPpi, measuredRasters, warnings };
}

export async function evaluateNativeImageAndLinkQc(
  ctx: NativeStageContext,
  targetDoc: TargetDocumentHandle,
  minimumPpi: number,
  allowDraftFontWarnings = false,
  options: { fixedPagePlacements?: number; reopened?: boolean } = {},
): Promise<{
  status: 'completed' | 'failed';
  fontReconciliation: NativeFontReconciliationEntry[];
  imageQc: z.infer<typeof NativeImageQcRecordSchema>;
  errorCode?: string;
  reason?: string;
}> {
  const nativeReport = await inspectComposedNativeDocument({
    runDir: ctx.runDir,
    stepName: 'native-image-qc-inspect',
    targetDocument: targetDoc,
    allowUnsaved: !options.reopened,
    includeStoryContents: false,
    runner: ctx.runner,
  });
  const { document } = nativeReport;
  if (options.reopened && (!document.saved || document.modified || document.id !== targetDoc.nativeDocumentId ||
      !targetDoc.filePath || document.fullName !== targetDoc.filePath)) {
    throw new IssueError('NATIVE_TARGET_DOCUMENT_CHANGED');
  }
  const fontReconciliation = buildFontReconciliationEntries(nativeReport);
  const localLinks = inspectPlannedImageLinks(ctx);
  const ppiCheck = measureGraphicPpiWarnings(nativeReport, minimumPpi);
  const summary = nativeReport.linkSummary;
  const nativeMissing = (summary?.missing ?? 0) + (summary?.modified ?? 0) + (summary?.roots?.unresolved ?? 0);
  const outsideRootLinks = summary?.roots?.outside ?? 0;
  const brokenLinks = localLinks.brokenLinks + nativeMissing;
  const warnings = [...localLinks.warnings, ...ppiCheck.warnings];

  // Unsaved layouts have no native link root. Once reopened, every external
  // placement, including each reuse of a fixed PDF, must resolve inside Links.
  const expected = localLinks.totalImages + (options.fixedPagePlacements ?? 0);
  const missingNativeInventory = !summary || summary.normal < expected || summary.unknown > 0 ||
    summary.total !== summary.normal + summary.embedded + summary.missing + summary.modified + summary.unknown ||
    (options.reopened && (summary.total !== expected || summary.roots?.inside !== expected));
  // A placed PDF or vector may not expose a raster resolution. Only require
  // measured raster evidence for the planned raster placements.
  const measured = ppiCheck.measuredRasters;
  const missingRasterEvidence = measured < localLinks.plannedRasters;
  if (missingRasterEvidence) warnings.push('NATIVE_RASTER_PPI_UNAVAILABLE');
  if (missingNativeInventory) {
    warnings.push('NATIVE_LINK_INVENTORY_UNAVAILABLE');
  }
  if (nativeMissing > 0) warnings.push(`NATIVE_BROKEN_OR_MODIFIED_LINKS:${nativeMissing}`);
  if (outsideRootLinks > 0) warnings.push(`OUTSIDE_ROOT_LINKS:${outsideRootLinks}`);

  const unverifiedFonts = fontReconciliation.filter((f) => f.reconciliationStatus !== 'verified-installed');
  const hasFontFailure =
    nativeReport.preflightSummary.hasMissingFonts ||
    nativeReport.preflightSummary.missingFonts.length > 0 ||
    unverifiedFonts.length > 0;
  if (hasFontFailure) {
    const labels = unverifiedFonts.slice(0,6).map(f => f.fullName).join(',') || 'missing';
    warnings.unshift(('UNVERIFIED_FONTS:' + labels).slice(0,256));
    const reasons = new Map<string,number>();
    for (const font of unverifiedFonts) {
      const key = font.reconciliationStatus;
      reasons.set(key,(reasons.get(key) ?? 0) + 1);
    }
    warnings.splice(1,0,...Array.from(reasons, ([key,count]) => 'FONT_STATUS:' + key + ':' + count));
  }

  const fontFailureBlocksDraft = hasFontFailure && !allowDraftFontWarnings;
  const failed = [brokenLinks, outsideRootLinks, ppiCheck.belowMinimumPpi].some(n => n > 0) || fontFailureBlocksDraft || missingNativeInventory || missingRasterEvidence;
  const errorCode = failed
    ? (fontFailureBlocksDraft ? 'NATIVE_FONT_VERIFICATION_FAILED' : 'NATIVE_IMAGE_QC_FAILED')
    : undefined;
  const reason = failed ? warnings.slice(0, 4).join('; ') : undefined;

  return {
    status: failed ? 'failed' : 'completed',
    fontReconciliation,
    imageQc: {
      totalImages: summary?.total ?? 0,
      minimumPpi,
      belowMinimumPpi: ppiCheck.belowMinimumPpi,
      brokenLinks,
      outsideRootLinks,
      supportedExtensions: [...SUPPORTED_NON_FONT_LINK_EXTENSIONS],
      warnings: warnings.slice(0, 128),
    },
    ...(errorCode ? { errorCode } : {}),
    ...(reason ? { reason: reason.slice(0, 256) } : {}),
  };
}

function groupEditsByPosition(edits: readonly RetouchEditRecord[]): Map<number, RetouchEditRecord[]> {
  const grouped = new Map<number, RetouchEditRecord[]>();
  for (const edit of edits) {
    const existing = grouped.get(edit.position) ?? [];
    existing.push(edit);
    grouped.set(edit.position, existing);
  }
  for (const rows of grouped.values()) {
    rows.sort((a, b) => a.paragraph - b.paragraph);
  }
  return grouped;
}

interface RevisionTarget {
  index: number;
  storyId: string;
  expected: readonly string[];
  edits: readonly RetouchEditRecord[];
}

function hasVisibleStoryContainer(
  report: NativeComposedInspectionReport,
  story: NativeComposedInspectionReport['stories'][number],
): boolean {
  return report.textFrames.some(frame =>
    frame.storyId === story.id && frame.visible === true && frame.pageId && story.containerFrameIds.includes(frame.id));
}

function readRevisionStory(report: NativeComposedInspectionReport, storyId: string) {
  const matches = report.stories.filter(story => story.id === storyId);
  const story = matches[0];
  if (matches.length !== 1 || story.context !== 'document-active') {
    throw new IssueError('NATIVE_REVISION_TARGET_STORY_MISSING');
  }
  if (!hasVisibleStoryContainer(report, story)) throw new IssueError('NATIVE_REVISION_TARGET_STORY_MISSING');
  try {
    return { story, texts: extractRetouchedParagraphsFromNativeStory(story).map(p => p.text) };
  } catch {
    throw new IssueError('NATIVE_REVISION_LIVE_TEXT_MISMATCH');
  }
}

function prepareParagraphReplacement(edit: RetouchEditRecord, expected: readonly string[], seen: Set<number>) {
  const paragraphIndex = edit.paragraph - 1;
  if (edit.fromParagraph !== undefined) throw new IssueError('NATIVE_REVISION_UNSUPPORTED_EDIT');
  const { previousText, revisedText } = edit;
  if (!editableRevisionText(previousText) || !editableRevisionText(revisedText)) {
    throw new IssueError('NATIVE_REVISION_UNSUPPORTED_EDIT');
  }
  if (expected[paragraphIndex] !== revisedText || seen.has(paragraphIndex)) {
    throw new IssueError('NATIVE_REVISION_UNSUPPORTED_EDIT');
  }
  seen.add(paragraphIndex);
  return { paragraphIndex, expectedCurrentText: previousText, replacementText: revisedText };
}

function paragraphsMatch(texts: readonly string[], expected: readonly string[]) {
  return texts.length === expected.length && texts.every((text, i) => text === expected[i]);
}

function prepareSelectiveEdits(report: NativeComposedInspectionReport, target: RevisionTarget, articles?: RevisionArticles) {
  const { story, texts } = readRevisionStory(report, target.storyId);
  if (texts.length !== target.expected.length) throw new IssueError('NATIVE_REVISION_LIVE_TEXT_MISMATCH');
  assertRevisionProjection(articles?.[target.index].blocks, target.expected);
  const seen = new Set<number>();
  const pending: ReturnType<typeof prepareParagraphReplacement>[] = [];
  for (const edit of target.edits) {
    const replacement = prepareParagraphReplacement(edit, target.expected, seen);
    const { paragraphIndex, expectedCurrentText, replacementText } = replacement;
    // Composition may already have placed this exact revised paragraph.
    if (texts[paragraphIndex] === replacementText) continue;
    if (texts[paragraphIndex] !== expectedCurrentText) throw new IssueError('NATIVE_REVISION_LIVE_TEXT_MISMATCH');
    pending.push(replacement);
    texts[paragraphIndex] = replacementText;
  }
  // Check untouched paragraphs, including the editor's preserved retouches.
  if (!paragraphsMatch(texts, target.expected)) throw new IssueError('NATIVE_REVISION_LIVE_TEXT_MISMATCH');
  return { index: target.index, storyId: story.id, expectedParagraphCount: texts.length, edits: pending };
}

async function inspectRevisionDocument(
  ctx: NativeStageContext,
  targetDoc: TargetDocumentHandle,
  stepName: 'three-way-pre-inspect' | 'three-way-post-inspect',
  editedBlocks = 0,
) {
  // JSX rejects modified documents in strict mode. Our edits remain pending until proof save.
  const allowModified = stepName === 'three-way-post-inspect' && editedBlocks > 0;
  const report = await inspectComposedNativeDocument({
    runDir: ctx.runDir, stepName, targetDocument: targetDoc, allowUnsaved: allowModified,
    includeStoryContents: true, runner: ctx.runner,
  });
  const { document } = report;
  if (document.id !== targetDoc.nativeDocumentId || document.filePath !== targetDoc.filePath ||
      !document.saved || (!allowModified && document.modified)) {
    throw new IssueError('NATIVE_TARGET_DOCUMENT_CHANGED');
  }
  return report;
}

function verifiedRevisionStoryId(check: NativeStoryTargetCheck | undefined) {
  const active = check?.storyId && check.checkStatus === 'verified-active' && check.isActiveVisible;
  if (!active) throw new IssueError('NATIVE_REVISION_TARGET_STORY_MISSING');
  return check.storyId;
}

function resolveRevisionTargets(
  ctx: NativeStageContext,
  targetDoc: TargetDocumentHandle,
  edits: readonly RetouchEditRecord[],
  expectedByPosition: ReadonlyMap<number, readonly string[]>,
): RevisionTarget[] {
  const articles = [...ctx.plan.articles].sort((a, b) => a.position - b.position);
  const checks = ctx.ledger.stages.native_compose?.storyChecks ?? [];
  const grouped = groupEditsByPosition(edits);
  if (!edits.length || !targetDoc.filePath) throw new IssueError('NATIVE_REVISION_TARGET_STORY_MISSING');
  if (checks.length !== articles.length || [...grouped.keys()].some(position => !expectedByPosition.has(position))) {
    throw new IssueError('NATIVE_REVISION_TARGET_STORY_MISSING');
  }
  const targets = [...expectedByPosition].map(([position, expected]) => {
    const index = articles.findIndex(article => article.position === position);
    return { index, storyId: verifiedRevisionStoryId(checks[index]), expected, edits: grouped.get(position) ?? [] };
  });
  if (new Set(targets.map(t => t.storyId)).size !== targets.length) throw new IssueError('NATIVE_REVISION_TARGET_STORY_MISSING');
  return targets;
}

type PreparedRevision = ReturnType<typeof prepareSelectiveEdits>;

function updatedParagraphsMatch(target: PreparedRevision, indices: readonly number[]) {
  return indices.length === target.edits.length &&
    target.edits.every((edit, i) => edit.paragraphIndex === indices[i]);
}

function verifyRevisionReceipt(
  documentId: string,
  target: PreparedRevision,
  result: Awaited<ReturnType<typeof applySelectiveStoryRevision>>,
) {
  if (result.documentId !== documentId || result.targetStoryId !== target.storyId) {
    throw new IssueError('NATIVE_REVISION_RECEIPT_MISMATCH');
  }
  const expectedPreserved = target.expectedParagraphCount - target.edits.length;
  if (result.paragraphCountAfter !== target.expectedParagraphCount || result.preservedParagraphCount !== expectedPreserved) {
    throw new IssueError('NATIVE_REVISION_RECEIPT_MISMATCH');
  }
  if (!updatedParagraphsMatch(target, result.updatedParagraphIndices)) throw new IssueError('NATIVE_REVISION_RECEIPT_MISMATCH');
  if (result.overflows) throw new IssueError('NATIVE_REVISION_OVERSET');
}

async function applyPreparedRevisions(
  ctx: NativeStageContext,
  targetDoc: TargetDocumentHandle,
  prepared: readonly PreparedRevision[],
) {
  let editedBlocks = 0;
  for (const target of prepared) {
    if (!target.edits.length) continue;
    const result = await applySelectiveStoryRevision({
      runDir: ctx.runDir, targetDocument: targetDoc, allowUnsaved: false, targetStoryId: target.storyId,
      expectedParagraphCount: target.expectedParagraphCount, edits: target.edits, runner: ctx.runner,
    });
    verifyRevisionReceipt(targetDoc.nativeDocumentId, target, result);
    editedBlocks += target.edits.length;
  }
  return editedBlocks;
}

const revisionStyleKeys = ['index', 'styleName', 'fontName', 'pointSize', 'leading'] as const;

function verifyRevisedStories(
  before: NativeComposedInspectionReport,
  after: NativeComposedInspectionReport,
  targets: readonly RevisionTarget[],
) {
  for (const target of targets) {
    const { story, texts } = readRevisionStory(after, target.storyId);
    if (story.overset !== false || !paragraphsMatch(texts, target.expected)) {
      throw new IssueError('NATIVE_REVISION_POST_VERIFY_FAILED');
    }
    const previous = before.stories.find(item => item.id === target.storyId)!;
    const changed = story.paragraphs.some((paragraph, i) =>
      revisionStyleKeys.some(key => paragraph[key] !== previous.paragraphs[i][key]));
    if (changed || previous.uniformTracking !== story.uniformTracking) {
      throw new IssueError('NATIVE_REVISION_FORMAT_CHANGED');
    }
  }
}

export async function executeAllSelectiveRevisions(
  ctx: NativeStageContext,
  targetDoc: TargetDocumentHandle,
  edits: readonly RetouchEditRecord[],
  input: ReadonlyMap<number, readonly string[]> | {
    expectedByPosition: ReadonlyMap<number, readonly string[]>;
    articles: RevisionArticles;
  },
): Promise<number> {
  const { expectedByPosition, articles } = 'expectedByPosition' in input ? input : { expectedByPosition: input, articles: undefined };
  const targets = resolveRevisionTargets(ctx, targetDoc, edits, expectedByPosition);
  if (articles && articles.length !== ctx.plan.articles.length) throw new IssueError('NATIVE_REVISION_UNSUPPORTED_EDIT');
  // Resolve every article before the first write so a bad second target cannot
  // leave an earlier story partially revised.
  const before = await inspectRevisionDocument(ctx, targetDoc, 'three-way-pre-inspect');
  const prepared = targets.map(target => prepareSelectiveEdits(before, target, articles));
  if (articles) {
    await verifyRevisionStructures({
      runDir: ctx.runDir, runner: ctx.runner,
      targetDocument: { nativeDocumentId: targetDoc.nativeDocumentId, filePath: targetDoc.filePath! },
    }, articles, prepared);
  }
  const editedBlocks = await applyPreparedRevisions(ctx, targetDoc, prepared);
  const after = await inspectRevisionDocument(ctx, targetDoc, 'three-way-post-inspect', editedBlocks);
  verifyRevisedStories(before, after, targets);
  return editedBlocks;
}
