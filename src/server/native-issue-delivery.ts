import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, readdir, realpath, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import JSZip from 'jszip';
import { z } from 'zod';
import {
  SUPPORTED_NON_FONT_LINK_EXTENSIONS,
  SupportedNonFontLinkExtensionSchema,
} from '../../packages/contracts/src/index.ts';
import type { NativePublishingEngineReceipt } from '../../packages/native-bridge/src/native-publishing-engine.ts';
import { LinkRoots } from '../../packages/native-bridge/src/r12/native-verification-contracts.ts';
import { fencedLinkNewFile } from './fenced-persistence.ts';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';
import { readBounded, sha256Hex, verifyArtifactDigestAndSize } from './production/delivery-files.ts';
import { type VerifiedFontLicense } from './production/delivery-inventory.ts';
import { diagnoseLink } from './production/link-evidence.ts';
import { readDeliveryArchive, restoreDelivery, type PackageEntry } from './production/restore-delivery.ts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const artifact = z.object({ sha256: hash, sizeBytes: z.number().int().positive() });
const extPattern = SUPPORTED_NON_FONT_LINK_EXTENSIONS.join('|');
const SAFE_LINK_ENTRY_NAME = new RegExp(`^Links\\/[^/\\\\:\\x00-\\x1f]+\\.(?:${extPattern})$`, 'i');
const SAFE_FONT_ENTRY_NAME = /^Document fonts\/[^/\\:\x00-\x1f]+$/;

const TemplateAssetSchema = z.object({
  name: z.string().regex(SAFE_LINK_ENTRY_NAME),
  sha256: hash,
  sizeBytes: z.number().int().positive(),
  mtimeMs: z.number().int().positive(),
  ext: SupportedNonFontLinkExtensionSchema,
  assetRole: z.enum(['template-graphic', 'ad-placement', 'cover-asset', 'inline-media', 'linked-asset']).default('template-graphic'),
}).strict();

const VerifiedFontSchema = z.object({
  name: z.string().regex(SAFE_FONT_ENTRY_NAME),
  sha256: hash,
  sizeBytes: z.number().int().positive(),
  redistributionVerified: z.literal(true),
  licenseId: z.string().trim().min(1).max(160),
}).strict();

const delivery = z.object({
  reopenedLinkRoots: LinkRoots.optional(),
  linkRepairs: z.object({ restored: z.number().int().min(0).max(100), datesReset: z.number().int().min(0).max(100) }).strict().optional(),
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
  templateAssets: z.array(TemplateAssetSchema).max(4997).default([]),
  verifiedFonts: z.array(VerifiedFontSchema).max(256).default([]),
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

interface ContinuityWithAssets {
  templateAssets?: z.infer<typeof TemplateAssetSchema>[];
  verifiedFonts?: z.infer<typeof VerifiedFontSchema>[];
}

interface DesiredLinkAsset {
  name: string;
  sha256: string;
  size?: number;
  mtimeMs?: number;
}

function computeReceiptMac(params: { key: string; body: string }): Buffer {
  return createHmac('sha256', params.key)
    .update('folioweave-native-delivery-v1\0')
    .update(params.body)
    .digest();
}

function isValidLinkMtimeMs(mtimeMs: number | undefined): mtimeMs is number {
  if (mtimeMs === undefined || !Number.isSafeInteger(mtimeMs)) return false;
  return mtimeMs >= Date.UTC(1980, 0) && mtimeMs < Date.UTC(2108, 0);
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

export async function recordNativeDelivery(
  root: string,
  key: string,
  result: NativePublishingEngineReceipt,
  options?: { fenceToken?: WriterFenceToken; onBeforeLink?: () => void | Promise<void> },
) {
  assertWriterFenceToken(options?.fenceToken);
  const q = result.composedIdmlQualification;
  if (!hasAcceptedQualification(q) || !hasVerifiedDerivativeAndPlacement(result)) {
    throw new Error('NATIVE_DELIVERY_EVIDENCE_REQUIRED');
  }
  const issue = q.issueContinuity as QualifiedWithIssue['issueContinuity'] & ContinuityWithAssets;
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
    templateAssets: issue.templateAssets ?? [],
    verifiedFonts: issue.verifiedFonts ?? [],
    linkRepairs: issue.linkRepairs,
    flowAdjustments: issue.flowAdjustments,
    fitChanges: issue.fitChanges,
    graphicReview: issue.graphicReview,
    indd: result.derivativeIndd,
    pdf: result.pdfProof,
  }));
  const payload = JSON.stringify({
    body,
    mac: computeReceiptMac({ key, body }).toString('hex'),
  });
  await fencedLinkNewFile({
    targetPath: join(dir, 'editor-delivery-v1.json'),
    tempPath: join(dir, `.editor-delivery-${randomUUID()}.tmp`),
    content: payload,
    directoryPath: dir,
    fenceToken: options?.fenceToken,
    mode: 0o600,
    ignoreUnsupportedDirSync: true,
    onBeforeLink: options?.onBeforeLink,
  });
}

