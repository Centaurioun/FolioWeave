import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { mkdir, realpath, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  NativeImageCropBoundsSchema,
  SUPPORTED_NON_FONT_LINK_EXTENSIONS,
} from '../../contracts/src/r14/native-composition-delivery.ts';
import { verifyAndHashRegularFile, type AppleEventScriptRunner } from './appleevent-runner.ts';
import { stageReadOnlyFileAtomic } from './atomic-stage-file.ts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const ImageInstruction = z.object({
  frameRef: hash, sha256: hash, ext: z.enum(SUPPORTED_NON_FONT_LINK_EXTENSIONS), fit: z.enum(['cover','contain']),
  frameAnchor: hash.optional(),
  emptyGraphicRectangle:z.literal(true).optional(),
  pageIndex: z.number().int().nonnegative(), originalName: z.string().min(1).max(255).regex(/^[^/\\:\x00-\x1f]+$/),
  rect: z.tuple([z.number().finite(), z.number().finite(), z.number().finite(), z.number().finite()]),
  minimumPpi: z.number().positive().finite().optional(),
  expectedGraphicSize: z.tuple([z.number().positive().finite(), z.number().positive().finite()]).optional(),
  captionText: z.string().max(1024).optional(),
  creditText: z.string().max(512).optional(),
  articleId: z.string().trim().min(1).max(160).optional(),
}).strict();
export type ImageInstruction = z.infer<typeof ImageInstruction>;
export type NativeImages = { instructions: ImageInstruction[]; assets: Map<string, Buffer> };
export const imageName = (r: ImageInstruction) => 'fw-' + r.sha256 + '.' + r.ext;
export function imageOperationId(output: string, instructions: ImageInstruction[]) {
  return 'images-' + createHash('sha256').update(JSON.stringify([output, instructions.map(r => ImageInstruction.parse(r))])).digest('hex');
}

const instructionList = z.array(ImageInstruction).min(1).max(4997);

function positiveArea([top, left, bottom, right]: readonly number[]) {
  return bottom > top && right > left;
}

function hasUniqueAnchors(items: readonly ImageInstruction[]) {
  const anchors = items.map(item => item.frameAnchor).filter(anchor => anchor !== undefined);
  if (!anchors.length) return true;
  return new Set(anchors).size === items.length;
}

function validatedInstructions(images: NativeImages, purpose: 'stage' | 'dispatch') {
  const parsed = instructionList.parse(images.instructions);
  // Legacy asset lists can repeat an identical row. Deduplicate only for
  // copying files. Planned anchors and every host dispatch remain one-to-one.
  const items = purpose === 'stage' && parsed.every(item => !item.frameAnchor)
    ? [...new Map(parsed.map(item => [JSON.stringify(item), item])).values()]
    : parsed;
  const refs = new Set(items.map(item => item.frameRef));
  if (refs.size !== items.length || !hasUniqueAnchors(items) || !items.every(item => positiveArea(item.rect))) {
    throw new Error('IMAGE_SELECTION_CHANGED');
  }
  return items;
}

async function ensurePrivateLinksDirectory(dir: string) {
  await mkdir(dir, { mode: 0o700, recursive: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const info = await lstat(dir);
  const owned = typeof process.getuid !== 'function' || info.uid === process.getuid();
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 || !owned || await realpath(dir) !== dir) {
    throw new Error('UNSAFE_IMAGE_DIRECTORY');
  }
}

export async function stageImages(runDir: string, images: NativeImages) {
  const items = validatedInstructions(images, 'stage');
  const dir = join(runDir, 'Links');
  await ensurePrivateLinksDirectory(dir);
  const written = new Set<string>();
  for (const row of items) {
    const name = imageName(row);
    if (written.has(name)) continue;
    const bytes = images.assets.get(row.sha256);
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== row.sha256) throw new Error('IMAGE_BYTES_CHANGED');
    const targetPath = join(dir, name);
    await stageReadOnlyFileAtomic({
      targetPath,
      tempPrefix: 'fw-' + row.sha256.slice(0, 12),
      bytes,
      alignZipMtime: true,
    });
    const verified = await verifyAndHashRegularFile(targetPath);
    if (verified.canonicalPath !== targetPath || verified.sha256 !== row.sha256) {
      throw new Error('IMAGE_BYTES_CHANGED');
    }
    written.add(name);
  }
}

