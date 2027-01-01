import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { chmod, link, lstat, mkdir, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { LocalArtifactManifestSchema } from '../artifact-store.ts';
import { observeLocalArtifactRoot } from '../local-artifact-observation.ts';
import {
  streamCopyAndHashPrivateFileWithIdentity,
  streamHashPrivateFileWithIdentity,
  type VerifiedFileIdentity,
} from '../backup-verifier.ts';
import {
  APPLICATION_RESTORE_STATE,
  DEFAULT_MAX_BYTES,
  MAX_MANIFEST_BYTES,
} from './backup-contracts.ts';
import {
  checkedLimit,
  digest,
  exists,
  isWithin,
  ownedByCurrentUser,
  readPrivateFile,
  requireAbsolute,
  requireDirectory,
  requirePrivateDirectory,
  syncDirectory,
  writePrivateFile,
} from './backup-fs.ts';
import { acquireLocalDataLease } from './local-data-lease.ts';

const ARTIFACT_KINDS = ['source', 'derivative', 'report'] as const;
const SAFE_ARTIFACT_ID = /^art_[a-f0-9-]{36}$/;
const ARTIFACT_BLOB_NAME = /^(art_[a-f0-9-]{36})\.blob$/;

type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export interface QuarantinedArtifactEntry {
  readonly artifactId: string;
  readonly kind: ArtifactKind;
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface QuarantineOrphanArtifactsResult {
  readonly quarantineId: string;
  readonly quarantineRoot: string;
  readonly manifestPath: string;
  readonly quarantinedCount: number;
  readonly totalBytes: number;
  readonly quarantinedIds: readonly string[];
  readonly entries: readonly QuarantinedArtifactEntry[];
}

export type QuarantineFaultPoint =
  | 'before-manifest-reverify'
  | 'before-move-blob'
  | 'force-exdev-on-rename'
  | 'after-exdev-copy-before-source-check'
  | 'before-rollback-blob';

export interface QuarantineFaultEvent {
  readonly point: QuarantineFaultPoint;
  readonly artifactId?: string;
  readonly index?: number;
}

export type QuarantineFaultHook = (event: QuarantineFaultEvent) => void | Promise<void>;

export interface QuarantineOrphanArtifactsOptions {
  readonly maxBytes?: number;
  readonly now?: () => Date;
  /** Deterministic fault points used by focused rollback/EXDEV/drift tests. */
  readonly fault?: QuarantineFaultHook;
}

interface CandidateOrphanBlob {
  readonly artifactId: string;
  readonly kind: ArtifactKind;
  readonly sourcePath: string;
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly dev: number;
  readonly ino: number;
}

interface MovedOrphanEntry {
  readonly candidate: CandidateOrphanBlob;
  readonly destPath: string;
}

function isSupportedArtifactKind(kind: string): kind is ArtifactKind {
  return kind === 'source' || kind === 'derivative' || kind === 'report';
}

function isPrivateSingleLinkFile(stat: Stats): boolean {
  if (stat.isSymbolicLink() || !stat.isFile()) return false;
  if (stat.nlink !== 1) return false;
  return ownedByCurrentUser(stat.uid) && (stat.mode & 0o077) === 0;
}

function assertSafePrivateOrphanStat(stat: Stats, label: string): void {
  if (!isPrivateSingleLinkFile(stat)) {
    throw new Error(`Unsafe orphan artifact entry: ${label}`);
  }
}

async function resolveQuarantineEndpoints(
  dataRoot: string,
  quarantineDestination: string,
  options: QuarantineOrphanArtifactsOptions,
): Promise<{ source: string; target: string; maxBytes: number }> {
  const maxBytes = checkedLimit(options.maxBytes ?? DEFAULT_MAX_BYTES, DEFAULT_MAX_BYTES, 'maxBytes');
  const source = await requirePrivateDirectory(dataRoot, 'application data root');
  const targetInput = requireAbsolute(quarantineDestination, 'quarantine destination');
  const targetParent = await requireDirectory(dirname(targetInput), 'quarantine parent');
  const target = join(targetParent, basename(targetInput));
  if (isWithin(source, target) || isWithin(target, source)) {
    throw new Error('Quarantine destination must be outside the data root');
  }
  if (await exists(target)) {
    throw new Error('Quarantine destination already exists');
  }
  return { source, target, maxBytes };
}

function parseManifestKnownArtifacts(manifestBytes: Buffer): {
  knownIds: Set<string>;
  knownByKind: Map<ArtifactKind, Set<string>>;
} {
  const manifest = LocalArtifactManifestSchema.parse(JSON.parse(manifestBytes.toString('utf8')));
  const knownIds = new Set<string>();
  const knownByKind = new Map<ArtifactKind, Set<string>>([
    ['source', new Set()],
    ['derivative', new Set()],
    ['report', new Set()],
  ]);
  for (const item of manifest.artifacts) {
    if (!SAFE_ARTIFACT_ID.test(item.artifactId)) {
      throw new Error('Artifact manifest contains invalid or duplicate entries');
    }
    if (!isSupportedArtifactKind(item.kind) || knownIds.has(item.artifactId)) {
      throw new Error('Artifact manifest contains invalid or duplicate entries');
    }
    knownIds.add(item.artifactId);
    knownByKind.get(item.kind)!.add(item.artifactId);
  }
  return { knownIds, knownByKind };
}

async function buildOrphanCandidate(params: {
  kindDir: string;
  name: string;
  artifactId: string;
  kind: ArtifactKind;
  remainingBytes: number;
}): Promise<CandidateOrphanBlob> {
  const { kindDir, name, artifactId, kind, remainingBytes } = params;
  const relativePath = `objects/${kind}/${name}`;
  const sourcePath = join(kindDir, name);
  assertSafePrivateOrphanStat(await lstat(sourcePath), relativePath);
  const identity = await streamHashPrivateFileWithIdentity(sourcePath, remainingBytes, relativePath);
  return {
    artifactId,
    kind,
    sourcePath,
    relativePath,
    sizeBytes: identity.sizeBytes,
    sha256: identity.sha256,
    dev: identity.dev,
    ino: identity.ino,
  };
}

async function scanOrphanCandidatesForKind(params: {
  objectsRoot: string;
  kind: ArtifactKind;
  knownIds: ReadonlySet<string>;
  expectedInKind: ReadonlySet<string>;
  maxBytes: number;
  runningTotalBytes: number;
}): Promise<{ candidates: CandidateOrphanBlob[]; nextTotalBytes: number }> {
  const { objectsRoot, kind, knownIds, expectedInKind, maxBytes } = params;
  let totalBytes = params.runningTotalBytes;
  const kindDir = await requirePrivateDirectory(join(objectsRoot, kind), `artifact ${kind} directory`);
  const names = (await readdir(kindDir)).sort();
  const candidates: CandidateOrphanBlob[] = [];
  for (const name of names) {
    const match = ARTIFACT_BLOB_NAME.exec(name);
    if (!match) throw new Error(`Unexpected non-blob entry in objects/${kind}: ${name}`);
    const artifactId = match[1]!;
    if (expectedInKind.has(artifactId)) continue;
    if (knownIds.has(artifactId)) throw new Error(`Artifact blob ${artifactId} is in wrong kind directory objects/${kind}`);
    const candidate = await buildOrphanCandidate({
      kindDir,
      name,
      artifactId,
      kind,
      remainingBytes: maxBytes - totalBytes,
    });
    totalBytes += candidate.sizeBytes;
    if (totalBytes > maxBytes) throw new Error('Orphan quarantine exceeds configured byte limit');
    candidates.push(candidate);
  }
  return { candidates, nextTotalBytes: totalBytes };
}

function matchesCandidateIdentity(stat: Stats, candidate: CandidateOrphanBlob): boolean {
  return stat.dev === candidate.dev && stat.ino === candidate.ino && stat.size === candidate.sizeBytes;
}

function isErrnoCode(error: unknown, code: string): boolean {
  if (!error || typeof error !== 'object') return false;
  return 'code' in error && error.code === code;
}

async function unlinkIfPresent(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    if (!isErrnoCode(error, 'ENOENT')) {
      // Best-effort cleanup; caller rethrows the primary error.
    }
  }
}

async function rmdirIfPresent(dirPath: string): Promise<void> {
  try {
    await rmdir(dirPath);
  } catch (error) {
    if (!isErrnoCode(error, 'ENOENT')) {
      // Best-effort cleanup; leave non-empty directories intact.
    }
  }
}

async function copyAcrossDevicesAndUnlink(params: {
  candidate: CandidateOrphanBlob;
  destPath: string;
  maxBytes: number;
  fault?: QuarantineFaultHook;
}): Promise<void> {
  const { candidate, destPath, maxBytes, fault } = params;
  try {
    const copied = await streamCopyAndHashPrivateFileWithIdentity(
      candidate.sourcePath,
      destPath,
      maxBytes,
      candidate.relativePath,
    );
    if (copied.sizeBytes !== candidate.sizeBytes || copied.sha256 !== candidate.sha256) {
      throw new Error(`Quarantine copy integrity check failed: ${candidate.artifactId}`);
    }
    await syncDirectory(dirname(destPath));
    await fault?.({ point: 'after-exdev-copy-before-source-check', artifactId: candidate.artifactId });
    const afterCopy = await lstat(candidate.sourcePath);
    if (afterCopy.dev !== candidate.dev || afterCopy.ino !== candidate.ino) {
      throw new Error(`Orphan artifact changed during quarantine copy: ${candidate.artifactId}`);
    }
    await unlink(candidate.sourcePath);
  } catch (error) {
    await unlinkIfPresent(destPath);
    throw error;
  }
}

async function moveOrphanBlobToQuarantine(params: {
  candidate: CandidateOrphanBlob;
  destPath: string;
  maxBytes: number;
  fault?: QuarantineFaultHook;
}): Promise<void> {
  const { candidate, destPath, maxBytes, fault } = params;
  const current = await lstat(candidate.sourcePath);
  assertSafePrivateOrphanStat(current, candidate.relativePath);
  if (!matchesCandidateIdentity(current, candidate)) {
    throw new Error(`Orphan artifact changed before quarantine: ${candidate.artifactId}`);
  }
  try {
    await fault?.({ point: 'force-exdev-on-rename', artifactId: candidate.artifactId });
    await rename(candidate.sourcePath, destPath);
    await chmod(destPath, 0o600);
  } catch (error) {
    if (!isErrnoCode(error, 'EXDEV')) throw error;
    await copyAcrossDevicesAndUnlink({ candidate, destPath, maxBytes, fault });
  }
}

function isSameFileIdentity(actual: VerifiedFileIdentity, expected: VerifiedFileIdentity): boolean {
  if (actual.dev !== expected.dev || actual.ino !== expected.ino) return false;
  return actual.sizeBytes === expected.sizeBytes && actual.sha256 === expected.sha256;
}

async function assertNoPendingRestoreState(dataRoot: string): Promise<void> {
  const restoreStatePath = join(dataRoot, APPLICATION_RESTORE_STATE);
  if (await exists(restoreStatePath)) {
    throw new Error(
      `Orphan artifact quarantine refused: ${APPLICATION_RESTORE_STATE} is present; complete restore reprovision first`,
    );
  }
}

async function readAndPinArtifactManifest(artifactsRoot: string): Promise<{
  manifestBytes: Buffer;
  manifestPin: VerifiedFileIdentity;
}> {
  const manifestPath = join(artifactsRoot, 'artifact-manifest-v1.json');
  const manifestPin = await streamHashPrivateFileWithIdentity(
    manifestPath,
    MAX_MANIFEST_BYTES,
    'artifact manifest',
  );
  const manifestBytes = await readPrivateFile(manifestPath, MAX_MANIFEST_BYTES, 'artifact manifest');
  const sameSize = manifestBytes.length === manifestPin.sizeBytes;
  const sameDigest = digest(manifestBytes) === manifestPin.sha256;
  if (!sameSize || !sameDigest) {
    throw new Error('Artifact manifest changed while scanning orphan candidates');
  }
  return { manifestBytes, manifestPin };
}

async function verifyArtifactManifestPin(
  artifactsRoot: string,
  expected: VerifiedFileIdentity,
): Promise<void> {
  const manifestPath = join(artifactsRoot, 'artifact-manifest-v1.json');
  const current = await streamHashPrivateFileWithIdentity(
    manifestPath,
    MAX_MANIFEST_BYTES,
    'artifact manifest',
  );
  if (!isSameFileIdentity(current, expected)) {
    throw new Error('Artifact manifest changed before orphan quarantine move execution');
  }
}

async function collectAllOrphanCandidates(
  artifactsRoot: string,
  maxBytes: number,
): Promise<{ candidates: CandidateOrphanBlob[]; totalBytes: number; manifestPin: VerifiedFileIdentity }> {
  const { manifestBytes, manifestPin } = await readAndPinArtifactManifest(artifactsRoot);
  const { knownIds, knownByKind } = parseManifestKnownArtifacts(manifestBytes);
  const objectsRoot = await requirePrivateDirectory(join(artifactsRoot, 'objects'), 'artifact objects directory');

  const candidates: CandidateOrphanBlob[] = [];
  let totalBytes = 0;
  for (const kind of ARTIFACT_KINDS) {
    const scanned = await scanOrphanCandidatesForKind({
      objectsRoot,
      kind,
      knownIds,
      expectedInKind: knownByKind.get(kind)!,
      maxBytes,
      runningTotalBytes: totalBytes,
    });
    candidates.push(...scanned.candidates);
    totalBytes = scanned.nextTotalBytes;
  }
  return { candidates, totalBytes, manifestPin };
}

async function initializeQuarantineTree(target: string): Promise<void> {
  await mkdir(target, { mode: 0o700 });
  await chmod(target, 0o700);
  const objectsDir = join(target, 'objects');
  await mkdir(objectsDir, { mode: 0o700 });
  await chmod(objectsDir, 0o700);
  for (const kind of ARTIFACT_KINDS) {
    const kindDir = join(objectsDir, kind);
    await mkdir(kindDir, { mode: 0o700 });
    await chmod(kindDir, 0o700);
  }
}

async function cleanupEmptyQuarantineTree(target: string): Promise<void> {
  const objectsDir = join(target, 'objects');
  for (const kind of ARTIFACT_KINDS) {
    await rmdirIfPresent(join(objectsDir, kind));
  }
  await rmdirIfPresent(objectsDir);
  await rmdirIfPresent(target);
}

async function syncQuarantineDirectories(artifactsRoot: string, target: string): Promise<void> {
  for (const kind of ARTIFACT_KINDS) {
    await syncDirectory(join(artifactsRoot, 'objects', kind));
    await syncDirectory(join(target, 'objects', kind));
  }
  await syncDirectory(join(target, 'objects'));
}

function toQuarantinedEntry(candidate: CandidateOrphanBlob): QuarantinedArtifactEntry {
  return {
    artifactId: candidate.artifactId,
    kind: candidate.kind,
    relativePath: candidate.relativePath,
    sizeBytes: candidate.sizeBytes,
    sha256: candidate.sha256,
  };
}

async function copyBackAcrossDevicesAndUnlink(
  candidate: CandidateOrphanBlob,
  destPath: string,
  maxBytes: number,
): Promise<void> {
  try {
    const copied = await streamCopyAndHashPrivateFileWithIdentity(
      destPath,
      candidate.sourcePath,
      maxBytes,
      candidate.relativePath,
    );
    if (copied.sizeBytes !== candidate.sizeBytes || copied.sha256 !== candidate.sha256) {
      throw new Error(`Rollback copy integrity check failed: ${candidate.artifactId}`);
    }
    await syncDirectory(dirname(candidate.sourcePath));
    await unlink(destPath);
  } catch (error) {
    if (!isErrnoCode(error, 'EEXIST')) {
      await unlinkIfPresent(candidate.sourcePath);
    }
    throw error;
  }
}

async function moveBlobBackToSource(
  entry: MovedOrphanEntry,
  maxBytes: number,
): Promise<void> {
  const { candidate, destPath } = entry;
  if (await exists(candidate.sourcePath)) {
    throw new Error(`Rollback refused: source path already exists for ${candidate.artifactId}`);
  }
  try {
    await link(destPath, candidate.sourcePath);
    await chmod(candidate.sourcePath, 0o600);
    await unlink(destPath);
  } catch (error) {
    if (!isErrnoCode(error, 'EXDEV')) throw error;
    await copyBackAcrossDevicesAndUnlink(candidate, destPath, maxBytes);
  }
}

async function writePartialRollbackManifest(params: {
  source: string;
  target: string;
  remainingEntries: readonly QuarantinedArtifactEntry[];
  rollbackErrors: readonly string[];
  now: () => Date;
}): Promise<string> {
  const { source, target, remainingEntries, rollbackErrors, now } = params;
  const manifestPath = join(target, 'quarantine-manifest-v1.json');
  const totalBytes = remainingEntries.reduce((sum, entry) => sum + entry.sizeBytes, 0);
  const manifestPayload = {
    schemaVersion: 1,
    format: 'folioweave-orphan-quarantine-v1',
    status: 'partial-rollback-failed',
    quarantineId: randomUUID(),
    createdAt: now().toISOString(),
    dataRoot: source,
    quarantinedCount: remainingEntries.length,
    totalBytes,
    entries: remainingEntries,
    rollbackError: rollbackErrors.join('; '),
  };
  await writePrivateFile(manifestPath, Buffer.from(JSON.stringify(manifestPayload, null, 2)));
  await syncDirectory(target);
  return manifestPath;
}

async function rollbackMovedOrphans(params: {
  moved: readonly MovedOrphanEntry[];
  source: string;
  artifactsRoot: string;
  target: string;
  maxBytes: number;
  moveError: unknown;
  options: QuarantineOrphanArtifactsOptions;
}): Promise<never> {
  const { moved, source, artifactsRoot, target, maxBytes, moveError, options } = params;
  const remaining: QuarantinedArtifactEntry[] = [];
  const rollbackErrors: string[] = [];

  for (let i = moved.length - 1; i >= 0; i -= 1) {
    const entry = moved[i]!;
    try {
      await options.fault?.({ point: 'before-rollback-blob', artifactId: entry.candidate.artifactId, index: i });
      await moveBlobBackToSource(entry, maxBytes);
    } catch (rollbackError) {
      remaining.push(toQuarantinedEntry(entry.candidate));
      rollbackErrors.push(rollbackError instanceof Error ? rollbackError.message : String(rollbackError));
    }
  }

  for (const kind of ARTIFACT_KINDS) {
    await syncDirectory(join(artifactsRoot, 'objects', kind));
  }

  if (remaining.length === 0) {
    await cleanupEmptyQuarantineTree(target);
    throw moveError;
  }

  remaining.reverse();
  await syncQuarantineDirectories(artifactsRoot, target);
  const manifestPath = await writePartialRollbackManifest({
    source,
    target,
    remainingEntries: remaining,
    rollbackErrors,
    now: options.now ?? (() => new Date()),
  });
  throw new Error(
    `Orphan artifact quarantine failed and rollback left ${remaining.length} blob(s) in quarantine; ` +
      `partial forensic manifest written at ${manifestPath}`,
    { cause: moveError },
  );
}

async function executeQuarantineMoves(params: {
  candidates: readonly CandidateOrphanBlob[];
  source: string;
  artifactsRoot: string;
  target: string;
  maxBytes: number;
  options: QuarantineOrphanArtifactsOptions;
}): Promise<QuarantinedArtifactEntry[]> {
  const { candidates, source, artifactsRoot, target, maxBytes, options } = params;
  const moved: MovedOrphanEntry[] = [];
  try {
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i]!;
      const destPath = join(target, 'objects', candidate.kind, `${candidate.artifactId}.blob`);
      await options.fault?.({ point: 'before-move-blob', artifactId: candidate.artifactId, index: i });
      await moveOrphanBlobToQuarantine({ candidate, destPath, maxBytes, fault: options.fault });
      moved.push({ candidate, destPath });
    }
    await syncQuarantineDirectories(artifactsRoot, target);
  } catch (moveError) {
    await rollbackMovedOrphans({ moved, source, artifactsRoot, target, maxBytes, moveError, options });
  }
  return moved.map((item) => toQuarantinedEntry(item.candidate));
}

