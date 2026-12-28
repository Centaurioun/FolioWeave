import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import {
  NativeArtifactMetadataSchema,
  type NativeArtifactMetadata,
} from '../../packages/contracts/src/index.ts';
import { LocalArtifactManifestSchema, LocalArtifactStore } from './artifact-store.ts';
import {
  MAX_VERIFIER_MANIFEST_BYTES,
  streamCopyAndHashPrivateFileWithIdentity,
  streamHashPrivateFileWithIdentity,
} from './backup-verifier.ts';
import { acquireLocalDataLease } from './local-backup.ts';
import { NativeJobStore } from './native-job-store.ts';

const ARTIFACT_MANIFEST = 'artifact-manifest-v1.json';
const QUARANTINE_MANIFEST = 'quarantine-manifest-v1.json';
const QUARANTINE_FORMAT = 'folioweave-artifact-quarantine-v1';
const ARTIFACT_KINDS = ['source', 'derivative', 'report'] as const;
const SAFE_ARTIFACT_ID = /^art_[a-f0-9-]{36}$/;
const ARTIFACT_BLOB_NAME = /^(art_[a-f0-9-]{36})\.blob$/;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024 * 1024;
const MAX_QUARANTINE_ENTRIES = 20_000;

export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export const QuarantineEntrySchema = z.object({
  artifactId: z.string().regex(SAFE_ARTIFACT_ID),
  kind: z.enum(ARTIFACT_KINDS),
  relativePath: z.string().min(1).max(160),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string().regex(HASH_PATTERN),
  quarantinedAt: z.string().datetime(),
}).strict();

export const QuarantineManifestSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal(QUARANTINE_FORMAT),
  quarantineId: z.string().uuid(),
  createdAt: z.string().datetime(),
  sourceDataRoot: z.string().min(1),
  quarantinedCount: z.number().int().nonnegative().max(MAX_QUARANTINE_ENTRIES),
  totalBytes: z.number().int().nonnegative(),
  entries: z.array(QuarantineEntrySchema).max(MAX_QUARANTINE_ENTRIES),
}).strict();

export type QuarantineEntry = z.infer<typeof QuarantineEntrySchema>;
export type QuarantineManifest = z.infer<typeof QuarantineManifestSchema>;

export interface QuarantineOrphansOptions {
  maxFileBytes?: number;
  now?: () => Date;
  /** Test seam to exercise EXDEV cross-volume copy-verify-unlink fallback deterministically. */
  forceCrossVolumeCopy?: boolean;
}

export interface QuarantineOrphansResult {
  quarantineId: string;
  quarantineDir: string;
  manifestPath: string;
  quarantinedCount: number;
  totalBytes: number;
  quarantinedArtifactIds: string[];
  entries: QuarantineEntry[];
}

export interface CleanupDerivativesResult {
  dataRoot: string;
  removedCount: number;
  removedArtifactIds: string[];
}

interface VerifiedOrphanCandidate {
  artifactId: string;
  kind: ArtifactKind;
  fileName: string;
  sourcePath: string;
  sizeBytes: number;
  sha256: string;
  dev: number;
  ino: number;
}

function ownedByCurrentUser(uid: number): boolean {
  return typeof process.getuid !== 'function' || uid === process.getuid();
}

