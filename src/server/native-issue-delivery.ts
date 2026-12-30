import { readValidatedZipArchive } from '../../packages/idml-core/src/zip-reader.ts';
import { compareDeliveryInventory, type DeliveryInventoryEntry } from './production/delivery-inventory.ts';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
  flowAdjustments: z.object({ balanced: z.number().int().nonnegative(), keeps: z.number().int().nonnegative(), rolledBack: z.boolean() }).optional(),
  fitChanges: z.array(z.object({
    position: z.number().int().positive(),
    tracking: z.union([z.literal(-5), z.literal(-10)]),
    attempts: z.number().int().min(1).max(2),
  })).max(8).default([]),
  runId: z.string().regex(/^r59-[a-f0-9]{64}$/),
  jobId: z.string().uuid(),
  composed: hash,
  pages: z.number().int().positive(),
  indd: artifact,
  pdf: artifact,
  pageLabels: z.array(z.string().nullable()).optional(),
  spreadPages: z.array(z.array(z.number().int().positive())).optional(),
  images: z.array(z.object({
    sha256: hash,
    frameRef: hash,
    pageIndex: z.number().int().nonnegative(),
    ext: z.enum(['png', 'jpg']),
    fit: z.enum(['contain', 'cover']),
  })).max(100).default([]),
  articles: z.array(z.object({
    position: z.number().int().positive(),
    frameCount: z.number().int().positive(),
    occupiedPageIndices: z.array(z.number().int().nonnegative()).max(10000).optional(),
    firstComposedPageIndex: z.number().int().nonnegative().nullable(),
    lastComposedPageIndex: z.number().int().nonnegative().nullable(),
    emptyFrameCount: z.number().int().nonnegative(),
    unmeasuredFrameCount: z.number().int().nonnegative(),
    singleLineFramePageIndices: z.array(z.number().int().nonnegative()).max(12),
  })).min(1).max(1000),
  graphicReview: z.object({
    total: z.number().int().nonnegative(),
    measured: z.number().int().nonnegative(),
    lowestResolutions: z.array(z.object({
      pageIndex: z.number().int().nonnegative().nullable(),
      minimumPpi: z.number().positive().finite(),
    })).max(12),
  }).nullable(),
});

type DeliveryReceipt = z.infer<typeof delivery>;
type Qualification = NonNullable<NativePublishingEngineReceipt['composedIdmlQualification']>;
type QualifiedWithIssue = Qualification & { issueContinuity: NonNullable<Qualification['issueContinuity']> };
type FileStat = Awaited<ReturnType<Awaited<ReturnType<typeof open>>['stat']>>;

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function computeReceiptMac(params: { key: string; body: string }): Buffer {
  return createHmac('sha256', params.key)
    .update('folioweave-native-delivery-v1\0')
    .update(params.body)
    .digest();
}

async function resolveNativeRunDir(params: { root: string; runId: string }): Promise<string> {
  if (!/^r59-[a-f0-9]{64}$/.test(params.runId)) throw new Error('INVALID_NATIVE_RUN');
  const path = join(await realpath(params.root), '.local', 'artifacts', 'publishing', params.runId);
  if (await realpath(path) !== path) throw new Error('INVALID_NATIVE_LOCATION');
  return path;
}

function hasAcceptedQualification(
  q: NativePublishingEngineReceipt['composedIdmlQualification'],
): q is QualifiedWithIssue {
  if (!q?.liveQualificationAccepted || !q.issueContinuity) return false;
  if (q.qualificationEvidenceMode !== 'live-poppler-verified') return false;
  return q.pdfPageCount === q.issueContinuity.pages && q.composedIdmlSha256Before === q.composedIdmlSha256After;
}

function hasVerifiedDerivativeAndPlacement(result: NativePublishingEngineReceipt): boolean {
  if (!result.derivativeIndd.saved || !result.derivativeIndd.reopenVerified) return false;
  return result.placement.overflows === false && result.placement.textMatchVerified === true;
}

function assertExpectedNativePaths(params: { result: NativePublishingEngineReceipt; dir: string }): void {
  const { result, dir } = params;
  if (result.runDir !== dir) throw new Error('UNEXPECTED_NATIVE_LOCATION');
  const expectedIndd = join(dir, 'derivative-' + result.runId + '.indd');
  const expectedPdf = join(dir, 'proof-' + result.runId + '.pdf');
  if (result.derivativeIndd.path !== expectedIndd || result.pdfProof.path !== expectedPdf) {
    throw new Error('UNEXPECTED_NATIVE_LOCATION');
  }
}

