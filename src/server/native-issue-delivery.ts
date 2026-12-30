import JSZip from 'jszip';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { NativePublishingEngineReceipt } from '../../packages/native-bridge/src/native-publishing-engine.ts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const artifact = z.object({ sha256: hash, sizeBytes: z.number().int().positive() });
const delivery = z.object({
  flowAdjustments:z.object({balanced:z.number().int().nonnegative(),keeps:z.number().int().nonnegative(),rolledBack:z.boolean()}).optional(),
  fitChanges: z.array(z.object({ position: z.number().int().positive(), tracking: z.union([z.literal(-5),z.literal(-10)]),
    attempts:z.number().int().min(1).max(2) })).max(8).default([]),
  runId: z.string().regex(/^r59-[a-f0-9]{64}$/), jobId: z.string().uuid(), composed: hash,
  pages: z.number().int().positive(), indd: artifact, pdf: artifact,
  pageLabels:z.array(z.string().nullable()).optional(),
  spreadPages: z.array(z.array(z.number().int().positive())).optional(),
  images: z.array(z.object({ sha256: hash, frameRef: hash, pageIndex: z.number().int().nonnegative(),
    ext: z.enum(['png', 'jpg']), fit: z.enum(['contain', 'cover']) })).max(100).default([]),
  articles: z.array(z.object({
    position: z.number().int().positive(), frameCount: z.number().int().positive(),
    occupiedPageIndices: z.array(z.number().int().nonnegative()).max(10000).optional(),
    firstComposedPageIndex: z.number().int().nonnegative().nullable(),
    lastComposedPageIndex: z.number().int().nonnegative().nullable(),
    emptyFrameCount: z.number().int().nonnegative(), unmeasuredFrameCount: z.number().int().nonnegative(),
    singleLineFramePageIndices: z.array(z.number().int().nonnegative()).max(12),
  })).min(1).max(1000),
  graphicReview: z.object({ total: z.number().int().nonnegative(), measured: z.number().int().nonnegative(),
    lowestResolutions: z.array(z.object({ pageIndex: z.number().int().nonnegative().nullable(),
      minimumPpi: z.number().positive().finite() })).max(12) }).nullable(),
});
function tag(key: string, body: string) {
  return createHmac('sha256', key).update('folioweave-native-delivery-v1\0').update(body).digest();
}
async function folder(root: string, runId: string) {
  if (!/^r59-[a-f0-9]{64}$/.test(runId)) throw new Error('INVALID_NATIVE_RUN');
  const path = join(await realpath(root), '.local', 'artifacts', 'publishing', runId);
  if (await realpath(path) !== path) throw new Error('INVALID_NATIVE_LOCATION');
  return path;
}
export async function recordNativeDelivery(root: string, key: string, result: NativePublishingEngineReceipt) {
  const q = result.composedIdmlQualification;
  const issue = q?.issueContinuity;
  if (!q?.liveQualificationAccepted || q.qualificationEvidenceMode !== 'live-poppler-verified' ||
      !issue || !result.derivativeIndd.saved || !result.derivativeIndd.reopenVerified ||
      q.pdfPageCount !== issue.pages || q.composedIdmlSha256Before !== q.composedIdmlSha256After ||
      result.placement.overflows !== false || result.placement.textMatchVerified !== true) {
    throw new Error('NATIVE_DELIVERY_EVIDENCE_REQUIRED');
  }
  const dir = await folder(root, result.runId);
  if (result.runDir !== dir || result.derivativeIndd.path !== join(dir, 'derivative-' + result.runId + '.indd') ||
      result.pdfProof.path !== join(dir, 'proof-' + result.runId + '.pdf')) throw new Error('UNEXPECTED_NATIVE_LOCATION');
  const body = JSON.stringify(delivery.parse({ runId: result.runId, jobId: result.jobId,
    composed: q.composedIdmlSha256Before, pages: issue.pages, pageLabels:issue.pageLabels, spreadPages: issue.spreadPages, articles: issue.articles, images: issue.images,
    flowAdjustments:issue.flowAdjustments,fitChanges: issue.fitChanges, graphicReview: issue.graphicReview, indd: result.derivativeIndd, pdf: result.pdfProof }));
  await writeFile(join(dir, 'editor-delivery-v1.json'), JSON.stringify({ body, mac: tag(key, body).toString('hex') }),
    { flag: 'wx', mode: 0o600 });
}
async function readBounded(path: string, limit: number) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.size > limit) {
      throw new Error('INVALID_NATIVE_ARTIFACT');
    }
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new Error('SHORT_NATIVE_READ');
      offset += bytesRead;
    }
    if ((await handle.stat()).size !== stat.size) throw new Error('NATIVE_SIZE_CHANGED');
    return data;
  } finally { await handle.close(); }
}
export async function readNativeDelivery(root: string, key: string, runId: string, jobId: string,
  composed: string, kind: 'summary' | 'indd' | 'pdf' | 'package') {
  const dir = await folder(root, runId);
  const raw = await readBounded(join(dir, 'editor-delivery-v1.json'), 1024 * 1024);
  const { body, mac } = z.object({ body: z.string(), mac: hash }).parse(JSON.parse(raw.toString('utf8')));
  if (!timingSafeEqual(Buffer.from(mac, 'hex'), tag(key, body))) throw new Error('DELIVERY_RECEIPT_CHANGED');
  const receipt = delivery.parse(JSON.parse(body));
  if (receipt.runId !== runId || receipt.jobId !== jobId || receipt.composed !== composed) {
    throw new Error('DELIVERY_SCOPE_CHANGED');
  }
  if (kind === 'summary') return { receipt, file: null };
  if (kind === 'package') {
    const zip = new JSZip();
    const date = new Date('2000-01-01T00:00:00Z');
    const included = new Set<string>();
    let remaining = 384 * 1024 * 1024;
    async function include(name: string, sha256: string, size?: number) {
      if (included.has(name)) return;
      const bytes = await readBounded(join(dir, name), Math.min(remaining, size ?? 128 * 1024 * 1024));
      if ((size !== undefined && bytes.length !== size) || createHash('sha256').update(bytes).digest('hex') !== sha256) {
        throw new Error('NATIVE_ARTIFACT_CHANGED');
      }
      remaining -= bytes.length;
      included.add(name);
      zip.file(name, bytes, { date, createFolders: false, compression: 'STORE' });
    }
    await include('derivative-' + runId + '.indd', receipt.indd.sha256, receipt.indd.sizeBytes);
    await include('proof-' + runId + '.pdf', receipt.pdf.sha256, receipt.pdf.sizeBytes);
    if (receipt.images.length && await realpath(join(dir, 'Links')) !== join(dir, 'Links')) {
      throw new Error('UNSAFE_IMAGE_DIRECTORY');
    }
    for (const image of receipt.images) await include('Links/fw-' + image.sha256 + '.' + image.ext, image.sha256);
    zip.file('manifest.json', JSON.stringify({ ...receipt, validationStatus: 'native-app-verified',
      coverage: 'approved-images-only', fontsIncluded: false, printReady: false,
      relocationVerified: false, requiresEditorialApproval: true }, null, 2), { date });
    const bytes = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
    return { receipt, file: { bytes, name: 'issue-' + runId + '.zip',
      sha256: createHash('sha256').update(bytes).digest('hex') } };
  }
  const name = (kind === 'indd' ? 'derivative-' : 'proof-') + runId + '.' + kind;
  const expected = receipt[kind];
  const bytes = await readBounded(join(dir, name), Math.min(expected.sizeBytes, 256 * 1024 * 1024));
  if (bytes.length !== expected.sizeBytes || createHash('sha256').update(bytes).digest('hex') !== expected.sha256) {
    throw new Error('NATIVE_ARTIFACT_CHANGED');
  }
  return { receipt, file: { bytes, name, sha256: expected.sha256 } };
}
