import { lstat, realpath } from 'node:fs/promises';
import { extname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { SUPPORTED_NON_FONT_LINK_EXTENSIONS } from '../../../packages/contracts/src/r14/native-composition-delivery.ts';
import { readBounded, sha256Hex, verifyArtifactDigestAndSize } from './delivery-files.ts';
import { compareDeliveryInventory, MAX_DELIVERY_INVENTORY_ENTRIES } from './delivery-inventory.ts';
import { restoreDelivery, type PackageEntry } from './restore-delivery.ts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const artifact = z.object({ sha256: hash, sizeBytes: z.number().int().positive() });
const linkExtPattern = SUPPORTED_NON_FONT_LINK_EXTENSIONS.join('|');
const referenceEntryNamePattern = new RegExp(
  `^(?:Links\\/[^/]+\\.(?:${linkExtPattern})|[^/]+\\.(?:indd|pdf))$`,
  'i',
);

// Local recovery only. Historical production folders lack signed job receipts
// and ZIP timestamps can be rounded. Do not promote them to native evidence.
const recoveryRequest = z.object({
  path: z.string().min(1),
  sha256: hash,
  referenceRoot: z.string().min(1),
  manifestSha256: hash,
}).strict();

const referenceManifest = z.object({
  fontsIncluded: z.literal(false),
  printReady: z.literal(false),
  expected: z.array(artifact.extend({
    name: z.string().max(255).regex(referenceEntryNamePattern),
  }).strict()).min(2).max(MAX_DELIVERY_INVENTORY_ENTRIES),
});

async function checkedDirectory(dirPath: string): Promise<string> {
  const info = await lstat(dirPath);
  const owned = info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid?.();
  if (!owned || (info.mode & 0o022) !== 0 || !isAbsolute(dirPath) || await realpath(dirPath) !== dirPath) {
    throw new Error('INVALID_REFERENCE_ROOT');
  }
  return [info.dev, info.ino, info.ctimeMs].join('-');
}

function parseReferenceManifest(manifest: Buffer) {
  const { expected } = referenceManifest.parse(JSON.parse(manifest.toString('utf8')));
  const docs = expected.filter((row) => !row.name.startsWith('Links/'));
  const hasDocs = docs.length === 2 && docs.some((r) => /\.indd$/i.test(r.name)) && docs.some((r) => /\.pdf$/i.test(r.name));
  if (!hasDocs || !compareDeliveryInventory(expected, expected).ok) {
    throw new Error('INVALID_REFERENCE_INVENTORY');
  }
  return expected;
}

function assertValidLinkTimestamp(mtimeMs: number | undefined): number {
  if (mtimeMs === undefined || !Number.isSafeInteger(mtimeMs)) {
    throw new Error('INVALID_LINK_DATE');
  }
  if (mtimeMs < Date.UTC(1980, 0) || mtimeMs >= Date.UTC(2108, 0)) {
    throw new Error('INVALID_LINK_DATE');
  }
  return mtimeMs;
}

async function referenceInventory(root: string, manifestSha256: string): Promise<{
  inventory: PackageEntry[];
  coveredExtensions: string[];
}> {
  const links = join(root, 'Links');
  const initial = await checkedDirectory(root);
  const folder = await checkedDirectory(links);
  const manifest = await readBounded({ path: join(root, 'manifest.json'), limit: 1024 * 1024 });
  if (sha256Hex(manifest) !== manifestSha256) throw new Error('REFERENCE_MANIFEST_CHANGED');
  const expected = parseReferenceManifest(manifest);
  const inventory: PackageEntry[] = [{ name: 'manifest.json', sha256: manifestSha256, sizeBytes: manifest.length }];
  const extensions = new Set<string>();
  let remaining = 385 * 1024 * 1024 - manifest.length;
  for (const entry of expected) {
    if (entry.sizeBytes > remaining) throw new Error('REFERENCE_TOO_LARGE');
    remaining -= entry.sizeBytes;
    let mtimeMs: number | undefined;
    const isLink = entry.name.startsWith('Links/');
    const bytes = await readBounded({
      path: join(root, entry.name),
      limit: Math.min(entry.sizeBytes, 128 * 1024 * 1024),
      captureTime: (time) => { if (isLink) mtimeMs = time; },
    });
    verifyArtifactDigestAndSize({ bytes, sha256: entry.sha256, size: entry.sizeBytes });
    if (isLink) {
      assertValidLinkTimestamp(mtimeMs);
      extensions.add(extname(entry.name).slice(1).toLowerCase());
    }
    inventory.push({ ...entry, mtimeMs });
  }
  if (await checkedDirectory(root) !== initial || await checkedDirectory(links) !== folder) {
    throw new Error('REFERENCE_FOLDER_CHANGED');
  }
  return { inventory, coveredExtensions: [...extensions].sort() };
}

export async function restoreReferenceCopy(input: unknown) {
  const request = recoveryRequest.parse(input);
  const { inventory, coveredExtensions } = await referenceInventory(request.referenceRoot, request.manifestSha256);
  const bytes = await readBounded({ path: request.path, limit: 386 * 1024 * 1024 });
  if (sha256Hex(bytes) !== request.sha256) throw new Error('DELIVERY_BYTES_CHANGED');
  const restored = await restoreDelivery(bytes, inventory);
  return {
    ...restored,
    sha256: request.sha256,
    manifestSha256: request.manifestSha256,
    validationStatus: 'inventory-verified',
    dateSource: 'reference-copy',
    requiresNativeReopen: true,
    nativeVerified: false,
    printReady: false,
    fontsIncluded: false,
    assetCount: inventory.filter((item) => item.name.startsWith('Links/')).length,
    coveredExtensions,
    restoreKind: 'archive-extraction-only' as const,
    projectRestoreCompleted: false as const,
  };
}