export async function recordNativeDelivery(root: string, key: string, result: NativePublishingEngineReceipt) {
  const q = result.composedIdmlQualification;
  if (!hasAcceptedQualification(q) || !hasVerifiedDerivativeAndPlacement(result)) {
    throw new Error('NATIVE_DELIVERY_EVIDENCE_REQUIRED');
  }
  const issue = q.issueContinuity;
  const dir = await resolveNativeRunDir({ root, runId: result.runId });
  assertExpectedNativePaths({ result, dir });
  const body = JSON.stringify(delivery.parse({
    runId: result.runId,
    jobId: result.jobId,
    composed: q.composedIdmlSha256Before,
    pages: issue.pages,
    pageLabels: issue.pageLabels,
    spreadPages: issue.spreadPages,
    articles: issue.articles,
    images: issue.images,
    flowAdjustments: issue.flowAdjustments,
    fitChanges: issue.fitChanges,
    graphicReview: issue.graphicReview,
    indd: result.derivativeIndd,
    pdf: result.pdfProof,
  }));
  await writeFile(
    join(dir, 'editor-delivery-v1.json'),
    JSON.stringify({ body, mac: computeReceiptMac({ key, body }).toString('hex') }),
    { flag: 'wx', mode: 0o600 },
  );
}

function isSafeNativeArtifactStat(params: { stat: FileStat; limit: number }): boolean {
  const { stat, limit } = params;
  if (!stat.isFile() || stat.nlink !== 1) return false;
  return stat.uid === process.getuid?.() && stat.size <= limit;
}

async function readExactHandleBytes(params: {
  handle: Awaited<ReturnType<typeof open>>;
  size: number;
}): Promise<Buffer> {
  const data = Buffer.alloc(params.size);
  let offset = 0;
  while (offset < data.length) {
    const { bytesRead } = await params.handle.read(data, offset, data.length - offset, offset);
    if (!bytesRead) throw new Error('SHORT_NATIVE_READ');
    offset += bytesRead;
  }
  return data;
}

async function readBounded(spec: { path: string; limit: number }): Promise<Buffer> {
  const handle = await open(spec.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!isSafeNativeArtifactStat({ stat, limit: spec.limit })) {
      throw new Error('INVALID_NATIVE_ARTIFACT');
    }
    const data = await readExactHandleBytes({ handle, size: stat.size });
    if ((await handle.stat()).size !== stat.size) throw new Error('NATIVE_SIZE_CHANGED');
    return data;
  } finally {
    await handle.close();
  }
}

function verifyArtifactDigestAndSize(spec: { bytes: Buffer; sha256: string; size?: number }): void {
  if (spec.size !== undefined && spec.bytes.length !== spec.size) {
    throw new Error('NATIVE_ARTIFACT_CHANGED');
  }
  if (sha256Hex(spec.bytes) !== spec.sha256) {
    throw new Error('NATIVE_ARTIFACT_CHANGED');
  }
}

async function readVerifiedDeliveryReceipt(scope: {
  dir: string;
  key: string;
  runId: string;
  jobId: string;
  composed: string;
}): Promise<DeliveryReceipt> {
  const raw = await readBounded({ path: join(scope.dir, 'editor-delivery-v1.json'), limit: 1024 * 1024 });
  const { body, mac } = z.object({ body: z.string(), mac: hash }).parse(JSON.parse(raw.toString('utf8')));
  if (!timingSafeEqual(Buffer.from(mac, 'hex'), computeReceiptMac({ key: scope.key, body }))) {
    throw new Error('DELIVERY_RECEIPT_CHANGED');
  }
  const receipt = delivery.parse(JSON.parse(body));
  if (receipt.runId !== scope.runId || receipt.jobId !== scope.jobId) {
    throw new Error('DELIVERY_SCOPE_CHANGED');
  }
  if (receipt.composed !== scope.composed) {
    throw new Error('DELIVERY_SCOPE_CHANGED');
  }
  return receipt;
}

