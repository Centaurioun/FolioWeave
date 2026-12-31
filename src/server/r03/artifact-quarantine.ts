import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { chmod, lstat, mkdir, readdir, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { LocalArtifactManifestSchema } from '../artifact-store.ts';
import { observeLocalArtifactRoot } from '../local-artifact-observation.ts';
import {
  streamCopyAndHashPrivateFileWithIdentity,
  streamHashPrivateFileWithIdentity,
} from '../backup-verifier.ts';
import { DEFAULT_MAX_BYTES, MAX_MANIFEST_BYTES } from './backup-contracts.ts';
import {
  checkedLimit,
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
const CONTENT_BLOB_NAME = /^([a-f0-9]{64})\.blob$/;
const SHARD_PREFIX_NAME = /^[a-f0-9]{2}$/;

type ArtifactKind = (typeof ARTIFACT_KINDS)[number];
type QuarantineArtifactKind = ArtifactKind | 'sha256';

export interface QuarantinedArtifactEntry {
  readonly artifactId: string;
  readonly kind: QuarantineArtifactKind;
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

export interface QuarantineOrphanArtifactsOptions {
  readonly maxBytes?: number;
  readonly now?: () => Date;
}

interface CandidateOrphanBlob {
  readonly artifactId: string;
  readonly kind: QuarantineArtifactKind;
  readonly sourcePath: string;
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly dev: number;
  readonly ino: number;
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
  knownContentSha256: Set<string>;
} {
  const manifest = LocalArtifactManifestSchema.parse(JSON.parse(manifestBytes.toString('utf8')));
  const knownIds = new Set<string>();
  const knownByKind = new Map<ArtifactKind, Set<string>>([
    ['source', new Set()],
    ['derivative', new Set()],
    ['report', new Set()],
  ]);
  const knownContentSha256 = new Set<string>();
  for (const item of manifest.artifacts) {
    if (!SAFE_ARTIFACT_ID.test(item.artifactId)) {
      throw new Error('Artifact manifest contains invalid or duplicate entries');
    }
    if (!isSupportedArtifactKind(item.kind) || knownIds.has(item.artifactId)) {
      throw new Error('Artifact manifest contains invalid or duplicate entries');
    }
    knownIds.add(item.artifactId);
    if (item.storageLayout === 'content-addressed-sha256') {
      knownContentSha256.add(item.sha256);
    } else {
      knownByKind.get(item.kind)!.add(item.artifactId);
    }
  }
  return { knownIds, knownByKind, knownContentSha256 };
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

async function scanOrphanCandidatesForSha256(params: {
  objectsRoot: string;
  knownContentSha256: ReadonlySet<string>;
  maxBytes: number;
  runningTotalBytes: number;
}): Promise<{ candidates: CandidateOrphanBlob[]; nextTotalBytes: number }> {
  const { objectsRoot, knownContentSha256, maxBytes } = params;
  let totalBytes = params.runningTotalBytes;
  const shaRootPath = join(objectsRoot, 'sha256');
  let shaRoot: string;
  try {
    shaRoot = await requirePrivateDirectory(shaRootPath, 'artifact sha256 directory');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { candidates: [], nextTotalBytes: totalBytes };
    }
    throw error;
  }
  const shards = (await readdir(shaRoot)).sort();
  const candidates: CandidateOrphanBlob[] = [];
  for (const shard of shards) {
    if (!SHARD_PREFIX_NAME.test(shard)) {
      throw new Error(`Unexpected non-shard entry in objects/sha256: ${shard}`);
    }
    const shardDir = await requirePrivateDirectory(join(shaRoot, shard), `artifact sha256 shard ${shard}`);
    const names = (await readdir(shardDir)).sort();
    for (const name of names) {
      const match = CONTENT_BLOB_NAME.exec(name);
      if (!match || !match[1]!.startsWith(shard)) {
        throw new Error(`Unexpected non-blob entry in objects/sha256/${shard}: ${name}`);
      }
      const digest = match[1]!;
      if (knownContentSha256.has(digest)) continue;
      const relativePath = `objects/sha256/${shard}/${name}`;
      const sourcePath = join(shardDir, name);
      assertSafePrivateOrphanStat(await lstat(sourcePath), relativePath);
      const identity = await streamHashPrivateFileWithIdentity(sourcePath, maxBytes - totalBytes, relativePath);
      totalBytes += identity.sizeBytes;
      if (totalBytes > maxBytes) throw new Error('Orphan quarantine exceeds configured byte limit');
      candidates.push({
        artifactId: `sha256:${digest}`,
        kind: 'sha256',
        sourcePath,
        relativePath,
        sizeBytes: identity.sizeBytes,
        sha256: identity.sha256,
        dev: identity.dev,
        ino: identity.ino,
      });
    }
  }
  return { candidates, nextTotalBytes: totalBytes };
}

function matchesCandidateIdentity(stat: Stats, candidate: CandidateOrphanBlob): boolean {
  return stat.dev === candidate.dev && stat.ino === candidate.ino && stat.size === candidate.sizeBytes;
}

async function copyAcrossDevicesAndUnlink(
  candidate: CandidateOrphanBlob,
  destPath: string,
  maxBytes: number,
): Promise<void> {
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
  const afterCopy = await lstat(candidate.sourcePath);
  if (afterCopy.dev !== candidate.dev || afterCopy.ino !== candidate.ino) {
    throw new Error(`Orphan artifact changed during quarantine copy: ${candidate.artifactId}`);
  }
  await unlink(candidate.sourcePath);
}

async function moveOrphanBlobToQuarantine(
  candidate: CandidateOrphanBlob,
  destPath: string,
  maxBytes: number,
): Promise<void> {
  const current = await lstat(candidate.sourcePath);
  assertSafePrivateOrphanStat(current, candidate.relativePath);
  if (!matchesCandidateIdentity(current, candidate)) {
    throw new Error(`Orphan artifact changed before quarantine: ${candidate.artifactId}`);
  }
  try {
    await rename(candidate.sourcePath, destPath);
    await chmod(destPath, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await copyAcrossDevicesAndUnlink(candidate, destPath, maxBytes);
  }
}

async function collectAllOrphanCandidates(
  artifactsRoot: string,
  maxBytes: number,
): Promise<{ candidates: CandidateOrphanBlob[]; totalBytes: number }> {
  const manifestBytes = await readPrivateFile(
    join(artifactsRoot, 'artifact-manifest-v1.json'),
    MAX_MANIFEST_BYTES,
    'artifact manifest',
  );
  const { knownIds, knownByKind, knownContentSha256 } = parseManifestKnownArtifacts(manifestBytes);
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
  const shaScanned = await scanOrphanCandidatesForSha256({
    objectsRoot,
    knownContentSha256,
    maxBytes,
    runningTotalBytes: totalBytes,
  });
  candidates.push(...shaScanned.candidates);
  totalBytes = shaScanned.nextTotalBytes;
  return { candidates, totalBytes };
}

async function initializeQuarantineTree(target: string): Promise<void> {
  await mkdir(target, { mode: 0o700 });
  await chmod(target, 0o700);
  await mkdir(join(target, 'objects'), { mode: 0o700 });
  for (const kind of ARTIFACT_KINDS) {
    await mkdir(join(target, 'objects', kind), { mode: 0o700 });
  }
}

async function syncQuarantineDirectories(artifactsRoot: string, target: string): Promise<void> {
  for (const kind of ARTIFACT_KINDS) {
    await syncDirectory(join(artifactsRoot, 'objects', kind));
    await syncDirectory(join(target, 'objects', kind));
  }
  await syncDirectory(join(target, 'objects'));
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
    const artifactsRoot = await requirePrivateDirectory(join(source, 'artifacts-v1'), 'artifact store');
    const { candidates, totalBytes } = await collectAllOrphanCandidates(artifactsRoot, maxBytes);
    await initializeQuarantineTree(target);

    const entries: QuarantinedArtifactEntry[] = [];
    const touchedSourceDirs = new Set<string>();
    const touchedTargetDirs = new Set<string>();
    for (const candidate of candidates) {
      const destPath = join(target, candidate.relativePath);
      await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
      await moveOrphanBlobToQuarantine(candidate, destPath, maxBytes);
      touchedSourceDirs.add(dirname(candidate.sourcePath));
      touchedTargetDirs.add(dirname(destPath));
      entries.push({
        artifactId: candidate.artifactId,
        kind: candidate.kind,
        relativePath: candidate.relativePath,
        sizeBytes: candidate.sizeBytes,
        sha256: candidate.sha256,
      });
    }
    await syncQuarantineDirectories(artifactsRoot, target);
    for (const dir of touchedSourceDirs) await syncDirectory(dir);
    for (const dir of touchedTargetDirs) await syncDirectory(dir);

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
