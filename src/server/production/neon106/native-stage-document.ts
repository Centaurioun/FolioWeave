import { stampNativeStoryAnchors } from '../../../../packages/idml-core/src/composer/native-story-anchors.ts';
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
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
  if (!ctx.composition.derivativeArtifactId) return;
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
  const revisedInddPath = path.join(ctx.runDir, `revised-${ctx.selection.runRef.slice(0, 12)}.indd`);
  const sourceFilesToProtect = await collectCanonicalSourceFilesToProtect(
    ctx,
    revisedInddPath,
    targetDoc.filePath,
  );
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