const nativeId = z.string().regex(/^(0|[1-9][0-9]*)$/).max(16);
const observedFrame = z.object({
  frameRef: hash, sha256: hash, pageIndex: z.number().int().nonnegative(),
  frameAnchor: hash.optional(), nativeFrameId: nativeId.optional(), nativePageId: nativeId.optional(),
  linkedFilePath: z.string().min(1).max(2048).optional(),
  bounds: z.array(z.number().finite()).length(4), graphic: z.array(z.number().finite()).length(4),
  measuredEffectivePpi: z.number().positive().finite().optional(),
  cropBounds: NativeImageCropBoundsSchema.optional(),
  captionText: z.string().max(1024).optional(),
  creditText: z.string().max(512).optional(),
});
const imageResult = z.object({
  ok: z.literal(true), operation: z.literal('issue-images'), documentId: z.coerce.string(),
  applied: z.boolean(), frames: z.array(observedFrame).max(4997),
});
type ObservedFrame = z.infer<typeof observedFrame>;
export type ImagePlacement = ObservedFrame & { mtimeMs: number };

function hasNativeIdentity(frame: ObservedFrame) {
  return [frame.frameAnchor, frame.nativeFrameId, frame.nativePageId, frame.linkedFilePath].every(Boolean);
}

export function imagePlacementDigest(frames: readonly ImagePlacement[]): string {
  if (!frames.length || !frames.every(hasNativeIdentity)) {
    throw new Error('IMAGE_PLACEMENT_EVIDENCE_MISSING');
  }
  return createHash('sha256').update(JSON.stringify(frames.map(frame => observedFrame.parse(frame)))).digest('hex');
}

const tolerancePt = 0.25;
const near = (a: number, b: number) => Math.abs(a - b) <= tolerancePt;

function rectangle([top, left, bottom, right]: readonly number[]) {
  return {
    centerX: (left + right) / 2, centerY: (top + bottom) / 2,
    width: right - left, height: bottom - top,
  };
}

function matchesFit(frame: ObservedFrame, fit: ImageInstruction['fit']) {
  const box = rectangle(frame.bounds), graphic = rectangle(frame.graphic);
  if (!near(box.centerX, graphic.centerX) || !near(box.centerY, graphic.centerY)) return false;
  const dx = graphic.width - box.width, dy = graphic.height - box.height;
  // Proportional fitting must touch at least one pair of opposing edges.
  if (!near(dx, 0) && !near(dy, 0)) return false;
  return fit === 'cover' ? Math.min(dx, dy) >= -tolerancePt : Math.max(dx, dy) <= tolerancePt;
}

function matchesPlannedLink(frame: ObservedFrame, row: ImageInstruction, directory: string) {
  if (!row.frameAnchor) return true;
  if (!hasNativeIdentity(frame) || frame.linkedFilePath !== join(directory, imageName(row))) return false;
  if (!matchesAttribution(frame, row)) return false;
  if (!['jpg', 'jpeg', 'png', 'tif', 'tiff', 'psd'].includes(row.ext)) return true;
  return frame.measuredEffectivePpi !== undefined && frame.measuredEffectivePpi >= (row.minimumPpi ?? 0);
}

function matchesAttribution(frame: ObservedFrame, row: ImageInstruction) {
  return (row.captionText === undefined || row.captionText === frame.captionText) &&
    (row.creditText === undefined || row.creditText === frame.creditText);
}

// The host reports signed insets (negative on clipped edges), rounded to
// thousandths of a point. Recompute these from the observed rectangles.
function matchesCrop(frame: ObservedFrame) {
  const crop = frame.cropBounds;
  if (!crop) return false;
  const b = frame.bounds, g = frame.graphic;
  const offsets = [g[0] - b[0], g[1] - b[1], b[2] - g[2], b[3] - g[3]];
  return [crop.topPt, crop.leftPt, crop.bottomPt, crop.rightPt]
    .every((value, index) => Math.abs(value - offsets[index]) <= 0.001);
}