async function readVerifiedDeliveryReceipt(scope: {
  dir: string;
  key: string;
  runId: string;
  jobId: string;
  composed: string;
}): Promise<DeliveryReceipt> {
  const raw = await readBounded({ path: join(scope.dir, 'editor-delivery-v1.json'), limit: 4 * 1024 * 1024 });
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

function buildVerifiedFontLicenseMap(
  fonts: readonly z.infer<typeof VerifiedFontSchema>[],
): ReadonlyMap<string, VerifiedFontLicense> {
  const licenses = new Map<string, VerifiedFontLicense>();
  for (const font of fonts) {
    if (font.redistributionVerified !== true || !font.licenseId.trim()) {
      throw new Error('UNVERIFIED_FONT_REDISTRIBUTION');
    }
    const existing = licenses.get(font.name);
    if (existing && (existing.sha256 !== font.sha256 || existing.licenseId !== font.licenseId)) {
      throw new Error('CONFLICTING_SHARED_ASSET');
    }
    licenses.set(font.name, { licenseId: font.licenseId, sha256: font.sha256, redistributionVerified: true });
  }
  return licenses;
}

async function assertCanonicalDirectoryIfNonEmpty(dirPath: string, hasItems: boolean, errorCode: string): Promise<void> {
  if (!hasItems) return;
  if ((await realpath(dirPath)) !== dirPath) throw new Error(errorCode);
}

function mergeSharedLinkAsset(
  desired: Map<string, DesiredLinkAsset>,
  entry: DesiredLinkAsset,
): void {
  const existing = desired.get(entry.name);
  if (!existing) {
    desired.set(entry.name, entry);
    return;
  }
  if (existing.sha256 !== entry.sha256) throw new Error('CONFLICTING_SHARED_ASSET');
  if (existing.size !== undefined && entry.size !== undefined && existing.size !== entry.size) {
    throw new Error('CONFLICTING_SHARED_ASSET');
  }
  if (existing.mtimeMs !== undefined && entry.mtimeMs !== undefined && existing.mtimeMs !== entry.mtimeMs) {
    throw new Error('LINK_DATE_CHANGED');
  }
  if (existing.mtimeMs === undefined && entry.mtimeMs !== undefined) {
    desired.set(entry.name, { ...existing, mtimeMs: entry.mtimeMs });
  }
}

function collectDesiredLinkEntries(receipt: DeliveryReceipt): DesiredLinkAsset[] {
  const desired = new Map<string, DesiredLinkAsset>();
  for (const image of receipt.images) {
    mergeSharedLinkAsset(desired, {
      name: `Links/fw-${image.sha256}.${image.ext}`,
      sha256: image.sha256,
      mtimeMs: image.mtimeMs,
    });
  }
  for (const asset of receipt.templateAssets) {
    if (!isValidLinkMtimeMs(asset.mtimeMs)) throw new Error('INVALID_LINK_DATE');
    mergeSharedLinkAsset(desired, {
      name: asset.name,
      sha256: asset.sha256,
      size: asset.sizeBytes,
      mtimeMs: asset.mtimeMs,
    });
  }
  return [...desired.values()];
}

async function readAndCheckPackageEntryBytes(params: {
  dir: string;
  entry: DesiredLinkAsset;
  maxBytes: number;
}): Promise<{ bytes: Buffer; mtimeMs: number | undefined }> {
  const { dir, entry, maxBytes } = params;
  let mtimeMs: number | undefined;
  const isLink = entry.name.startsWith('Links/');
  const bytes = await readBounded({
    captureTime: (ms) => { if (isLink) mtimeMs = ms; },
    path: join(dir, entry.name),
    limit: Math.min(maxBytes, entry.size ?? 128 * 1024 * 1024),
  });
  verifyArtifactDigestAndSize({ bytes, sha256: entry.sha256, size: entry.size });
  if (isLink && !isValidLinkMtimeMs(mtimeMs)) throw new Error('INVALID_LINK_DATE');
  if (entry.mtimeMs !== undefined && entry.mtimeMs !== mtimeMs) throw new Error('LINK_DATE_CHANGED');
  return { bytes, mtimeMs };
}

async function includePackageAsset(params: {
  dir: string;
  entry: DesiredLinkAsset;
  zip: JSZip;
  expected: PackageEntry[];
  included: Map<string, number | undefined>;
  remaining: { bytes: number };
  defaultDate: Date;
}): Promise<void> {
  const { dir, entry, zip, expected, included, remaining, defaultDate } = params;
  if (included.has(entry.name)) {
    if (entry.mtimeMs !== undefined && entry.mtimeMs !== included.get(entry.name)) {
      throw new Error('LINK_DATE_CHANGED');
    }
    return;
  }
  const { bytes, mtimeMs } = await readAndCheckPackageEntryBytes({
    dir,
    entry,
    maxBytes: remaining.bytes,
  });
  remaining.bytes -= bytes.length;
  included.set(entry.name, mtimeMs);
  expected.push({ name: entry.name, mtimeMs, sizeBytes: bytes.length, sha256: entry.sha256 });
  zip.file(entry.name, bytes, {
    date: mtimeMs === undefined ? defaultDate : new Date(mtimeMs),
    createFolders: false,
    compression: 'STORE',
  });
}

function buildPackageManifestBuffer(receipt: DeliveryReceipt, expected: readonly PackageEntry[]): Buffer {
  const fontsIncluded = receipt.verifiedFonts.length > 0;
  const coverage = receipt.templateAssets.length > 0 ? 'full-non-font-assets' : 'approved-images-only';
  return Buffer.from(JSON.stringify({
    ...receipt,
    validationStatus: 'native-app-verified',
    coverage,
    packageScope: 'portable-issue-archive',
    projectRestoreCompleted: false,
    linkInventory: expected.filter((e) => e.name.startsWith('Links/')),
    fontInventory: expected.filter((e) => e.name.startsWith('Document fonts/')),
    fontsIncluded,
    printReady: false,
    relocationVerified: false,
    requiresEditorialApproval: true,
  }, null, 2));
}

async function buildNativeDeliveryPackage(params: {
  dir: string;
  runId: string;
  receipt: DeliveryReceipt;
}) {
  const { dir, runId, receipt } = params;
  const zip = new JSZip();
  const defaultDate = new Date('2000-01-01T00:00:00Z');
  const expected: PackageEntry[] = [];
  const included = new Map<string, number | undefined>();
  const remaining = { bytes: 384 * 1024 * 1024 };

  const linkEntries = collectDesiredLinkEntries(receipt);
  await assertCanonicalDirectoryIfNonEmpty(join(dir, 'Links'), linkEntries.length > 0, 'UNSAFE_IMAGE_DIRECTORY');
  await assertCanonicalDirectoryIfNonEmpty(join(dir, 'Document fonts'), receipt.verifiedFonts.length > 0, 'UNSAFE_FONT_DIRECTORY');

  await includePackageAsset({
    dir,
    entry: { name: `derivative-${runId}.indd`, sha256: receipt.indd.sha256, size: receipt.indd.sizeBytes },
    zip, expected, included, remaining, defaultDate,
  });
  await includePackageAsset({
    dir,
    entry: { name: `proof-${runId}.pdf`, sha256: receipt.pdf.sha256, size: receipt.pdf.sizeBytes },
    zip, expected, included, remaining, defaultDate,
  });
  for (const linkEntry of linkEntries) {
    await includePackageAsset({ dir, entry: linkEntry, zip, expected, included, remaining, defaultDate });
  }
  const verifiedFontLicenses = buildVerifiedFontLicenseMap(receipt.verifiedFonts);
  for (const font of receipt.verifiedFonts) {
    await includePackageAsset({
      dir,
      entry: { name: font.name, sha256: font.sha256, size: font.sizeBytes },
      zip, expected, included, remaining, defaultDate,
    });
  }

  const manifest = buildPackageManifestBuffer(receipt, expected);
  expected.push({ name: 'manifest.json', sizeBytes: manifest.length, sha256: sha256Hex(manifest) });
  zip.file('manifest.json', manifest, { date: defaultDate });
  const bytes = await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
  const { root, verifiedEntries } = await restoreDelivery(bytes, expected, {
    allowVerifiedFonts: receipt.verifiedFonts.length > 0,
    verifiedFontLicenses,
  });
  await rm(root, { recursive: true, force: true });
  return {
    receipt,
    verifiedEntries,
    file: { bytes, name: `issue-${runId}.zip`, sha256: sha256Hex(bytes) },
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
  const name = `${kind === 'indd' ? 'derivative-' : 'proof-'}${runId}.${kind}`;
  const expected = receipt[kind];
  const bytes = await readBounded({
    path: join(dir, name),
    limit: Math.min(expected.sizeBytes, 256 * 1024 * 1024),
  });
  verifyArtifactDigestAndSize({ bytes, sha256: expected.sha256, size: expected.sizeBytes });
  return { receipt, file: { bytes, name, sha256: expected.sha256 } };
}

const RestoredManifestSchema = delivery.extend({
  validationStatus: z.literal('native-app-verified'),
  coverage: z.enum(['approved-images-only', 'full-non-font-assets']),
  packageScope: z.literal('portable-issue-archive').optional(),
  projectRestoreCompleted: z.literal(false).optional(),
  fontsIncluded: z.boolean(),
  printReady: z.literal(false),
  relocationVerified: z.literal(false),
  requiresEditorialApproval: z.literal(true),
  linkInventory: z.array(artifact.extend({
    name: z.string().regex(SAFE_LINK_ENTRY_NAME),
    mtimeMs: z.number().int().positive(),
  })).max(4997),
  fontInventory: z.array(artifact.extend({
    name: z.string().regex(SAFE_FONT_ENTRY_NAME),
  })).max(256).default([]),
});

function assertRestoredLinkDimensions(
  link: z.infer<typeof RestoredManifestSchema>['linkInventory'][number],
  sha256: string,
  sizeBytes?: number,
  mtimeMs?: number,
): void {
  if (!isValidLinkMtimeMs(link.mtimeMs)) throw new Error('INVALID_LINK_DATE');
  if (link.sha256 !== sha256) throw new Error('LINK_SCOPE_CHANGED');
  if (sizeBytes !== undefined && link.sizeBytes !== sizeBytes) throw new Error('LINK_SCOPE_CHANGED');
  if (mtimeMs !== undefined && mtimeMs !== link.mtimeMs) throw new Error('LINK_SCOPE_CHANGED');
}

function assertRestoredLinkEntryMatches(params: {
  inventory: ReadonlyMap<string, z.infer<typeof RestoredManifestSchema>['linkInventory'][number]>;
  name: string;
  sha256: string;
  sizeBytes?: number;
  mtimeMs?: number;
}): void {
  const link = params.inventory.get(params.name);
  if (!link) throw new Error('MISSING_APPROVED_LINK');
  assertRestoredLinkDimensions(link, params.sha256, params.sizeBytes, params.mtimeMs);
}

function verifyLinkInventoryMatchesManifest(data: z.infer<typeof RestoredManifestSchema>): void {
  const inventory = new Map(data.linkInventory.map((link) => [link.name, link]));
  if (inventory.size !== data.linkInventory.length) throw new Error('LINK_SCOPE_CHANGED');
  const referenced = new Set<string>();
  for (const image of data.images) {
    const name = `Links/fw-${image.sha256}.${image.ext}`;
    assertRestoredLinkEntryMatches({ inventory, name, sha256: image.sha256, mtimeMs: image.mtimeMs });
    referenced.add(name);
  }
  for (const asset of data.templateAssets) {
    if (!isValidLinkMtimeMs(asset.mtimeMs)) throw new Error('INVALID_LINK_DATE');
    assertRestoredLinkEntryMatches({
      inventory,
      name: asset.name,
      sha256: asset.sha256,
      sizeBytes: asset.sizeBytes,
      mtimeMs: asset.mtimeMs,
    });
    referenced.add(asset.name);
  }
  if (referenced.size !== inventory.size) throw new Error('LINK_SCOPE_CHANGED');
}

function assertFontInventoryEntryMatches(
  byName: ReadonlyMap<string, z.infer<typeof RestoredManifestSchema>['fontInventory'][number]>,
  font: z.infer<typeof VerifiedFontSchema>,
): void {
  const inv = byName.get(font.name);
  if (!inv || inv.sha256 !== font.sha256 || inv.sizeBytes !== font.sizeBytes) {
    throw new Error('FONT_SCOPE_CHANGED');
  }
}

function verifyFontInventoryMatchesManifest(
  data: z.infer<typeof RestoredManifestSchema>,
): ReadonlyMap<string, VerifiedFontLicense> {
  if (data.fontsIncluded !== (data.verifiedFonts.length > 0)) {
    throw new Error('FONT_SCOPE_CHANGED');
  }
  if (data.fontInventory.length !== data.verifiedFonts.length) {
    throw new Error('FONT_SCOPE_CHANGED');
  }
  const licenses = buildVerifiedFontLicenseMap(data.verifiedFonts);
  const byName = new Map(data.fontInventory.map((item) => [item.name, item]));
  if (byName.size !== data.fontInventory.length) throw new Error('FONT_SCOPE_CHANGED');
  for (const font of data.verifiedFonts) {
    assertFontInventoryEntryMatches(byName, font);
  }
  return licenses;
}

async function readAndVerifyPackageManifest(archivePath: string, expectedSha256: string) {
  if (!hash.safeParse(expectedSha256).success) throw new Error('INVALID_PACKAGE_DIGEST');
  const bytes = await readBounded({ path: archivePath, limit: 386 * 1024 * 1024 });
  if (sha256Hex(bytes) !== expectedSha256) throw new Error('DELIVERY_BYTES_CHANGED');
  const manifest = (await readDeliveryArchive(bytes, 5000)).entries.get('manifest.json')?.buffer;
  if (!manifest || manifest.length > 4 * 1024 * 1024) throw new Error('INVALID_DELIVERY_MANIFEST');
  const data = RestoredManifestSchema.parse(JSON.parse(manifest.toString('utf8')));
  verifyLinkInventoryMatchesManifest(data);
  const verifiedFontLicenses = verifyFontInventoryMatchesManifest(data);
  return { bytes, manifest, data, verifiedFontLicenses };
}

// Local editor only. The package hash is supplied separately by get_delivery_package.
export async function restoreDownloadedDelivery(
  archivePath: string,
  expectedSha256: string,
  options: { destinationParent?: string } = {},
) {
  const { bytes, manifest, data, verifiedFontLicenses } = await readAndVerifyPackageManifest(archivePath, expectedSha256);

  const restored = await restoreDelivery(
    bytes,
    [
      { name: 'manifest.json', sha256: sha256Hex(manifest), sizeBytes: manifest.length },
      { name: `derivative-${data.runId}.indd`, ...data.indd },
      { name: `proof-${data.runId}.pdf`, ...data.pdf },
      ...data.linkInventory,
      ...data.fontInventory,
    ],
    {
      destinationParent: options.destinationParent,
      allowVerifiedFonts: data.fontsIncluded,
      verifiedFontLicenses,
    },
  );
  return {
    ...restored,
    sha256: expectedSha256,
    validationStatus: 'inventory-verified' as const,
    coverage: data.coverage,
    fontsIncluded: data.fontsIncluded,
    printReady: false as const,
    requiresNativeReopen: true as const,
    restoreKind: 'archive-extraction-only' as const,
    projectRestoreCompleted: false as const,
  };
}

async function verifyExtractedRootLinks(
  root: string,
  linkInventory: ReadonlyArray<{ name: string; sha256: string; sizeBytes: number; mtimeMs: number }>,
): Promise<string[]> {
  const linkDir = join(root, 'Links');
  const filesOnDisk = (await readdir(linkDir)).sort();
  if (filesOnDisk.length !== linkInventory.length) {
    throw new Error('DUAL_ROOT_LINK_COUNT_MISMATCH');
  }
  const extensions = new Set<string>();
  for (const item of linkInventory) {
    const fileName = item.name.slice('Links/'.length);
    let actualMtime = 0;
    const bytes = await readBounded({
      path: join(linkDir, fileName),
      limit: item.sizeBytes,
      captureTime: (ms) => { actualMtime = ms; },
    });
    const actualSha = sha256Hex(bytes);
    const findings = diagnoseLink(
      { sha256: item.sha256, mtimeMs: item.mtimeMs },
      [{ name: item.name, sha256: actualSha, mtimeMs: actualMtime }],
      { status: 'NORMAL', inside: true, name: item.name },
    );
    if (findings.length > 0) {
      throw new Error(`DUAL_ROOT_LINK_VERIFICATION_FAILED:${findings.join(',')}`);
    }
    extensions.add(extname(fileName).slice(1).toLowerCase());
  }
  return [...extensions].sort();
}

export async function verifyDualRootOfflinePackage(params: {
  packagePath: string;
  expectedSha256: string;
  rootParentA: string;
  rootParentB: string;
}) {
  const extractedA = await restoreDownloadedDelivery(params.packagePath, params.expectedSha256, {
    destinationParent: params.rootParentA,
  });
  const extractedB = await restoreDownloadedDelivery(params.packagePath, params.expectedSha256, {
    destinationParent: params.rootParentB,
  });
  if (extractedA.root === extractedB.root) {
    throw new Error('DUAL_ROOT_SEPARATION_REQUIRED');
  }
  const manifestRawA = await readBounded({ path: join(extractedA.root, 'manifest.json'), limit: 4 * 1024 * 1024 });
  const manifestRawB = await readBounded({ path: join(extractedB.root, 'manifest.json'), limit: 4 * 1024 * 1024 });
  if (sha256Hex(manifestRawA) !== sha256Hex(manifestRawB)) {
    throw new Error('DUAL_ROOT_MANIFEST_MISMATCH');
  }
  const manifestA = JSON.parse(manifestRawA.toString('utf8')) as z.infer<typeof RestoredManifestSchema>;
  const extA = await verifyExtractedRootLinks(extractedA.root, manifestA.linkInventory);
  const extB = await verifyExtractedRootLinks(extractedB.root, manifestA.linkInventory);
  if (extA.join(',') !== extB.join(',')) {
    throw new Error('DUAL_ROOT_EXTENSION_MISMATCH');
  }
  return {
    dualRootVerified: true as const,
    rootA: extractedA.root,
    rootB: extractedB.root,
    assetCount: manifestA.linkInventory.length,
    assetExtensions: extA,
    coverage: extractedA.coverage,
    fontsIncluded: extractedA.fontsIncluded,
    restoreKind: 'archive-extraction-only' as const,
    projectRestoreCompleted: false as const,
    requiresNativeReopen: true as const,
  };
}
