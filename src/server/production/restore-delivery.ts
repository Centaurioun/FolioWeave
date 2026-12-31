import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readValidatedZipArchive } from '../../../packages/idml-core/src/zip-reader.ts';
import { compareDeliveryInventory, type DeliveryInventoryEntry } from './delivery-inventory.ts';
import { diagnoseLink } from './link-evidence.ts';

export type PackageEntry = DeliveryInventoryEntry & { mtimeMs?: number };
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export function readDeliveryArchive(bytes: Buffer, maxEntries: number) {
  return readValidatedZipArchive(bytes, {
    archiveLabel: 'DELIVERY', maxCompressedBytes: 386 * 1024 * 1024, maxUncompressedBytes: 385 * 1024 * 1024,
    maxSingleEntryUncompressedBytes: 128 * 1024 * 1024, maxEntries, maxCompressionRatio: 1,
  });
}

// The inventory must come from the trusted producer, never from an unverified ZIP.
export async function restoreDelivery(bytes: Buffer, expected: readonly PackageEntry[]) {
  if (!expected.length || !compareDeliveryInventory(expected, expected).ok) throw new Error('INVALID_DELIVERY_NAMES');
  const archive = await readDeliveryArchive(bytes,expected.length);
  const observed = [...archive.entries.values()].map(entry => ({
    name: entry.path, sizeBytes: entry.buffer.length, sha256: digest(entry.buffer),
  }));
  if (!compareDeliveryInventory(expected, observed).ok) throw new Error('DELIVERY_INVENTORY_CHANGED');
  const root = await mkdtemp(join(tmpdir(), 'fw-delivery-'));
  try {
    await mkdir(join(root, 'Links'), { mode: 0o700 });
    let datedLinks = 0;
    for (const row of expected) {
      const data = archive.entries.get(row.name)?.buffer;
      if (!data) throw new Error('MISSING_DELIVERY_ENTRY');
      const file = await open(join(root, row.name), 'wx+', 0o600);
      try {
        await file.writeFile(data);
        const actual = Buffer.alloc(data.length);
        const read = await file.read(actual, 0, actual.length, 0);
        const sha256 = digest(actual);
        if (read.bytesRead !== row.sizeBytes || sha256 !== row.sha256) throw new Error('DELIVERY_BYTES_CHANGED');
        if (!row.name.startsWith('Links/')) continue;
        const time = row.mtimeMs;
        if (!Number.isSafeInteger(time) || time === undefined || time < Date.UTC(1980,0) || time >= Date.UTC(2108,0)) {
          throw new Error('INVALID_LINK_DATE');
        }
        await file.utimes(new Date(time), new Date(time));
        const mtimeMs = Math.round((await file.stat()).mtimeMs);
        const findings = diagnoseLink({sha256:row.sha256,mtimeMs:time}, [{name:row.name,sha256,mtimeMs}]);
        if (findings.some(f => f !== 'unmeasured')) throw new Error('LINK_RESTORE_FAILED');
        datedLinks++;
      } finally {
        await file.close();
      }
    }
    return { root, verifiedEntries: observed.length, datedLinks, relocationVerified: false as const };
  } catch (error) {
    await rm(root, { recursive:true, force:true });
    throw error;
  }
}