function matchesPlannedSize(frame: ObservedFrame, row: ImageInstruction) {
  if (!row.expectedGraphicSize) return true;
  const graphic = rectangle(frame.graphic);
  const [width, height] = row.expectedGraphicSize;
  return near(width, graphic.width) && near(height, graphic.height);
}

function matchesGeometry(frame: ObservedFrame, row: ImageInstruction) {
  if (!positiveArea(frame.bounds) || !positiveArea(frame.graphic)) return false;
  if (row.frameAnchor && !matchesCrop(frame)) return false;
  if (!matchesPlannedSize(frame, row)) return false;
  return frame.bounds.every((v, i) => near(v, row.rect[i])) && matchesFit(frame, row.fit);
}

function matchesPlacement(frame: ObservedFrame, row: ImageInstruction, directory: string) {
  if (frame.frameRef !== row.frameRef || frame.frameAnchor !== row.frameAnchor) return false;
  if (frame.sha256 !== row.sha256 || frame.pageIndex !== row.pageIndex) return false;
  return matchesPlannedLink(frame, row, directory) && matchesGeometry(frame, row);
}

function fileIdentity(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.ctimeNs].join('/');
}

async function readImageStamp(directory: string, item: ImageInstruction) {
  const path = join(directory, imageName(item));
  const before = await lstat(path, {bigint: true});
  const file = await verifyAndHashRegularFile(path);
  if (file.canonicalPath !== path || file.sha256 !== item.sha256) throw new Error('IMAGE_BYTES_CHANGED');
  const after = await lstat(path, {bigint: true});
  const identity = fileIdentity(after);
  if (!after.isFile() || identity !== fileIdentity(before)) throw new Error('IMAGE_CHANGED');
  return { identity, mtimeMs: Math.round(Number(after.mtimeNs) / 1e6) };
}

function matchesRequestedFrames(frames: ObservedFrame[], items: ImageInstruction[], directory: string) {
  if (frames.length !== items.length) return false;
  const frameIds = frames.map(frame => frame.nativeFrameId).filter(id => id !== undefined);
  if (new Set(frameIds).size !== frameIds.length) return false;
  return frames.every((frame, i) => matchesPlacement(frame, items[i], directory));
}

export async function placeOrInspectImages(
  runner: AppleEventScriptRunner,
  runDir: string,
  doc: { nativeDocumentId: string | number; filePath: string | null },
  images: NativeImages,
  mode: 'place' | 'inspect' = doc.filePath === null ? 'place' : 'inspect',
): Promise<ImagePlacement[]> {
  const apply = mode === 'place';
  if (apply && doc.filePath !== null) throw new Error('IMAGE_DOCUMENT_STATE');
  const inspectUnsaved = !apply && doc.filePath === null;
  const items = validatedInstructions(images, 'dispatch');
  const directory = join(runDir, 'Links');
  const checked = new Map<string, Awaited<ReturnType<typeof readImageStamp>>>();
  const distinct = new Map(items.map(item => [imageName(item), item]));
  for (const [name, item] of distinct) checked.set(name, await readImageStamp(directory, item));
  const response = await runner({
    runDir, stepName: apply ? '02b-place-images' : inspectUnsaved ? '03b-check-reflow-images' : '06b-check-images',
    timeoutMs: 60000,
    params: { operation: 'issue-images', apply, inspectUnsaved, expectedNativeDocumentId: doc.nativeDocumentId,
      expectedPath: doc.filePath, directory, items: items.map(r => ({ ...r, name: imageName(r) })) },
  });
  const result = imageResult.parse(response.parsedResult);
  if (result.documentId !== String(doc.nativeDocumentId) || result.applied !== apply ||
      !matchesRequestedFrames(result.frames, items, directory)) {
    throw new Error('IMAGE_HOST_SCOPE_CHANGED');
  }
  for (const [name, item] of distinct) {
    if ((await readImageStamp(directory, item)).identity !== checked.get(name)!.identity) throw new Error('IMAGE_CHANGED');
  }
  return result.frames.map((frame, i) => ({ ...frame, mtimeMs: checked.get(imageName(items[i]))!.mtimeMs }));
}