function requireAbsolute(value: string, label: string): string {
  if (!value || !isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path`);
  }
  return resolve(value);
}

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isSupportedKind(kind: string): kind is ArtifactKind {
  return kind === 'source' || kind === 'derivative' || kind === 'report';
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : undefined;
}

async function syncDirectory(directoryPath: string): Promise<void> {
  const handle = await open(directoryPath, constants.O_RDONLY);
  try {
    await handle.sync();
  } catch (error) {
    const code = errorCode(error);
    if (code !== 'EINVAL' && code !== 'EBADF' && code !== 'EPERM' && code !== 'EROFS') {
      throw error;
    }
  } finally {
    await handle.close();
  }
}

async function requirePrivateDirectory(directoryPath: string, label: string): Promise<string> {
  const stat = await lstat(directoryPath);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || !ownedByCurrentUser(stat.uid)) {
    throw new Error(`${label} must be an owned private directory`);
  }
  return realpath(directoryPath);
}

async function requireExistingDirectory(directoryPath: string, label: string): Promise<string> {
  const stat = await lstat(directoryPath);
  if (stat.isSymbolicLink()) {
    const resolved = await realpath(directoryPath);
    const targetStat = await lstat(resolved);
    if (!targetStat.isDirectory()) {
      throw new Error(`${label} must be an existing directory`);
    }
    return resolved;
  }
  if (!stat.isDirectory()) {
    throw new Error(`${label} must be an existing directory`);
  }
  return realpath(directoryPath);
}

async function assertPathAbsent(targetPath: string, label: string): Promise<void> {
  try {
    await lstat(targetPath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  }
  throw new Error(`${label} already exists`);
}

async function readPrivateManifestFile(filePath: string): Promise<Buffer> {
  const before = await lstat(filePath);
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1 ||
    (before.mode & 0o077) !== 0 ||
    !ownedByCurrentUser(before.uid) ||
    before.size > MAX_VERIFIER_MANIFEST_BYTES
  ) {
    throw new Error('Artifact manifest is unsafe or exceeds size limit');
  }
  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = await handle.stat();
    if (
      !after.isFile() ||
      after.nlink !== 1 ||
      (after.mode & 0o077) !== 0 ||
      !ownedByCurrentUser(after.uid) ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      after.size > MAX_VERIFIER_MANIFEST_BYTES
    ) {
      throw new Error('Artifact manifest changed while being read');
    }
    const bytes = await handle.readFile();
    if (bytes.length !== after.size) {
      throw new Error('Artifact manifest changed while being read');
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

function parseArtifactManifest(bytes: Buffer): Map<ArtifactKind, Set<string>> {
  let records: NativeArtifactMetadata[];
  try {
    const raw = JSON.parse(bytes.toString('utf8')) as unknown;
    const parsed = LocalArtifactManifestSchema.parse(raw);
    records = parsed.artifacts.map((item) => NativeArtifactMetadataSchema.parse(item));
  } catch {
    throw new Error('Artifact manifest is invalid');
  }

  const seenIds = new Set<string>();
  const manifestedByKind = new Map<ArtifactKind, Set<string>>([
    ['source', new Set()],
    ['derivative', new Set()],
    ['report', new Set()],
  ]);

  for (const record of records) {
    if (!SAFE_ARTIFACT_ID.test(record.artifactId) || !isSupportedKind(record.kind) || seenIds.has(record.artifactId)) {
      throw new Error('Artifact manifest contains invalid or duplicate artifact identities');
    }
    seenIds.add(record.artifactId);
    manifestedByKind.get(record.kind)!.add(record.artifactId);
  }

  return manifestedByKind;
}

function assertPrivateRegularFile(stat: Stats, label: string): void {
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Refusing unsafe non-regular or symlink entry: ${label}`);
  }
  if (stat.nlink !== 1) {
    throw new Error(`Refusing hard-linked entry (nlink=${stat.nlink}): ${label}`);
  }
  if ((stat.mode & 0o077) !== 0 || !ownedByCurrentUser(stat.uid)) {
    throw new Error(`Refusing entry with non-private permissions or foreign ownership: ${label}`);
  }
}

async function moveVerifiedBlobToQuarantine(
  candidate: VerifiedOrphanCandidate,
  destinationPath: string,
  maxFileBytes: number,
  forceCrossVolumeCopy: boolean,
): Promise<void> {
  const beforeMove = await lstat(candidate.sourcePath);
  assertPrivateRegularFile(beforeMove, `objects/${candidate.kind}/${candidate.fileName}`);
  if (beforeMove.dev !== candidate.dev || beforeMove.ino !== candidate.ino || beforeMove.size !== candidate.sizeBytes) {
    throw new Error(`Orphan artifact changed before quarantine move: ${candidate.artifactId}`);
  }

  let needsCrossVolumeCopy = forceCrossVolumeCopy;
  if (!needsCrossVolumeCopy) {
    try {
      await rename(candidate.sourcePath, destinationPath);
    } catch (error) {
      if (errorCode(error) === 'EXDEV') {
        needsCrossVolumeCopy = true;
      } else {
        throw error;
      }
    }
  }

  if (needsCrossVolumeCopy) {
    const copied = await streamCopyAndHashPrivateFileWithIdentity(
      candidate.sourcePath,
      destinationPath,
      maxFileBytes,
      `objects/${candidate.kind}/${candidate.fileName}`,
    );
    if (copied.sizeBytes !== candidate.sizeBytes || copied.sha256 !== candidate.sha256) {
      await rm(destinationPath, { force: true }).catch(() => undefined);
      throw new Error(`Quarantine copy digest mismatch for ${candidate.artifactId}`);
    }
    await syncDirectory(dirname(destinationPath));

    const beforeUnlink = await lstat(candidate.sourcePath);
    assertPrivateRegularFile(beforeUnlink, `objects/${candidate.kind}/${candidate.fileName}`);
    if (beforeUnlink.dev !== candidate.dev || beforeUnlink.ino !== candidate.ino || beforeUnlink.size !== candidate.sizeBytes) {
      await rm(destinationPath, { force: true }).catch(() => undefined);
      throw new Error(`Orphan artifact changed before source unlink: ${candidate.artifactId}`);
    }
    await unlink(candidate.sourcePath);
  }

  await chmod(destinationPath, 0o600);
  await syncDirectory(dirname(destinationPath));
  await syncDirectory(dirname(candidate.sourcePath));
}

