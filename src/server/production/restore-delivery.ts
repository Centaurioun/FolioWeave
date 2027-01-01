import { lstat, mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { readValidatedZipArchive } from '../../../packages/idml-core/src/zip-reader.ts';
import {
  compareDeliveryInventory,
  type DeliveryInventoryEntry,
  type DeliveryInventoryOptions,
} from './delivery-inventory.ts';
import { isValidLinkMtimeMs, readBounded, sha256Hex } from './delivery-files.ts';

export type PackageEntry = DeliveryInventoryEntry & { mtimeMs?: number };

export interface RestoreDeliveryOptions extends DeliveryInventoryOptions {
  readonly destinationParent?: string;
}

export function readDeliveryArchive(bytes: Buffer, maxEntries: number) {
  return readValidatedZipArchive(bytes, {
    archiveLabel: 'DELIVERY',
    maxCompressedBytes: 386 * 1024 * 1024,
    maxUncompressedBytes: 385 * 1024 * 1024,
    maxSingleEntryUncompressedBytes: 128 * 1024 * 1024,
    maxEntries,
    maxCompressionRatio: 1,
  });
}

async function resolveExtractionParent(destinationParent: string | undefined): Promise<string> {
  if (destinationParent === undefined) return realpath(tmpdir());
  if (!isAbsolute(destinationParent)) throw new Error('INVALID_RESTORE_PARENT');
  const canonical = await realpath(destinationParent);
  const info = await lstat(canonical);
  const owned = info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid?.();
  if (!owned || (info.mode & 0o077) !== 0 || canonical !== resolve(destinationParent)) {
    throw new Error('INVALID_RESTORE_PARENT');
  }
  return canonical;
}

async function writeAndVerifyExtractedFile(
  root: string,
  row: PackageEntry,
  data: Buffer,
): Promise<{ isDatedLink: boolean; isVerifiedFont: boolean }> {
  const path = join(root, row.name);
  const isDatedLink = row.name.startsWith('Links/');
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(data);
    if (isDatedLink) {
      if (!isValidLinkMtimeMs(row.mtimeMs)) throw new Error('INVALID_LINK_DATE');
      await file.utimes(new Date(row.mtimeMs), new Date(row.mtimeMs));
    }
  } finally {
    await file.close();
  }
  // Verify what a new reader resolves by path after closing the output handle.
  let actualTime: number | undefined;
  if (await realpath(path) !== path) throw new Error('DELIVERY_PATH_CHANGED');
  const bytes = await readBounded({ path, limit: row.sizeBytes, captureTime: ms => { actualTime = ms; } });
  if (bytes.length !== row.sizeBytes || sha256Hex(bytes) !== row.sha256) throw new Error('DELIVERY_BYTES_CHANGED');
  if (isDatedLink && actualTime !== row.mtimeMs) throw new Error('LINK_RESTORE_FAILED');
  return { isDatedLink, isVerifiedFont: row.name.startsWith('Document fonts/') };
}

// The inventory must come from the trusted producer, never from an unverified ZIP.
export async function restoreDelivery(
  bytes: Buffer,
  expected: readonly PackageEntry[],
  options: RestoreDeliveryOptions = {},
) {
  if (!expected.length || !compareDeliveryInventory(expected, expected, options).ok) {
    throw new Error('INVALID_DELIVERY_NAMES');
  }
  const archive = await readDeliveryArchive(bytes, expected.length);
  const observed = [...archive.entries.values()].map((entry) => ({
    name: entry.path,
    sizeBytes: entry.buffer.length,
    sha256: sha256Hex(entry.buffer),
  }));
  const comparison = compareDeliveryInventory(expected, observed, options);
  if (!comparison.ok) throw new Error('DELIVERY_INVENTORY_CHANGED');

  const parent = await resolveExtractionParent(options.destinationParent);
  const root = await mkdtemp(join(parent, 'fw-delivery-'));
  try {
    await mkdir(join(root, 'Links'), { mode: 0o700 });
    const hasFontEntries = expected.some((row) => row.name.startsWith('Document fonts/'));
    if (hasFontEntries) {
      await mkdir(join(root, 'Document fonts'), { mode: 0o700 });
    }
    let datedLinks = 0;
    let verifiedFontEntries = 0;
    for (const row of expected) {
      const data = archive.entries.get(row.name)?.buffer;
      if (!data) throw new Error('MISSING_DELIVERY_ENTRY');
      const outcome = await writeAndVerifyExtractedFile(root, row, data);
      if (outcome.isDatedLink) datedLinks += 1;
      if (outcome.isVerifiedFont) verifiedFontEntries += 1;
    }
    return {
      root,
      verifiedEntries: observed.length,
      datedLinks,
      fontsIncluded: verifiedFontEntries > 0,
      relocationVerified: false as const,
      restoreKind: 'archive-extraction-only' as const,
      projectRestoreCompleted: false as const,
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
