import {plannedExtension} from './print-images.ts';
import { parseSafeXml } from '../../packages/idml-core/src/xml-security-gate.ts';
import { inspectIdmlArchiveSession, type ValidatedArchiveSession } from '../../packages/idml-core/src/index.ts';
import type { IdmlInspectionReport, UploadedFileRecord, VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import { ImageInstruction, type NativeImages } from '../../packages/native-bridge/src/issue-images.ts';
import { imageFitEstimator } from './image-fit-review.ts';
import { imageTargets, imagePlanState, plannedImageSource } from './issue-image-plan.ts';
import { DEFAULT_MINIMUM_EFFECTIVE_PPI, imageAttributionIssues } from './production/image-placement-qc.ts';
import type { ProjectRepository } from './repository.ts';
import { eligibleStories, sourceForPlan, storyRef } from './agent-layout.ts';
import { fingerprint } from './agent-proposal-store.ts';
import { isLayoutConsistentWithSelection } from './neon106/agent-layout-helpers.ts';

type PlannedImage = NonNullable<VersionedIssuePlan['plannedImages']>[number];
type ApprovedChoice = { frameRef: string; sourceSha256: string; fit: string };
type ImageFrame = IdmlInspectionReport['imageFrames'][number];
type DocumentPage = IdmlInspectionReport['spreads'][number]['pages'][number];
type BoundedImageFrame = ImageFrame & { worldBounds: NonNullable<ImageFrame['worldBounds']> };
type AssetAccumulator = { assets: Map<string, Buffer>; size: number };

const MAX_NATIVE_IMAGE_BYTES = 128 * 1024 * 1024;

// IDML Self values can change on import. Carry a non-editorial label from
// the source rectangle into the working document and its saved derivative.
function imageAnchor(plan: VersionedIssuePlan, row: PlannedImage): string {
  return fingerprint([
    'native-image-v1', plan.projectId, plan.planId, plan.version, row.layoutFileId, row.layoutSha256,
    row.frameRef, row.articleId, row.manuscriptSha256, row.storyId, row.fileId, row.sourceSha256, row.fit,
    ...(row.editorial ? [row.editorial] : []),
  ]);
}

function verifiedSource(repo: ProjectRepository, plan: VersionedIssuePlan, layoutId: string) {
  const report = repo.getIdmlReport(layoutId);
  if (!report || !isLayoutConsistentWithSelection({
    report, file: repo.getFile(layoutId), bytes: repo.getFileBuffer(layoutId),
    selection: {
      projectId: plan.projectId, planId: plan.planId, expectedVersion: plan.version,
      layoutFileId: layoutId, layoutSha256: report.sha256,
    },
  })) throw new Error('IMAGE_LAYOUT_CHANGED');
  return report;
}

export function nativeImageFrameAnchors(repo: ProjectRepository, plan: VersionedIssuePlan, layoutId: string) {
  const anchors = new Map<string, string>();
  if (!plan.plannedImages?.length) return anchors;
  const report = verifiedSource(repo, plan, layoutId);
  const targets = imageTargets(report);
  const active = eligibleStories(report);
  for (const row of plan.plannedImages) {
    const frame = targets.get(row.frameRef);
    if (!frame || frame.parentGroupId) throw new Error('IMAGE_TARGET_CHANGED');
    if (anchors.has(frame.frameId)) throw new Error('IMAGE_TARGET_CHANGED');
    if (!imagePlanState(plan, report, row)) throw new Error('IMAGE_TARGET_CHANGED');
    assertActiveImageTarget(report, row, active);
    anchors.set(frame.frameId, imageAnchor(plan, row));
  }
  return anchors;
}

function assertActiveImageTarget(report: IdmlInspectionReport, row: PlannedImage, active: ReturnType<typeof eligibleStories>) {
  if (!active.has(storyRef(report, row.storyId))) throw new Error('IMAGE_TARGET_CHANGED');
  const [issue] = imageAttributionIssues(row.editorial ?? {}, false);
  if (issue) throw new Error(issue.code);
}

function extractDesignmapSpreadPaths(session: ValidatedArchiveSession): (string | undefined)[] {
  const design = session.entries.get('designmap.xml');
  if (!design) throw new Error('DESIGNMAP_REQUIRED');
  const roots = parseSafeXml<Array<{ Document?: Array<{ 'idPkg:Spread'?: unknown; ':@'?: Record<string, string> }> }>>(
    design.buffer,
    'designmap.xml',
    { preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '@_' },
  );
  return roots
    .flatMap((root) => root.Document ?? [])
    .filter((n) => n['idPkg:Spread'] !== undefined)
    .map((n) => n[':@']?.['@_src']);
}

function resolveOrderedDocumentPages(
  session: ValidatedArchiveSession,
  output: IdmlInspectionReport,
): DocumentPage[] {
  const paths = extractDesignmapSpreadPaths(session);
  const spreads = output.spreads.filter((s) => s.spreadType === 'document-spread');
  if (!paths.length || paths.length !== spreads.length) throw new Error('SPREAD_ORDER_UNKNOWN');
  if (new Set(paths).size !== paths.length) throw new Error('SPREAD_ORDER_UNKNOWN');
  return paths.flatMap((path) => {
    const spread = spreads.find((s) => s.filePath === path);
    if (!spread) throw new Error('SPREAD_ORDER_UNKNOWN');
    return spread.pages;
  });
}

function doesApprovalMatchRow(row: PlannedImage, choice: ApprovedChoice): boolean {
  if (row.frameRef !== choice.frameRef) return false;
  return row.sourceSha256 === choice.sourceSha256 && row.fit === choice.fit;
}

function hasValidLinkOrEmptyState(before: ImageFrame, frame: ImageFrame): boolean {
  if (frame.linkedResourceUri !== before.linkedResourceUri) return false;
  if (frame.linkedResourceUri) return true;
  return Boolean(frame.emptyGraphicRectangle && before.emptyGraphicRectangle);
}

function isFramePlacementUnchanged(
  before: ImageFrame | undefined,
  frame: ImageFrame | undefined,
): frame is BoundedImageFrame {
  if (!before || !frame?.worldBounds) return false;
  if (frame.parentGroupId || !hasValidLinkOrEmptyState(before, frame)) return false;
  if (frame.pageId !== before.pageId || frame.spreadId !== before.spreadId) return false;
  return JSON.stringify(before.worldBounds) === JSON.stringify(frame.worldBounds);
}

function resolveUniquePageBounds(pages: readonly DocumentPage[], pageId: string | undefined) {
  const pageIndex = pages.findIndex((p) => p.pageId === pageId);
  const bounds = pages[pageIndex]?.worldBounds;
  if (!bounds || pages.filter((v) => v.pageId === pageId).length !== 1) {
    throw new Error('IMAGE_PAGE_UNKNOWN');
  }
  return { pageIndex, bounds };
}

function cacheImageAsset(repo: ProjectRepository, file: UploadedFileRecord, assetState: AssetAccumulator): void {
  if (assetState.assets.has(file.sha256)) return;
  const data = repo.getFileBuffer(file.fileId)!;
  assetState.size += data.length;
  if (assetState.size > MAX_NATIVE_IMAGE_BYTES) throw new Error('IMAGE_LIMIT');
  assetState.assets.set(file.sha256, Buffer.from(data));
}

function resolveOriginalImageName(frame: BoundedImageFrame): { empty: boolean; originalName: string } {
  const empty = frame.emptyGraphicRectangle === true && !frame.linkedResourceUri;
  if (empty) return { empty: true, originalName: 'empty-frame' };
  const originalName = decodeURIComponent(frame.linkedResourceUri!.split('/').at(-1)!);
  if (!/\.(png|jpe?g|tiff?|psd|ai|eps)$/i.test(originalName)) throw new Error('UNSUPPORTED_IMAGE_TARGET');
  return { empty: false, originalName };
}

function imageQualityRequirements(row: PlannedImage, frame: BoundedImageFrame, bytes: Buffer, minimumPpi: number) {
  // Header dimensions are structural estimates. Even when unavailable (e.g.
  // orientation metadata), the bridge still requires actual host measurements.
  const estimate = imageFitEstimator(bytes)(frame, row.fit);
  if (estimate && estimate.estimatedPpi < minimumPpi) throw new Error('IMAGE_EFFECTIVE_PPI_TOO_LOW');
  const size = estimate?.centeredPoints;
  return {
    minimumPpi,
    ...(size ? { expectedGraphicSize: [size.width, size.height] } : {}),
    ...(row.editorial?.captionText === undefined ? {} : { captionText: row.editorial.captionText }),
    ...(row.editorial?.creditText === undefined ? {} : { creditText: row.editorial.creditText }),
  };
}

function unchangedImagePage(source: IdmlInspectionReport, pages: readonly DocumentPage[], frame: BoundedImageFrame) {
  const current = resolveUniquePageBounds(pages, frame.pageId);
  const sourcePages = source.spreads.filter(s => s.spreadType === 'document-spread').flatMap(s => s.pages);
  const original = resolveUniquePageBounds(sourcePages, frame.pageId);
  if (original.pageIndex !== current.pageIndex || JSON.stringify(original.bounds) !== JSON.stringify(current.bounds)) {
    throw new Error('IMAGE_PAGE_CHANGED');
  }
  return current;
}

function buildSingleImageInstruction(params: {
  repo: ProjectRepository;
  plan: VersionedIssuePlan;
  source: IdmlInspectionReport;
  targets: ReadonlyMap<string, ImageFrame>;
  frames: ReadonlyMap<string, ImageFrame>;
  pages: readonly DocumentPage[];
  row: PlannedImage;
  choice: ApprovedChoice;
  assetState: AssetAccumulator;
  minimumPpi: number;
}) {
  const { repo, plan, source, targets, frames, pages, row, choice, assetState } = params;
  const item = imagePlanState(plan, source, row);
  const before = targets.get(row.frameRef);
  const frame = before && frames.get(before.frameId);
  if (!doesApprovalMatchRow(row, choice) || !item) throw new Error('IMAGE_TARGET_CHANGED');
  if (sourceForPlan(repo, plan.projectId, item.articleId).article.sourceSha256 !== row.manuscriptSha256) throw new Error('IMAGE_TARGET_CHANGED');
  if (!isFramePlacementUnchanged(before, frame)) throw new Error('IMAGE_TARGET_CHANGED');

  const { pageIndex, bounds: pageBounds } = unchangedImagePage(source, pages, frame);
  const file = plannedImageSource(repo, plan.projectId, row.fileId, row.sourceSha256);
  cacheImageAsset(repo, file, assetState);
  const { empty, originalName } = resolveOriginalImageName(frame);
  const b = frame.worldBounds;
  return ImageInstruction.parse({
    ...imageQualityRequirements(row, frame, assetState.assets.get(file.sha256)!, params.minimumPpi),
    ...(empty ? { emptyGraphicRectangle: true } : {}),
    frameRef: row.frameRef,
    frameAnchor: imageAnchor(plan, row),
    articleId: item.articleId,
    sha256: file.sha256,
    ext: plannedExtension(file.mimeType),
    fit: row.fit,
    pageIndex,
    originalName,
    rect: [b.top - pageBounds.top, b.left - pageBounds.left, b.bottom - pageBounds.top, b.right - pageBounds.left],
  });
}

function assertValidSelectionInputs(
  source: IdmlInspectionReport | undefined,
  rows: readonly PlannedImage[],
  approved: readonly ApprovedChoice[],
): asserts source is IdmlInspectionReport {
  if (!source || !rows.length) throw new Error('IMAGE_SELECTION_CHANGED');
  if (rows.length !== approved.length) throw new Error('IMAGE_SELECTION_CHANGED');
  if (new Set(rows.map((r) => r.frameRef)).size !== rows.length) throw new Error('IMAGE_SELECTION_CHANGED');
  const active = eligibleStories(source);
  for (const row of rows) assertActiveImageTarget(source, row, active);
}

export async function nativeImageSelection(
  repo: ProjectRepository,
  plan: VersionedIssuePlan,
  layoutId: string,
  bytes: Buffer,
  selection: readonly ApprovedChoice[] | { approved: readonly ApprovedChoice[]; minimumPpi: number },
): Promise<NativeImages> {
  const { approved, minimumPpi } = 'approved' in selection
    ? selection : { approved: selection, minimumPpi: DEFAULT_MINIMUM_EFFECTIVE_PPI };
  const rows = plan.plannedImages ?? [];
  const source = verifiedSource(repo, plan, layoutId);
  assertValidSelectionInputs(source, rows, approved);
  const session = await inspectIdmlArchiveSession(bytes, { fileId: 'image-working-copy', fileName: 'working.idml' });
  const output = session.report;
  if (output.status !== 'parsed') throw new Error('IMAGE_OUTPUT_UNAVAILABLE');
  const targets = imageTargets(source);
  const frames = new Map([...imageTargets(output).values()].map((f) => [f.frameId, f]));
  const pages = resolveOrderedDocumentPages(session, output);
  const assetState: AssetAccumulator = { assets: new Map<string, Buffer>(), size: 0 };
  const instructions = rows.map((row, i) =>
    buildSingleImageInstruction({ repo, plan, source, targets, frames, pages, row, choice: approved[i], assetState, minimumPpi }),
  );
  return { instructions, assets: assetState.assets };
}
