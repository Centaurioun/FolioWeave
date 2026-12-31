import { parseSafeXml } from '../../packages/idml-core/src/xml-security-gate.ts';
import { inspectIdmlArchiveSession, type ValidatedArchiveSession } from '../../packages/idml-core/src/index.ts';
import type { IdmlInspectionReport } from '../../packages/contracts/src/r14/idml-inspection.ts';
import type { UploadedFileRecord } from '../../packages/contracts/src/r14/project-files-and-ai.ts';
import type { VersionedIssuePlan } from '../../packages/contracts/src/r14/issue-plan.ts';
import { ImageInstruction, type NativeImages } from '../../packages/native-bridge/src/issue-images.ts';
import { imageTargets, imagePlanState, plannedImageSource } from './issue-image-plan.ts';
import type { ProjectRepository } from './repository.ts';

type PlannedImage = NonNullable<VersionedIssuePlan['plannedImages']>[number];
type ApprovedChoice = { frameRef: string; sourceSha256: string; fit: string };
type ImageFrame = IdmlInspectionReport['imageFrames'][number];
type DocumentPage = IdmlInspectionReport['spreads'][number]['pages'][number];
type BoundedImageFrame = ImageFrame & { worldBounds: NonNullable<ImageFrame['worldBounds']> };
type AssetAccumulator = { assets: Map<string, Buffer>; size: number };

const MAX_NATIVE_IMAGE_BYTES = 128 * 1024 * 1024;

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
  if (!/\.(png|jpe?g)$/i.test(originalName)) throw new Error('UNSUPPORTED_IMAGE_TARGET');
  return { empty: false, originalName };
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
}) {
  const { repo, plan, source, targets, frames, pages, row, choice, assetState } = params;
  const item = imagePlanState(plan, source, row);
  const before = targets.get(row.frameRef);
  const frame = before && frames.get(before.frameId);
  if (!doesApprovalMatchRow(row, choice) || !item) throw new Error('IMAGE_TARGET_CHANGED');
  if (repo.getArticle(item.articleId)?.sourceSha256 !== row.manuscriptSha256) throw new Error('IMAGE_TARGET_CHANGED');
  if (!isFramePlacementUnchanged(before, frame)) throw new Error('IMAGE_TARGET_CHANGED');

  const { pageIndex, bounds: pageBounds } = resolveUniquePageBounds(pages, frame.pageId);
  const file = plannedImageSource(repo, plan.projectId, row.fileId, row.sourceSha256);
  cacheImageAsset(repo, file, assetState);
  const { empty, originalName } = resolveOriginalImageName(frame);
  const b = frame.worldBounds;
  return ImageInstruction.parse({
    ...(empty ? { emptyGraphicRectangle: true } : {}),
    frameRef: row.frameRef,
    sha256: file.sha256,
    ext: file.mimeType === 'image/png' ? 'png' : 'jpg',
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
}

export async function nativeImageSelection(
  repo: ProjectRepository,
  plan: VersionedIssuePlan,
  layoutId: string,
  bytes: Buffer,
  approved: readonly ApprovedChoice[],
): Promise<NativeImages> {
  const rows = plan.plannedImages ?? [];
  const source = repo.getIdmlReport(layoutId);
  assertValidSelectionInputs(source, rows, approved);
  const session = await inspectIdmlArchiveSession(bytes, { fileId: 'image-working-copy', fileName: 'working.idml' });
  const output = session.report;
  if (output.status !== 'parsed') throw new Error('IMAGE_OUTPUT_UNAVAILABLE');
  const targets = imageTargets(source);
  const frames = new Map([...imageTargets(output).values()].map((f) => [f.frameId, f]));
  const pages = resolveOrderedDocumentPages(session, output);
  const assetState: AssetAccumulator = { assets: new Map<string, Buffer>(), size: 0 };
  const instructions = rows.map((row, i) =>
    buildSingleImageInstruction({ repo, plan, source, targets, frames, pages, row, choice: approved[i], assetState }),
  );
  return { instructions, assets: assetState.assets };
}
