import { stampNativeStoryAnchors } from '../../../../packages/idml-core/src/composer/native-story-anchors.ts';
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  SUPPORTED_NON_FONT_LINK_EXTENSIONS,
  type NativeFontReconciliationEntry,
} from '../../../../packages/contracts/src/index.ts';
import { verifyAndHashRegularFile, type AppleEventScriptRunner } from '../../../../packages/native-bridge/src/appleevent-runner.ts';
import { inspectComposedNativeDocument } from '../../../../packages/native-bridge/src/r12/document-lineage-observation.ts';
import type { NativeComposedInspectionReport } from '../../../../packages/native-bridge/src/r12/native-verification-contracts.ts';
import {
  applySelectiveStoryRevision,
  saveAndVerifyReopenInddDerivative,
} from '../../../../packages/native-bridge/src/r14/native-composition-primitives.ts';
import { LocalArtifactStore } from '../../artifact-store.ts';
import { IssueError } from '../issue.ts';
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

async function ensureMaterializedDerivativeIdml(
  root: string,
  runDir: string,
  artifactId: string,
  expectedSha256: string,
  storyIds: readonly string[],
): Promise<{ filePath: string; storyAnchors: ReadonlyMap<string, string> }> {
  const reader = await LocalArtifactStore.openProductionReader(path.join(root, 'artifacts-v1'));
  const bytes = await reader.read(artifactId);
  if (sha256Hex(bytes) !== expectedSha256) {
    throw new IssueError('COMPOSITION_DERIVATIVE_CORRUPT');
  }
  const anchored = await stampNativeStoryAnchors(bytes, storyIds);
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
    timeoutMs: 30_000,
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

function isStrictDescendantPath(canonicalParent: string, canonicalChild: string): boolean {
  const rel = path.relative(canonicalParent, canonicalChild);
  if (rel.length === 0 || rel.startsWith('..')) return false;
  return !path.isAbsolute(rel);
}

async function assertNoSymlinkSegmentsInsideRunDir(
  canonicalRunDir: string,
  candidateAbsolutePath: string,
): Promise<void> {
  if (!isStrictDescendantPath(canonicalRunDir, candidateAbsolutePath)) {
    throw new IssueError('NATIVE_DOCUMENT_PATH_OUTSIDE_RUN_DIR');
  }
  const rel = path.relative(canonicalRunDir, candidateAbsolutePath);
  let cursor = canonicalRunDir;
  for (const segment of rel.split(path.sep)) {
    if (!segment || segment === '.') continue;
    cursor = path.join(cursor, segment);
    const segStat = await lstat(cursor);
    if (segStat.isSymbolicLink()) {
      throw new IssueError('NATIVE_DOCUMENT_PATH_SYMLINK_REJECTED');
    }
  }
}

export async function resolveContainedRunDocumentPath(
  runDir: string,
  candidatePath: string,
): Promise<string> {
  if (typeof candidatePath !== 'string' || candidatePath.trim().length === 0 || candidatePath.includes('\0')) {
    throw new IssueError('NATIVE_DOCUMENT_PATH_INVALID');
  }
  const canonicalRunDir = await realpath(runDir);
  const resolvedCandidate = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(canonicalRunDir, candidatePath);
  let candidateStat;
  try {
    candidateStat = await lstat(resolvedCandidate);
  } catch {
    throw new IssueError('NATIVE_DOCUMENT_PATH_OUTSIDE_RUN_DIR');
  }
  if (candidateStat.isSymbolicLink()) {
    throw new IssueError('NATIVE_DOCUMENT_PATH_SYMLINK_REJECTED');
  }
  if (!candidateStat.isFile()) {
    throw new IssueError('NATIVE_DOCUMENT_PATH_INVALID');
  }
  const canonicalCandidate = await realpath(resolvedCandidate);
  if (!isStrictDescendantPath(canonicalRunDir, canonicalCandidate)) {
    throw new IssueError('NATIVE_DOCUMENT_PATH_OUTSIDE_RUN_DIR');
  }
  await assertNoSymlinkSegmentsInsideRunDir(canonicalRunDir, resolvedCandidate);
  const checked = await verifyAndHashRegularFile(canonicalCandidate);
  return checked.canonicalPath;
}

async function tryVerifyProtectedFile(candidatePath: string | null | undefined): Promise<string | null> {
  if (!candidatePath) return null;
  try {
    const checked = await verifyAndHashRegularFile(candidatePath);
    return checked.canonicalPath;
  } catch {
    return null;
  }
}

function collectArticleSourceBlobPaths(ctx: NativeStageContext, blobsDir: string): string[] {
  return ctx.plan.articles.flatMap((item) => {
    const article = ctx.repo.getArticle(item.articleId);
    return article ? [path.join(blobsDir, `${article.sourceFileId}.blob`)] : [];
  });
}

async function collectVerifiedProtectedPaths(
  candidates: ReadonlyArray<string | null | undefined>,
): Promise<string[]> {
  const resolved = await Promise.all(candidates.map((candidate) => tryVerifyProtectedFile(candidate)));
  const verified = resolved.filter((canonical): canonical is string => canonical !== null);
  return [...new Set(verified)];
}

export async function collectProtectedSourceFiles(
  ctx: NativeStageContext,
  targetDoc: TargetDocumentHandle,
): Promise<string[]> {
  const canonicalRoot = await realpath(ctx.root);
  const blobsDir = path.join(canonicalRoot, 'projects-v1', 'source-bytes');
  const candidates: Array<string | null | undefined> = [
    ctx.ledger.stages.native_compose?.workingDocumentPath,
    ctx.ledger.stages.native_proof_render?.derivativeInddPath,
    targetDoc.filePath,
    path.join(blobsDir, `${ctx.composition.idmlSourceFileId}.blob`),
    ...collectArticleSourceBlobPaths(ctx, blobsDir),
  ];
  const verified = await collectVerifiedProtectedPaths(candidates);
  if (verified.length === 0) {
    throw new IssueError('NATIVE_PROTECTED_SOURCES_REQUIRED');
  }
  return verified;
}

export async function resolveOrOpenComposeTargetDocument(
  ctx: NativeStageContext,
  storyIds: readonly string[],
): Promise<TargetDocumentHandle> {
  if (ctx.options.nativeDocumentId !== undefined) {
    const rawPath = ctx.options.nativeDocumentPath ?? ctx.ledger.stages.native_compose?.workingDocumentPath ?? null;
    if (rawPath) {
      const containedPath = await resolveContainedRunDocumentPath(ctx.runDir, rawPath);
      return { nativeDocumentId: String(ctx.options.nativeDocumentId), filePath: containedPath };
    }
    return {
      nativeDocumentId: String(ctx.options.nativeDocumentId),
      filePath: null,
    };
  }
  if (!ctx.composition.derivativeArtifactId) {
    throw new IssueError('COMPOSITION_DERIVATIVE_MISSING');
  }
  const { filePath, storyAnchors } = await ensureMaterializedDerivativeIdml(
    ctx.root,
    ctx.runDir,
    ctx.composition.derivativeArtifactId,
    ctx.composition.derivativeSha256,
    storyIds,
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
      const containedPath = await resolveContainedRunDocumentPath(ctx.runDir, docPath);
      return { nativeDocumentId: String(docId), filePath: containedPath };
    }
    return { nativeDocumentId: String(docId), filePath: null };
  }
  if (docPath) {
    const containedPath = await resolveContainedRunDocumentPath(ctx.runDir, docPath);
    return openTargetDocumentInNativeHost({
      runDir: ctx.runDir,
      runner: ctx.runner,
      filePath: containedPath,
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

function inspectPlannedImageLinks(ctx: NativeStageContext) {
  const planned = ctx.plan.plannedImages ?? [];
  const supportedExts = new Set<string>(SUPPORTED_NON_FONT_LINK_EXTENSIONS);
  const warnings: string[] = [];
  let brokenLinks = 0;
  for (const image of planned) {
    const file = ctx.repo.getFile(image.fileId);
    const ext = file ? path.extname(file.sanitizedName).slice(1).toLowerCase() : '';
    if (!file || !ctx.repo.getFileBuffer(image.fileId)) {
      brokenLinks += 1;
      warnings.push(`MISSING_LINK:${image.fileId}`);
    } else if (ext && !supportedExts.has(ext)) {
      warnings.push(`UNSUPPORTED_EXTENSION:${ext}`);
    }
  }
  return { totalImages: planned.length, brokenLinks, warnings };
}

function measureGraphicPpiWarnings(
  report: NativeComposedInspectionReport,
  minimumPpi: number,
): { belowMinimumPpi: number; warnings: string[] } {
  const measurements = report.graphicMeasurements ?? [];
  const warnings: string[] = [];
  let belowMinimumPpi = 0;
  for (const graphic of measurements) {
    if (!graphic.effectivePpi) {
      warnings.push('UNMEASURED_EFFECTIVE_PPI');
      continue;
    }
    const minEffective = Math.min(graphic.effectivePpi[0], graphic.effectivePpi[1]);
    if (minEffective < minimumPpi) {
      belowMinimumPpi += 1;
      warnings.push(`BELOW_MINIMUM_PPI:${Math.round(minEffective)}<${minimumPpi}`);
    }
  }
  return { belowMinimumPpi, warnings };
}

export async function evaluateNativeImageAndLinkQc(
  ctx: NativeStageContext,
  targetDoc: TargetDocumentHandle,
  minimumPpi: number,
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
    allowUnsaved: true,
    includeStoryContents: false,
    runner: ctx.runner,
  });
  const fontReconciliation = buildFontReconciliationEntries(nativeReport);
  const localLinks = inspectPlannedImageLinks(ctx);
  const ppiCheck = measureGraphicPpiWarnings(nativeReport, minimumPpi);
  const summary = nativeReport.linkSummary;
  const nativeMissing = (summary?.missing ?? 0) + (summary?.modified ?? 0) + (summary?.roots?.unresolved ?? 0);
  const outsideRootLinks = summary?.roots?.outside ?? 0;
  const brokenLinks = localLinks.brokenLinks + nativeMissing;
  const warnings = [...localLinks.warnings, ...ppiCheck.warnings];

  const missingNativeInventory = localLinks.totalImages > 0 && !summary;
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
    warnings.push(`UNVERIFIED_FONTS:${unverifiedFonts.map((f) => f.fullName).slice(0, 6).join(',') || 'missing'}`);
  }

  const failed = [brokenLinks, outsideRootLinks, ppiCheck.belowMinimumPpi].some(n => n > 0) || hasFontFailure || missingNativeInventory;
  const errorCode = failed
    ? (hasFontFailure ? 'NATIVE_FONT_VERIFICATION_FAILED' : 'NATIVE_IMAGE_QC_FAILED')
    : undefined;
  const reason = failed ? warnings.slice(0, 4).join('; ') : undefined;

  return {
    status: failed ? 'failed' : 'completed',
    fontReconciliation,
    imageQc: {
      totalImages: Math.max(localLinks.totalImages, summary?.total ?? 0),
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

function verifyStoryTextPresence(
  storyContents: string | null,
  expectedTexts: readonly string[],
  errorCode: string,
): void {
  if (storyContents === null) return;
  for (const text of expectedTexts) {
    if (text.length > 0 && !storyContents.includes(text)) {
      throw new IssueError(errorCode);
    }
  }
}

export async function executeAllSelectiveRevisions(
  ctx: NativeStageContext,
  targetDoc: TargetDocumentHandle,
  edits: readonly RetouchEditRecord[],
): Promise<{
  editedBlocks: number;
  remeasuredOverset: boolean;
  revisedInddPath: string;
  revisedInddSha256: string;
  reopenVerified: boolean;
  documentId: string;
}> {
  const preReport = await inspectComposedNativeDocument({
    runDir: ctx.runDir,
    stepName: 'three-way-pre-inspect',
    targetDocument: targetDoc,
    allowUnsaved: true,
    includeStoryContents: true,
    runner: ctx.runner,
  });

  const revisions = await applyArticleEdits(ctx, targetDoc, edits, preReport);
  const postOverset = await verifyAppliedArticleEdits(ctx, targetDoc, revisions.verifiedPostTargets);
  const remeasuredOverset = revisions.remeasuredOverset || postOverset;

  const numDocId = Number(targetDoc.nativeDocumentId);
  if (!Number.isSafeInteger(numDocId) || numDocId <= 0) {
    throw new IssueError('NATIVE_TARGET_DOCUMENT_INVALID');
  }
  const sourceFilesToProtect = await collectProtectedSourceFiles(ctx, targetDoc);
  const revisedInddPath = path.join(ctx.runDir, `revised-${ctx.selection.runRef.slice(0, 12)}.indd`);
  const revisedIndd = await saveAndVerifyReopenInddDerivative({
    runDir: ctx.runDir,
    targetDocument: { nativeDocumentId: numDocId, filePath: targetDoc.filePath },
    allowUnsavedTarget: targetDoc.filePath === null,
    destinationInddPath: revisedInddPath,
    sourceFilesToProtect,
    runner: ctx.runner,
  });

  return {
    editedBlocks: edits.length,
    remeasuredOverset,
    revisedInddPath: revisedIndd.derivativeInddPath,
    revisedInddSha256: revisedIndd.derivativeSha256,
    reopenVerified: revisedIndd.reopenVerified,
    documentId: String(revisedIndd.reopenedNativeDocumentId ?? numDocId),
  };
}

async function applyArticleEdits(
  ctx: NativeStageContext,
  targetDoc: TargetDocumentHandle,
  edits: readonly RetouchEditRecord[],
  preReport: Awaited<ReturnType<typeof inspectComposedNativeDocument>>,
) {
  const grouped = groupEditsByPosition(edits);
  const verifiedPostTargets: Array<{ storyId: string; expectedParagraphCount: number; revisedTexts: string[] }> = [];
  let remeasuredOverset = false;

  for (const [position, positionEdits] of grouped.entries()) {
    const targetArticle = ctx.plan.articles.find((a) => a.position === position);
    if (!targetArticle?.targetStoryId) {
      throw new IssueError('NATIVE_REVISION_TARGET_STORY_MISSING');
    }
    const liveStory = preReport.stories.find((s) => s.id === targetArticle.targetStoryId);
    if (!liveStory) {
      throw new IssueError('NATIVE_REVISION_TARGET_STORY_MISSING');
    }
    verifyStoryTextPresence(
      liveStory.contents,
      positionEdits.map((e) => e.previousText ?? ''),
      'NATIVE_REVISION_LIVE_TEXT_MISMATCH',
    );
    const rev = await applySelectiveStoryRevision({
      runDir: ctx.runDir,
      targetDocument: targetDoc,
      targetStoryId: targetArticle.targetStoryId,
      expectedParagraphCount: liveStory.paragraphCount,
      edits: positionEdits.map((edit) => ({
        paragraphIndex: edit.paragraph - 1,
        expectedCurrentText: edit.previousText ?? '',
        replacementText: edit.revisedText ?? '',
      })),
      runner: ctx.runner,
    });
    remeasuredOverset ||= rev.overflows;
    verifiedPostTargets.push({
      storyId: targetArticle.targetStoryId,
      expectedParagraphCount: liveStory.paragraphCount,
      revisedTexts: positionEdits.map((e) => e.revisedText ?? ''),
    });
  }

  return { verifiedPostTargets, remeasuredOverset };
}

async function verifyAppliedArticleEdits(
  ctx: NativeStageContext,
  targetDoc: TargetDocumentHandle,
  verifiedPostTargets: Awaited<ReturnType<typeof applyArticleEdits>>['verifiedPostTargets'],
) {
  let remeasuredOverset = false;
  const postReport = await inspectComposedNativeDocument({
    runDir: ctx.runDir,
    stepName: 'three-way-post-inspect',
    targetDocument: targetDoc,
    allowUnsaved: true,
    includeStoryContents: true,
    runner: ctx.runner,
  });
  for (const target of verifiedPostTargets) {
    const postStory = postReport.stories.find((s) => s.id === target.storyId);
    if (!postStory || postStory.paragraphCount !== target.expectedParagraphCount) {
      throw new IssueError('NATIVE_REVISION_POST_VERIFY_FAILED');
    }
    remeasuredOverset ||= postStory.overset === true;
    verifyStoryTextPresence(postStory.contents, target.revisedTexts, 'NATIVE_REVISION_POST_VERIFY_FAILED');
  }

  return remeasuredOverset;
}