async function writeExclusivePrivateJson(filePath: string, payload: unknown): Promise<void> {
  const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  const handle = await open(
    filePath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await chmod(filePath, 0o600);
}

/**
 * Offline, lease-locked orphan artifact quarantine.
 *
 * Acquires the exclusive application data lease, independently re-verifies the
 * artifact manifest and every `objects/<kind>` directory under the lease, refuses
 * symlinks, hard links, non-private permissions, unexpected filenames, and existing
 * destinations, then moves verified unmanifested `art_<uuid>.blob` files into a new
 * `0700` quarantine directory with a `0600` `quarantine-manifest-v1.json`.
 */
export async function quarantineOrphanArtifacts(
  dataRoot: string,
  quarantineDir: string,
  options: QuarantineOrphansOptions = {},
): Promise<QuarantineOrphansResult> {
  const resolvedDataRoot = requireAbsolute(dataRoot, 'Data root');
  const resolvedQuarantineInput = requireAbsolute(quarantineDir, 'Quarantine directory');
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0 || maxFileBytes > DEFAULT_MAX_FILE_BYTES) {
    throw new Error('maxFileBytes must be a positive integer within supported bounds');
  }
  const now = options.now ?? (() => new Date());

  const lease = await acquireLocalDataLease(resolvedDataRoot, {
    createRoot: false,
    adjustRootPermissions: false,
  });

  try {
    const canonicalDataRoot = await requirePrivateDirectory(resolvedDataRoot, 'Data root');
    const quarantineParent = await requireExistingDirectory(dirname(resolvedQuarantineInput), 'Quarantine parent directory');
    const quarantineTarget = join(quarantineParent, basename(resolvedQuarantineInput));

    if (isWithin(canonicalDataRoot, quarantineTarget) || isWithin(quarantineTarget, canonicalDataRoot)) {
      throw new Error('Quarantine directory must be outside the data root');
    }
    await assertPathAbsent(quarantineTarget, 'Quarantine directory');

    const artifactsRoot = await requirePrivateDirectory(join(canonicalDataRoot, 'artifacts-v1'), 'Artifact store root');
    const manifestBytes = await readPrivateManifestFile(join(artifactsRoot, ARTIFACT_MANIFEST));
    const manifestedByKind = parseArtifactManifest(manifestBytes);

    const objectsRoot = await requirePrivateDirectory(join(artifactsRoot, 'objects'), 'Artifact objects root');
    const objectDirEntries = (await readdir(objectsRoot)).sort();
    for (const entryName of objectDirEntries) {
      if (!isSupportedKind(entryName)) {
        throw new Error(`Refusing unexpected entry in artifact objects root: objects/${entryName}`);
      }
    }

    const candidates: VerifiedOrphanCandidate[] = [];
    for (const kind of ARTIFACT_KINDS) {
      const kindDir = await requirePrivateDirectory(join(objectsRoot, kind), `Artifact ${kind} directory`);
      const expected = manifestedByKind.get(kind)!;
      const names = (await readdir(kindDir)).sort();
      for (const name of names) {
        const match = ARTIFACT_BLOB_NAME.exec(name);
        if (!match) {
          throw new Error(`Refusing non-matching filename in artifact store: objects/${kind}/${name}`);
        }
        const artifactId = match[1]!;
        const filePath = join(kindDir, name);
        const stat = await lstat(filePath);
        assertPrivateRegularFile(stat, `objects/${kind}/${name}`);

        if (expected.has(artifactId)) {
          continue;
        }

        if (candidates.length >= MAX_QUARANTINE_ENTRIES) {
          throw new Error(`Orphan count exceeds supported quarantine bound (${MAX_QUARANTINE_ENTRIES})`);
        }
        const hashed = await streamHashPrivateFileWithIdentity(
          filePath,
          maxFileBytes,
          `objects/${kind}/${name}`,
        );
        candidates.push({
          artifactId,
          kind,
          fileName: name,
          sourcePath: filePath,
          sizeBytes: hashed.sizeBytes,
          sha256: hashed.sha256,
          dev: hashed.dev,
          ino: hashed.ino,
        });
      }
    }

    await mkdir(quarantineTarget, { recursive: false, mode: 0o700 });
    await chmod(quarantineTarget, 0o700);
    let movedAny = false;
    try {
      const targetStat = await lstat(quarantineTarget);
      if (
        !targetStat.isDirectory() ||
        targetStat.isSymbolicLink() ||
        (targetStat.mode & 0o077) !== 0 ||
        !ownedByCurrentUser(targetStat.uid)
      ) {
        throw new Error('Quarantine directory permissions or identity verification failed');
      }

      const createdDirs = new Set<string>();
      const entries: QuarantineEntry[] = [];
      let totalBytes = 0;

      if (candidates.length > 0) {
        const quarantineObjectsDir = join(quarantineTarget, 'objects');
        await mkdir(quarantineObjectsDir, { recursive: false, mode: 0o700 });
        await chmod(quarantineObjectsDir, 0o700);

        for (const candidate of candidates) {
          const destKindDir = join(quarantineObjectsDir, candidate.kind);
          if (!createdDirs.has(destKindDir)) {
            await mkdir(destKindDir, { recursive: false, mode: 0o700 });
            await chmod(destKindDir, 0o700);
            createdDirs.add(destKindDir);
          }

          const destBlobPath = join(destKindDir, candidate.fileName);
          await assertPathAbsent(destBlobPath, `Quarantine destination blob ${candidate.fileName}`);
          await moveVerifiedBlobToQuarantine(
            candidate,
            destBlobPath,
            maxFileBytes,
            options.forceCrossVolumeCopy === true,
          );
          movedAny = true;

          const quarantinedAt = now().toISOString();
          entries.push({
            artifactId: candidate.artifactId,
            kind: candidate.kind,
            relativePath: `objects/${candidate.kind}/${candidate.fileName}`,
            sizeBytes: candidate.sizeBytes,
            sha256: candidate.sha256,
            quarantinedAt,
          });
          totalBytes += candidate.sizeBytes;
        }
        await syncDirectory(quarantineObjectsDir);
      }

      const quarantineId = randomUUID();
      const createdAt = now().toISOString();
      const manifest: QuarantineManifest = QuarantineManifestSchema.parse({
        schemaVersion: 1,
        format: QUARANTINE_FORMAT,
        quarantineId,
        createdAt,
        sourceDataRoot: canonicalDataRoot,
        quarantinedCount: entries.length,
        totalBytes,
        entries,
      });

      const manifestPath = join(quarantineTarget, QUARANTINE_MANIFEST);
      await writeExclusivePrivateJson(manifestPath, manifest);
      await syncDirectory(quarantineTarget);
      await syncDirectory(quarantineParent);

      return {
        quarantineId,
        quarantineDir: quarantineTarget,
        manifestPath,
        quarantinedCount: entries.length,
        totalBytes,
        quarantinedArtifactIds: entries.map((entry) => entry.artifactId),
        entries,
      };
    } catch (error) {
      if (!movedAny) {
        await rm(quarantineTarget, { recursive: true, force: true }).catch(() => undefined);
      }
      throw error;
    }
  } finally {
    await lease.release();
  }
}

