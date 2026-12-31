import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { readBounded, sha256Hex, verifyArtifactDigestAndSize } from './delivery-files.ts';
import { compareDeliveryInventory } from './delivery-inventory.ts';
import { restoreDelivery, type PackageEntry } from './restore-delivery.ts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const artifact = z.object({ sha256: hash, sizeBytes: z.number().int().positive() });

// Local recovery only. Historical production folders lack signed job receipts
// and ZIP timestamps can be rounded. Do not promote them to native evidence.
const recoveryRequest = z.object({
  path: z.string().min(1), sha256: hash, referenceRoot: z.string().min(1), manifestSha256: hash,
}).strict();
const referenceManifest = z.object({
  fontsIncluded: z.literal(false), printReady: z.literal(false),
  expected: z.array(artifact.extend({
    name: z.string().max(255).regex(/^(?:Links\/[^/]+\.(?:png|jpe?g|pdf|ai|psd|tiff?)|[^/]+\.(?:indd|pdf))$/i),
  }).strict()).min(2).max(502),
});

async function checkedDirectory(path: string) {
  const info = await lstat(path);
  const owned = info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o022);
  if (!owned || !isAbsolute(path) || await realpath(path) !== path) throw new Error('INVALID_REFERENCE_ROOT');
  return [info.dev, info.ino, info.ctimeMs].join('-');
}

function parseReferenceManifest(manifest: Buffer) {
  const { expected } = referenceManifest.parse(JSON.parse(manifest.toString('utf8')));
  const docs = expected.filter(row => !row.name.startsWith('Links/'));
  if (docs.length !== 2 || !docs.some(r => /\.indd$/i.test(r.name)) || !docs.some(r => /\.pdf$/i.test(r.name)) ||
      !compareDeliveryInventory(expected,expected).ok) throw new Error('INVALID_REFERENCE_INVENTORY');
  return expected;
}

async function referenceInventory(root: string, manifestSha256: string) {
  const links = join(root, 'Links');
  const initial = await checkedDirectory(root);
  const folder = await checkedDirectory(links);
  const manifest = await readBounded({path: join(root,'manifest.json'),limit: 1024 * 1024});
  if (sha256Hex(manifest) !== manifestSha256) throw new Error('REFERENCE_MANIFEST_CHANGED');
  const expected = parseReferenceManifest(manifest);
  const inventory: PackageEntry[] = [{name:'manifest.json',sha256:manifestSha256,sizeBytes:manifest.length}];
  let remaining = 385 * 1024 * 1024 - manifest.length;
  for (const entry of expected) {
    if (entry.sizeBytes > remaining) throw new Error('REFERENCE_TOO_LARGE');
    remaining -= entry.sizeBytes;
    let mtimeMs: number | undefined;
    const bytes = await readBounded({path:join(root,entry.name),limit:Math.min(entry.sizeBytes,128*1024*1024),
      captureTime: time => { if (entry.name.startsWith('Links/')) mtimeMs=time; }});
    verifyArtifactDigestAndSize({bytes,sha256:entry.sha256,size:entry.sizeBytes});
    inventory.push({...entry,mtimeMs});
  }
  if (await checkedDirectory(root) !== initial || await checkedDirectory(links) !== folder)
    throw new Error('REFERENCE_FOLDER_CHANGED');
  return inventory;
}

export async function restoreReferenceCopy(input: unknown) {
  const request = recoveryRequest.parse(input);
  const inventory = await referenceInventory(request.referenceRoot,request.manifestSha256);
  const bytes = await readBounded({path:request.path,limit:386*1024*1024});
  if (sha256Hex(bytes) !== request.sha256) throw new Error('DELIVERY_BYTES_CHANGED');
  const restored = await restoreDelivery(bytes,inventory);
  return {...restored,sha256:request.sha256,manifestSha256:request.manifestSha256,
    validationStatus:'inventory-verified',dateSource:'reference-copy',requiresNativeReopen:true,
    nativeVerified:false,printReady:false,fontsIncluded:false};
}
