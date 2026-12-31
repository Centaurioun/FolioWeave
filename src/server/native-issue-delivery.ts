import { readDeliveryArchive, restoreDelivery, type PackageEntry } from './production/restore-delivery.ts';
import { rm } from 'node:fs/promises';
import JSZip from 'jszip';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readBounded, sha256Hex, verifyArtifactDigestAndSize } from './production/delivery-files.ts';
import { lstat, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { SUPPORTED_NON_FONT_LINK_EXTENSIONS, SupportedNonFontLinkExtensionSchema } from '../../packages/contracts/src/r14/native-composition-delivery.ts';
import type { NativePublishingEngineReceipt } from '../../packages/native-bridge/src/native-publishing-engine.ts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const artifact = z.object({ sha256: hash, sizeBytes: z.number().int().positive() });
import { LinkRoots } from '../../packages/native-bridge/src/r12/native-verification-contracts.ts';
const delivery = z.object({
  reopenedLinkRoots: LinkRoots.optional(),
  linkRepairs: z.object({ restored:z.number().int().min(0).max(100), datesReset:z.number().int().min(0).max(100) }).strict().optional(),
  flowAdjustments: z.object({ balanced: z.number().int().nonnegative(), keeps: z.number().int().nonnegative(), rolledBack: z.boolean() }).optional(),
  fitChanges: z.array(z.object({
    position: z.number().int().positive(),
    tracking: z.union([z.literal(-5), z.literal(-10)]),
    attempts: z.number().int().min(1).max(2),
  })).max(1000).default([]),
  runId: z.string().regex(/^r59-[a-f0-9]{64}$/),
  jobId: z.string().uuid(),
  composed: hash,
  pages: z.number().int().positive(),
  indd: artifact,
  pdf: artifact,
  pageLabels: z.array(z.string().nullable()).optional(),
  spreadPages: z.array(z.array(z.number().int().positive())).optional(),
  images: z.array(z.object({
    mtimeMs: z.number().int().positive().optional(),
    sha256: hash,
    frameRef: hash,
    pageIndex: z.number().int().nonnegative(),
    ext: SupportedNonFontLinkExtensionSchema,
    fit: z.enum(['contain', 'cover']),
  })).max(4997).default([]),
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


function computeReceiptMac(params: { key: string; body: string }): Buffer {
  return createHmac('sha256', params.key)
    .update('folioweave-native-delivery-v1\0')
    .update(params.body)
    .digest();
}

async function resolveConfiguredDataDirRunPath(runId: string): Promise<string | undefined> {
  const raw = process.env.FOLIOWEAVE_DATA_DIR?.trim();
  if (!raw) return undefined;
  const canonicalDataDir = await realpath(raw).catch(() => undefined);
  return canonicalDataDir ? join(canonicalDataDir, 'artifacts', 'publishing', runId) : undefined;
}

function shouldPreferWorkspaceRootedRunDir(): boolean {
  const mode = (process.env.FOLIOWEAVE_LOCAL_MODE ?? 'auto').trim().toLowerCase();
  return Boolean(process.env.FOLIOWEAVE_DATA_DIR?.trim()) || mode !== 'manual';
}

async function buildAllowedRunDirs(root: string, runId: string): Promise<string[]> {
  const canonicalRoot = await realpath(root);
  const candidates: string[] = [];
  const dataDirRunPath = await resolveConfiguredDataDirRunPath(runId);
  if (dataDirRunPath) candidates.push(dataDirRunPath);
  if (shouldPreferWorkspaceRootedRunDir()) {
    candidates.push(join(canonicalRoot, 'artifacts', 'publishing', runId));
  }
  candidates.push(join(canonicalRoot, '.local', 'artifacts', 'publishing', runId));
  return [...new Set(candidates)];
}

async function assertSafeCanonicalRunDir(candidate: string): Promise<string> {
  const info = await lstat(candidate);
  const notDirectory = !info.isDirectory() || info.isSymbolicLink();
  if (notDirectory || (await realpath(candidate)) !== candidate) {
    throw new Error('INVALID_NATIVE_LOCATION');
  }
  return candidate;
}

async function trySafeRunDir(candidate: string): Promise<string | null> {
  try {
    return await assertSafeCanonicalRunDir(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function findFirstExistingRunDir(candidates: readonly string[]): Promise<string> {
  for (const candidate of candidates) {
    const resolved = await trySafeRunDir(candidate);
    if (resolved) return resolved;
  }
  return assertSafeCanonicalRunDir(candidates[candidates.length - 1]!);
}

async function resolveNativeRunDir(params: {
  root: string;
  runId: string;
  preferredRunDir?: string;
}): Promise<string> {
  if (!/^r59-[a-f0-9]{64}$/.test(params.runId)) throw new Error('INVALID_NATIVE_RUN');
  const candidates = await buildAllowedRunDirs(params.root, params.runId);
  if (params.preferredRunDir === undefined) {
    return findFirstExistingRunDir(candidates);
  }
  const matched = candidates.find((candidate) => candidate === params.preferredRunDir);
  if (!matched) throw new Error('UNEXPECTED_NATIVE_LOCATION');
  return assertSafeCanonicalRunDir(matched);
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
  const dir = await resolveNativeRunDir({ root, runId: result.runId, preferredRunDir: result.runDir });
  assertExpectedNativePaths({ result, dir });
  const body = JSON.stringify(delivery.parse({
    runId: result.runId,
    jobId: result.jobId,
    composed: q.composedIdmlSha256Before,
    reopenedLinkRoots: issue.links.roots,
    pages: issue.pages,
    pageLabels: issue.pageLabels,
    spreadPages: issue.spreadPages,
    articles: issue.articles,
    images: issue.images,
    linkRepairs: issue.linkRepairs,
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

async function buildNativeDeliveryPackage(params: {
  dir: string;
  runId: string;
  receipt: DeliveryReceipt;
}) {
  const { dir, runId, receipt } = params;
  const zip = new JSZip();
  const date = new Date('2000-01-01T00:00:00Z');
  const expected: PackageEntry[] = [];
  const included = new Map<string, number | undefined>();
  let remaining = 384 * 1024 * 1024;

  async function include(entry: { name: string; sha256: string; size?: number; mtimeMs?: number }) {
    if (included.has(entry.name)) {
      if (entry.mtimeMs !== undefined && entry.mtimeMs !== included.get(entry.name)) {
        throw new Error('LINK_DATE_CHANGED');
      }
      return;
    }
    let mtimeMs: number | undefined;
    const bytes = await readBounded({
      captureTime: ms => { if (entry.name.startsWith('Links/')) mtimeMs = ms; },
      path: join(dir, entry.name),
      limit: Math.min(remaining, entry.size ?? 128 * 1024 * 1024),
    });
    verifyArtifactDigestAndSize({ bytes, sha256: entry.sha256, size: entry.size });
    if (entry.mtimeMs !== undefined && entry.mtimeMs !== mtimeMs) throw new Error('LINK_DATE_CHANGED');
    remaining -= bytes.length;
    included.set(entry.name, mtimeMs);
    expected.push({ name: entry.name, mtimeMs, sizeBytes: bytes.length, sha256: entry.sha256 });
    zip.file(entry.name, bytes, { date: mtimeMs === undefined ? date : new Date(mtimeMs), createFolders: false, compression: 'STORE' });
  }

  await include({ name: 'derivative-' + runId + '.indd', sha256: receipt.indd.sha256, size: receipt.indd.sizeBytes });
  await include({ name: 'proof-' + runId + '.pdf', sha256: receipt.pdf.sha256, size: receipt.pdf.sizeBytes });
  if (receipt.images.length && await realpath(join(dir, 'Links')) !== join(dir, 'Links')) {
    throw new Error('UNSAFE_IMAGE_DIRECTORY');
  }
  for (const image of receipt.images) {
    await include({ name: 'Links/fw-' + image.sha256 + '.' + image.ext, sha256: image.sha256, mtimeMs: image.mtimeMs });
  }
  const manifest = Buffer.from(JSON.stringify({
    ...receipt,
    validationStatus: 'native-app-verified',
    coverage: 'approved-images-only',
    linkInventory: expected.filter(e => e.name.startsWith('Links/')),
    fontsIncluded: false,
    printReady: false,
    relocationVerified: false,
    requiresEditorialApproval: true,
  }, null, 2));
  expected.push({ name: 'manifest.json', sizeBytes: manifest.length, sha256: sha256Hex(manifest) });
  zip.file('manifest.json', manifest, { date });
  const bytes = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
  const { root, verifiedEntries } = await restoreDelivery(bytes, expected);
  await rm(root, { recursive: true, force: true });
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


// Local editor only. The package hash is supplied separately by get_delivery_package.
export async function restoreDownloadedDelivery(path: string, expectedSha256: string) {
  if (!hash.safeParse(expectedSha256).success) throw new Error('INVALID_PACKAGE_DIGEST');
  const bytes = await readBounded({ path, limit: 386 * 1024 * 1024 });
  if (sha256Hex(bytes) !== expectedSha256) throw new Error('DELIVERY_BYTES_CHANGED');
  const manifest = (await readDeliveryArchive(bytes, 5000)).entries.get('manifest.json')?.buffer;
  if (!manifest || manifest.length > 1024 * 1024) throw new Error('INVALID_DELIVERY_MANIFEST');
  const extPattern = SUPPORTED_NON_FONT_LINK_EXTENSIONS.join('|');
  const data = delivery.extend({
    validationStatus: z.literal('native-app-verified'),
    coverage: z.literal('approved-images-only'),
    fontsIncluded: z.literal(false),
    printReady: z.literal(false),
    relocationVerified: z.literal(false),
    requiresEditorialApproval: z.literal(true),
    linkInventory: z.array(artifact.extend({
      name: z.string().regex(new RegExp(`^Links\\/fw-[a-f0-9]{64}\\.(${extPattern})$`)),
      mtimeMs: z.number().int().positive(),
    })).max(4997),
  }).parse(JSON.parse(manifest.toString('utf8')));
  const inventory = new Map(data.linkInventory.map(link => [link.name, link]));
  if (inventory.size !== data.linkInventory.length) throw new Error('LINK_SCOPE_CHANGED');
  const referenced = new Set<string>();
  for (const image of data.images) {
    const name = 'Links/fw-' + image.sha256 + '.' + image.ext;
    const link = inventory.get(name);
    if (!link) throw new Error('MISSING_APPROVED_LINK');
    if (link.sha256 !== image.sha256 ||
        (image.mtimeMs !== undefined && image.mtimeMs !== link.mtimeMs)) throw new Error('LINK_SCOPE_CHANGED');
    referenced.add(name);
  }
  if (referenced.size !== inventory.size) throw new Error('LINK_SCOPE_CHANGED');
  const restored = await restoreDelivery(bytes, [
    { name: 'manifest.json', sha256: sha256Hex(manifest), sizeBytes: manifest.length },
    { name: 'derivative-' + data.runId + '.indd', ...data.indd },
    { name: 'proof-' + data.runId + '.pdf', ...data.pdf },
    ...data.linkInventory,
  ]);
  return { ...restored, sha256: expectedSha256, validationStatus: 'inventory-verified',
    coverage: data.coverage, fontsIncluded: false, printReady: false, requiresNativeReopen: true };
}