/**
 * Offline, lease-locked derivative artifact cleanup.
 *
 * Acquires the exclusive application data lease, loads `NativeJobStore` from
 * `native-jobs-v1` (refusing if a writer lock is present), and runs
 * `LocalArtifactStore.cleanupEligibleDerivatives()` with a read-only job state
 * lookup callback so only `cleanupEligible` derivatives whose authoritative job
 * state is terminal (`succeeded` or `failed`) are removed.
 */
export async function cleanupOfflineEligibleDerivatives(dataRoot: string): Promise<CleanupDerivativesResult> {
  const resolvedDataRoot = requireAbsolute(dataRoot, 'Data root');
  const lease = await acquireLocalDataLease(resolvedDataRoot, {
    createRoot: false,
    adjustRootPermissions: false,
  });

  try {
    const canonicalDataRoot = await requirePrivateDirectory(resolvedDataRoot, 'Data root');
    const artifactsRoot = await requirePrivateDirectory(join(canonicalDataRoot, 'artifacts-v1'), 'Artifact store root');
    await readPrivateManifestFile(join(artifactsRoot, ARTIFACT_MANIFEST));

    const nativeJobsRoot = await requirePrivateDirectory(join(canonicalDataRoot, 'native-jobs-v1'), 'Native job store root');
    await assertPathAbsent(join(nativeJobsRoot, 'jobs.writer-lock'), 'Native job writer lock');

    const jobStore = new NativeJobStore(nativeJobsRoot);
    await jobStore.load();

    const artifactStore = new LocalArtifactStore(artifactsRoot, {
      jobStateLookup: async (jobId) => (await jobStore.get(jobId))?.state ?? null,
    });
    await artifactStore.load();

    const removedArtifactIds = (await artifactStore.cleanupEligibleDerivatives()).sort();
    return {
      dataRoot: canonicalDataRoot,
      removedCount: removedArtifactIds.length,
      removedArtifactIds,
    };
  } finally {
    await lease.release();
  }
}