/**
 * Moves unreferenced orphan artifact blobs out of an offline `dataRoot/artifacts-v1` store into
 * a fresh private quarantine directory under the exclusive local-data lease, preserving bytes
 * and writing a quarantine manifest without destructive deletion.
 */
export async function quarantineOrphanArtifacts(
  dataRoot: string,
  quarantineDestination: string,
  options: QuarantineOrphanArtifactsOptions = {},
): Promise<QuarantineOrphanArtifactsResult> {
  const { source, target, maxBytes } = await resolveQuarantineEndpoints(dataRoot, quarantineDestination, options);
  const lease = await acquireLocalDataLease(source, { adjustRootPermissions: false });
  try {
    await assertNoPendingRestoreState(source);
    const artifactsRoot = await requirePrivateDirectory(join(source, 'artifacts-v1'), 'artifact store');
    const { candidates, totalBytes, manifestPin } = await collectAllOrphanCandidates(artifactsRoot, maxBytes);
    await options.fault?.({ point: 'before-manifest-reverify' });
    await verifyArtifactManifestPin(artifactsRoot, manifestPin);
    await initializeQuarantineTree(target);

    const entries = await executeQuarantineMoves({
      candidates,
      source,
      artifactsRoot,
      target,
      maxBytes,
      options,
    });

    const quarantineId = randomUUID();
    const manifestPath = join(target, 'quarantine-manifest-v1.json');
    const manifestPayload = {
      schemaVersion: 1,
      format: 'folioweave-orphan-quarantine-v1',
      quarantineId,
      createdAt: (options.now ?? (() => new Date()))().toISOString(),
      dataRoot: source,
      quarantinedCount: entries.length,
      totalBytes,
      entries,
    };
    await writePrivateFile(manifestPath, Buffer.from(JSON.stringify(manifestPayload, null, 2)));
    await syncDirectory(target);

    const postCheck = await observeLocalArtifactRoot(artifactsRoot);
    if (postCheck.orphanFileIds.length > 0) {
      throw new Error('Orphan artifact quarantine verification failed: orphan blobs remain');
    }

    return {
      quarantineId,
      quarantineRoot: target,
      manifestPath,
      quarantinedCount: entries.length,
      totalBytes,
      quarantinedIds: entries.map((entry) => entry.artifactId),
      entries,
    };
  } finally {
    await lease.release();
  }
}