// Only receives freshly generated STORE archives. Validate names before writing any path.
async function checkGeneratedPackage(bytes: Buffer, expected: DeliveryInventoryEntry[]) {
  if (!compareDeliveryInventory(expected, expected).ok) throw new Error('INVALID_DELIVERY_NAMES');
  const archive = await readValidatedZipArchive(bytes, {
    archiveLabel: 'DELIVERY', maxCompressedBytes: 386 * 1024 * 1024, maxUncompressedBytes: 385 * 1024 * 1024,
    maxSingleEntryUncompressedBytes: 128 * 1024 * 1024, maxEntries: expected.length, maxCompressionRatio: 1,
  });
  const allowed = new Set(expected.map(entry => entry.name));
  const root = await mkdtemp(join(tmpdir(), 'fw-delivery-'));
  try {
    await mkdir(join(root, 'Links'), { mode: 0o700 });
    const observed: DeliveryInventoryEntry[] = [];
    for (const entry of archive.entries.values()) {
      if (!allowed.has(entry.path)) throw new Error('UNEXPECTED_ENTRY');
      const target = join(root, entry.path);
      await writeFile(target, entry.buffer, { flag: 'wx', mode: 0o600 });
      const actual = await readFile(target);
      observed.push({ name: entry.path, sizeBytes: actual.length, sha256: sha256Hex(actual) });
    }
    const comparison = compareDeliveryInventory(expected, observed);
    if (!comparison.ok) throw new Error('DELIVERY_INVENTORY_CHANGED');
    return comparison.matchedCount;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function buildNativeDeliveryPackage(params: {
  dir: string;
  runId: string;
  receipt: DeliveryReceipt;
}) {
  const { dir, runId, receipt } = params;
  const zip = new JSZip();
  const date = new Date('2000-01-01T00:00:00Z');
  const expected: DeliveryInventoryEntry[] = [];
  const included = new Set<string>();
  let remaining = 384 * 1024 * 1024;

  async function include(entry: { name: string; sha256: string; size?: number }) {
    if (included.has(entry.name)) return;
    const bytes = await readBounded({
      path: join(dir, entry.name),
      limit: Math.min(remaining, entry.size ?? 128 * 1024 * 1024),
    });
    verifyArtifactDigestAndSize({ bytes, sha256: entry.sha256, size: entry.size });
    remaining -= bytes.length;
    included.add(entry.name);
    expected.push({ name: entry.name, sizeBytes: bytes.length, sha256: entry.sha256 });
    zip.file(entry.name, bytes, { date, createFolders: false, compression: 'STORE' });
  }

  await include({ name: 'derivative-' + runId + '.indd', sha256: receipt.indd.sha256, size: receipt.indd.sizeBytes });
  await include({ name: 'proof-' + runId + '.pdf', sha256: receipt.pdf.sha256, size: receipt.pdf.sizeBytes });
  if (receipt.images.length && await realpath(join(dir, 'Links')) !== join(dir, 'Links')) {
    throw new Error('UNSAFE_IMAGE_DIRECTORY');
  }
  for (const image of receipt.images) {
    await include({ name: 'Links/fw-' + image.sha256 + '.' + image.ext, sha256: image.sha256 });
  }
  const manifest = Buffer.from(JSON.stringify({
    ...receipt,
    validationStatus: 'native-app-verified',
    coverage: 'approved-images-only',
    fontsIncluded: false,
    printReady: false,
    relocationVerified: false,
    requiresEditorialApproval: true,
  }, null, 2));
  expected.push({ name: 'manifest.json', sizeBytes: manifest.length, sha256: sha256Hex(manifest) });
  zip.file('manifest.json', manifest, { date });
  const bytes = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
  const verifiedEntries = await checkGeneratedPackage(bytes, expected);
  return {
    receipt, verifiedEntries,
    file: { bytes, name: 'issue-' + runId + '.zip', sha256: sha256Hex(bytes) },
  };
}

export async function readNativeDelivery(
  root: string,
  key: string,
  runId: string,
  jobId: string,
  composed: string,
  kind: 'summary' | 'indd' | 'pdf' | 'package',
) {
  const dir = await resolveNativeRunDir({ root, runId });
  const receipt = await readVerifiedDeliveryReceipt({ dir, key, runId, jobId, composed });
  if (kind === 'summary') return { receipt, file: null };
  if (kind === 'package') {
    return buildNativeDeliveryPackage({ dir, runId, receipt });
  }
  const name = (kind === 'indd' ? 'derivative-' : 'proof-') + runId + '.' + kind;
  const expected = receipt[kind];
  const bytes = await readBounded({
    path: join(dir, name),
    limit: Math.min(expected.sizeBytes, 256 * 1024 * 1024),
  });
  verifyArtifactDigestAndSize({ bytes, sha256: expected.sha256, size: expected.sizeBytes });
  return { receipt, file: { bytes, name, sha256: expected.sha256 } };
}
