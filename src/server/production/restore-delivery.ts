import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { readValidatedZipArchive } from '../../../packages/idml-core/src/zip-reader.ts';
import {
  compareDeliveryInventory,
  type DeliveryInventoryEntry,
  type DeliveryInventoryOptions,
} from './delivery-inventory.ts';
import { diagnoseLink } from './link-evidence.ts';

export type PackageEntry = DeliveryInventoryEntry & { mtimeMs?: number };

export interface RestoreDeliveryOptions extends DeliveryInventoryOptions {
  readonly destinationParent?: string;
}

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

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

function isValidLinkTimestamp(time: number | undefined): time is number {
  if (time === undefined || !Number.isSafeInteger(time)) return false;
  return time >= Date.UTC(1980, 0) && time < Date.UTC(2108, 0);
}

async function resolveExtractionParent(destinationParent: string | undefined): Promise<string> {
  if (!destinationParent) return tmpdir();
  if (!isAbsolute(destinationParent)) throw new Error('INVALID_RESTORE_PARENT');
  const canonical = await realpath(destinationParent);
  const info = await lstat(canonical);
  const owned = info.isDirectory() && !info.isSymbolicLink() && info.uid === process.getuid?.();
  if (!owned || (info.mode & 0o077) !== 0) {
    throw new Error('INVALID_RESTORE_PARENT');
  }
  return canonical;
}

async function writeAndVerifyExtractedFile(
  root: string,
  row: PackageEntry,
  data: Buffer,
): Promise<{ isDatedLink: boolean; isVerifiedFont: boolean }> {
  const file = await open(join(root, row.name), 'wx+', 0o600);
  try {
    await file.writeFile(data);
    const actual = Buffer.alloc(data.length);
    const read = await file.read(actual, 0, actual.length, 0);
    const sha256 = digest(actual);
    if (read.bytesRead !== row.sizeBytes || sha256 !== row.sha256) {
      throw new Error('DELIVERY_BYTES_CHANGED');
    }
    if (row.name.startsWith('Document fonts/')) {
      return { isDatedLink: false, isVerifiedFont: true };
    }
    if (!row.name.startsWith('Links/')) {
      return { isDatedLink: false, isVerifiedFont: false };
    }
    if (!isValidLinkTimestamp(row.mtimeMs)) {
      throw new Error('INVALID_LINK_DATE');
    }
    await file.utimes(new Date(row.mtimeMs), new Date(row.mtimeMs));
    const mtimeMs = Math.round((await file.stat()).mtimeMs);
    const findings = diagnoseLink({ sha256: row.sha256, mtimeMs: row.mtimeMs }, [{ name: row.name, sha256, mtimeMs }]);
    if (findings.some((f) => f !== 'unmeasured')) {
      throw new Error('LINK_RESTORE_FAILED');
    }
    return { isDatedLink: true, isVerifiedFont: false };
  } finally {
    await file.close();
  }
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
    sha256: digest(entry.buffer),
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
