import { createHash } from 'node:crypto';
import { mkdir, realpath, open, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  NativeImageCropBoundsSchema,
  SUPPORTED_NON_FONT_LINK_EXTENSIONS,
} from '../../contracts/src/r14/native-composition-delivery.ts';
import { verifyAndHashRegularFile, type AppleEventScriptRunner } from './appleevent-runner.ts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const ImageInstruction = z.object({
  frameRef: hash, sha256: hash, ext: z.enum(SUPPORTED_NON_FONT_LINK_EXTENSIONS), fit: z.enum(['cover','contain']),
  emptyGraphicRectangle:z.literal(true).optional(),
  pageIndex: z.number().int().nonnegative(), originalName: z.string().min(1).max(255).regex(/^[^/\\:\x00-\x1f]+$/),
  rect: z.tuple([z.number().finite(), z.number().finite(), z.number().finite(), z.number().finite()]),
  minimumPpi: z.number().positive().finite().optional(),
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
export async function stageImages(runDir: string, images: NativeImages) {
  const dir = join(runDir, 'Links');
  await mkdir(dir, { mode: 0o700 });
  if (await realpath(dir) !== dir) throw new Error('UNSAFE_IMAGE_DIRECTORY');
  const written = new Set<string>();
  for (const row of images.instructions) {
    const name = imageName(row);
    if (written.has(name)) continue;
    const bytes = images.assets.get(row.sha256);
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== row.sha256) throw new Error('IMAGE_BYTES_CHANGED');
    const target = await open(join(dir, name), 'wx', 0o400);
    try {
      await target.writeFile(bytes);
      // ZIP timestamps have two-second precision. Align the new copy before InDesign sees it.
      const time = new Date(Math.floor(Date.now() / 2000) * 2000);
      await target.utimes(time, time);
    } finally {
      await target.close();
    }
    written.add(name);
  }
}

export async function placeOrInspectImages(runner: AppleEventScriptRunner, runDir: string,
  doc: { nativeDocumentId: string | number; filePath: string | null }, images: NativeImages) {
  const apply = doc.filePath === null;
  const directory = join(runDir, 'Links');
  const checked = new Map<string, number>();
  for (const item of images.instructions) {
    const name = imageName(item);
    if (checked.has(name)) continue;
    const path = join(directory, name);
    const before = await lstat(path);
    const file = await verifyAndHashRegularFile(path);
    if (file.canonicalPath !== path || file.sha256 !== item.sha256) throw new Error('IMAGE_BYTES_CHANGED');
    const after = await lstat(path);
    if (!after.isFile() || after.ino !== before.ino || after.ctimeMs !== before.ctimeMs) throw new Error('IMAGE_CHANGED');
    checked.set(name, Math.round(after.mtimeMs));
  }
  const response = await runner({
    runDir, stepName: apply ? '02b-place-images' : '06b-check-images', timeoutMs: 60000,
    params: { operation: 'issue-images', apply, expectedNativeDocumentId: doc.nativeDocumentId,
      expectedPath: doc.filePath, directory, items: images.instructions.map(r => ({ ...r, name: imageName(r) })) },
  });
  const result = z.object({ ok: z.literal(true), operation: z.literal('issue-images'),
    documentId: z.coerce.string(), applied: z.boolean(), frames: z.array(z.object({
      frameRef: hash, sha256: hash, pageIndex: z.number().int().nonnegative(),
      bounds: z.array(z.number().finite()).length(4), graphic: z.array(z.number().finite()).length(4),
      measuredEffectivePpi: z.number().positive().finite().optional(),
      cropBounds: NativeImageCropBoundsSchema.optional(),
      captionText: z.string().max(1024).optional(),
      creditText: z.string().max(512).optional(),
    })).max(4997) }).parse(response.parsedResult);
  if (result.documentId !== String(doc.nativeDocumentId) || result.applied !== apply ||
      result.frames.length !== images.instructions.length || result.frames.some((f,i) => {
        const r = images.instructions[i];
        return f.frameRef !== r.frameRef || f.sha256 !== r.sha256 || f.pageIndex !== r.pageIndex;
      })) throw new Error('IMAGE_HOST_SCOPE_CHANGED');
  return result.frames.map((frame, i) => ({
    ...frame, mtimeMs: checked.get(imageName(images.instructions[i]))!,
  }));
}
