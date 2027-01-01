import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { chmod, lstat, mkdir, readdir, rename, rm, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { LocalArtifactManifestSchema } from '../artifact-store.ts';
import { observeLocalArtifactRoot } from '../local-artifact-observation.ts';
import {
  streamCopyAndHashPrivateFileWithIdentity,
  streamHashPrivateFileWithIdentity,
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
const ARTIFACT_MANIFEST_NAME = 'artifact-manifest-v1.json';
const QUARANTINE_MANIFEST_NAME = 'quarantine-manifest-v1.json';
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

export type QuarantineFaultEvent =
  | {
      readonly point: 'before-copy-blob';
      readonly candidateIndex: number;
      readonly artifactId: string;
      readonly destPath: string;
      readonly stagingRoot: string;
    }
  | {
      readonly point: 'after-copy-before-verify';
      readonly artifactId: string;
      readonly sourcePath: string;
      readonly destPath: string;
    }
  | {
      readonly point: 'before-commit';
      readonly stagingRoot: string;
      readonly targetRoot: string;
      readonly manifestPath: string;
    };

export interface QuarantineOrphanArtifactsOptions {
  readonly maxBytes?: number;
  readonly now?: () => Date;
  readonly fault?: (event: QuarantineFaultEvent) => void | Promise<void>;
  readonly copyBlobFile?: typeof streamCopyAndHashPrivateFileWithIdentity;
}

export interface CandidateOrphanBlob {
  readonly artifactId: string;
  readonly kind: ArtifactKind;
  readonly sourcePath: string;
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly dev: number;
  readonly ino: number;
}

interface PinnedArtifactManifest {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
  readonly sizeBytes: number;
  readonly sha256: string;
}

function isSupportedArtifactKind(kind: string): kind is ArtifactKind {
  if (kind === 'source' || kind === 'derivative') return true;
  return kind === 'report';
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

async function assertNoPendingRestoreState(source: string): Promise<void> {
  if (await exists(join(source, APPLICATION_RESTORE_STATE))) {
    throw new Error(
      `Cannot quarantine orphan artifacts while ${APPLICATION_RESTORE_STATE} is present; complete restore reprovisioning first`,
    );
  }
}

async function resolveQuarantineEndpoints(
  dataRoot: string,
  quarantineDestination: string,
  options: QuarantineOrphanArtifactsOptions,
): Promise<{ source: string; targetParent: string; target: string; maxBytes: number }> {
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
  return { source, targetParent, target, maxBytes };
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

async function readAndPinArtifactManifest(artifactsRoot: string): Promise<{
  manifestBytes: Buffer;
  pinnedManifest: PinnedArtifactManifest;
}> {
  const manifestPath = join(artifactsRoot, ARTIFACT_MANIFEST_NAME);
  const before = await lstat(manifestPath);
  const manifestBytes = await readPrivateFile(manifestPath, MAX_MANIFEST_BYTES, 'artifact manifest');
  const after = await lstat(manifestPath);
  if (!isPrivateSingleLinkFile(after)) {
    throw new Error('Artifact manifest changed while being read');
  }
  if (before.dev !== after.dev || before.ino !== after.ino) {
    throw new Error('Artifact manifest changed while being read');
  }
  if (after.size !== manifestBytes.length) {
    throw new Error('Artifact manifest changed while being read');
  }
  return {
    manifestBytes,
    pinnedManifest: {
      path: manifestPath,
      dev: after.dev,
      ino: after.ino,
      sizeBytes: manifestBytes.length,
      sha256: digest(manifestBytes),
    },
  };
}

async function verifyPinnedArtifactManifest(pin: PinnedArtifactManifest): Promise<void> {
  const current = await streamHashPrivateFileWithIdentity(pin.path, MAX_MANIFEST_BYTES, 'artifact manifest');
  if (current.dev !== pin.dev || current.ino !== pin.ino) {
    throw new Error('Artifact manifest changed during orphan quarantine');
  }
  if (current.sizeBytes !== pin.sizeBytes || current.sha256 !== pin.sha256) {
    throw new Error('Artifact manifest changed during orphan quarantine');
  }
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
  if (stat.dev !== candidate.dev || stat.ino !== candidate.ino) return false;
  return stat.size === candidate.sizeBytes;
}

export async function copyOrphanBlobToStaging(params: {
  candidate: CandidateOrphanBlob;
  destPath: string;
  maxBytes: number;
  copyBlobFile?: typeof streamCopyAndHashPrivateFileWithIdentity;
  fault?: QuarantineOrphanArtifactsOptions['fault'];
}): Promise<void> {
  const { candidate, destPath, maxBytes, fault } = params;
  const copyBlob = params.copyBlobFile ?? streamCopyAndHashPrivateFileWithIdentity;
  const current = await lstat(candidate.sourcePath);
  assertSafePrivateOrphanStat(current, candidate.relativePath);
  if (!matchesCandidateIdentity(current, candidate)) {
    throw new Error(`Orphan artifact changed before quarantine: ${candidate.artifactId}`);
  }
  try {
    const copied = await copyBlob(candidate.sourcePath, destPath, maxBytes, candidate.relativePath);
    await fault?.({
      point: 'after-copy-before-verify',
      artifactId: candidate.artifactId,
      sourcePath: candidate.sourcePath,
      destPath,
    });
    if (copied.sizeBytes !== candidate.sizeBytes || copied.sha256 !== candidate.sha256) {
      throw new Error(`Quarantine copy integrity check failed: ${candidate.artifactId}`);
    }
    const afterCopy = await lstat(candidate.sourcePath);
    assertSafePrivateOrphanStat(afterCopy, candidate.relativePath);
    if (!matchesCandidateIdentity(afterCopy, candidate)) {
      throw new Error(`Orphan artifact changed during quarantine copy: ${candidate.artifactId}`);
    }
  } catch (error) {
    await unlink(destPath).catch(() => undefined);
    throw error;
  }
}

async function collectAllOrphanCandidates(
  artifactsRoot: string,
  maxBytes: number,
): Promise<{
  candidates: CandidateOrphanBlob[];
  totalBytes: number;
  pinnedManifest: PinnedArtifactManifest;
}> {
  const { manifestBytes, pinnedManifest } = await readAndPinArtifactManifest(artifactsRoot);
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
  return { candidates, totalBytes, pinnedManifest };
}

async function createPrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { mode: 0o700 });
  await chmod(dirPath, 0o700);
}

async function initializeQuarantineTree(root: string): Promise<void> {
  await createPrivateDir(root);
  await createPrivateDir(join(root, 'objects'));
  for (const kind of ARTIFACT_KINDS) {
    await createPrivateDir(join(root, 'objects', kind));
  }
}

async function syncObjectDirectories(root: string): Promise<void> {
  for (const kind of ARTIFACT_KINDS) {
    await syncDirectory(join(root, 'objects', kind));
  }
  await syncDirectory(join(root, 'objects'));
}

async function stageOrphanBlobs(params: {
  candidates: readonly CandidateOrphanBlob[];
  stagingRoot: string;
  maxBytes: number;
  options: QuarantineOrphanArtifactsOptions;
}): Promise<QuarantinedArtifactEntry[]> {
  const { candidates, stagingRoot, maxBytes, options } = params;
  const entries: QuarantinedArtifactEntry[] = [];
  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index]!;
    const destPath = join(stagingRoot, 'objects', candidate.kind, `${candidate.artifactId}.blob`);
    await options.fault?.({
      point: 'before-copy-blob',
      candidateIndex: index,
      artifactId: candidate.artifactId,
      destPath,
      stagingRoot,
    });
    await copyOrphanBlobToStaging({
      candidate,
      destPath,
      maxBytes,
      copyBlobFile: options.copyBlobFile,
      fault: options.fault,
    });
    entries.push({
      artifactId: candidate.artifactId,
      kind: candidate.kind,
      relativePath: candidate.relativePath,
      sizeBytes: candidate.sizeBytes,
      sha256: candidate.sha256,
    });
  }
  return entries;
}

async function writeStagedQuarantineManifest(params: {
  stagingRoot: string;
  quarantineId: string;
  source: string;
  totalBytes: number;
  entries: readonly QuarantinedArtifactEntry[];
  now?: () => Date;
}): Promise<void> {
  const { stagingRoot, quarantineId, source, totalBytes, entries, now } = params;
  const manifestPayload = {
    schemaVersion: 1,
    format: 'folioweave-orphan-quarantine-v1',
    quarantineId,
    createdAt: (now ?? (() => new Date()))().toISOString(),
    dataRoot: source,
    quarantinedCount: entries.length,
    totalBytes,
    entries,
  };
  await writePrivateFile(
    join(stagingRoot, QUARANTINE_MANIFEST_NAME),
    Buffer.from(JSON.stringify(manifestPayload, null, 2)),
  );
  await syncDirectory(stagingRoot);
}

async function unlinkCommittedSourceBlobs(candidates: readonly CandidateOrphanBlob[]): Promise<void> {
  for (const candidate of candidates) {
    const current = await lstat(candidate.sourcePath);
    assertSafePrivateOrphanStat(current, candidate.relativePath);
    if (!matchesCandidateIdentity(current, candidate)) {
      throw new Error(`Orphan artifact changed before source unlink: ${candidate.artifactId}`);
    }
    await unlink(candidate.sourcePath);
  }
}

async function cleanupStagingDirectory(staging: string | null, targetParent: string): Promise<void> {
  if (!staging) return;
  await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  await syncDirectory(targetParent).catch(() => undefined);
}

async function commitStagedQuarantine(params: {
  source: string;
  artifactsRoot: string;
  stagingRoot: string;
  target: string;
  targetParent: string;
  pinnedManifest: PinnedArtifactManifest;
  fault?: QuarantineOrphanArtifactsOptions['fault'];
}): Promise<void> {
  const { source, artifactsRoot, stagingRoot, target, targetParent, pinnedManifest, fault } = params;
  await fault?.({
    point: 'before-commit',
    stagingRoot,
    targetRoot: target,
    manifestPath: join(artifactsRoot, ARTIFACT_MANIFEST_NAME),
  });
  await assertNoPendingRestoreState(source);
  await verifyPinnedArtifactManifest(pinnedManifest);
  if (await exists(target)) throw new Error('Quarantine destination already exists');
  await rename(stagingRoot, target);
  await syncDirectory(targetParent);
}

async function finalizeQuarantinedSources(
  artifactsRoot: string,
  candidates: readonly CandidateOrphanBlob[],
): Promise<void> {
  await unlinkCommittedSourceBlobs(candidates);
  await syncObjectDirectories(artifactsRoot);
  const postCheck = await observeLocalArtifactRoot(artifactsRoot);
  if (postCheck.orphanFileIds.length > 0) {
    throw new Error('Orphan artifact quarantine verification failed: orphan blobs remain');
  }
}

/**
 * Stages verified copies of unreferenced orphan artifact blobs out of an offline
 * `dataRoot/artifacts-v1` store into a private sibling staging tree under the
 * exclusive local-data lease, pins `artifact-manifest-v1.json`, commits the
 * quarantine tree and manifest atomically, and only then unlinks source blobs.
 */
export async function quarantineOrphanArtifacts(
  dataRoot: string,
  quarantineDestination: string,
  options: QuarantineOrphanArtifactsOptions = {},
): Promise<QuarantineOrphanArtifactsResult> {
  const { source, targetParent, target, maxBytes } = await resolveQuarantineEndpoints(
    dataRoot,
    quarantineDestination,
    options,
  );
  const lease = await acquireLocalDataLease(source, { adjustRootPermissions: false });
  let staging: string | null = null;
  let committed = false;
  try {
    await assertNoPendingRestoreState(source);
    const artifactsRoot = await requirePrivateDirectory(join(source, 'artifacts-v1'), 'artifact store');
    const { candidates, totalBytes, pinnedManifest } = await collectAllOrphanCandidates(artifactsRoot, maxBytes);

    staging = join(targetParent, `.quarantine-staging-${randomUUID()}`);
    await initializeQuarantineTree(staging);
    const entries = await stageOrphanBlobs({ candidates, stagingRoot: staging, maxBytes, options });
    await syncObjectDirectories(staging);

    const quarantineId = randomUUID();
    await writeStagedQuarantineManifest({
      stagingRoot: staging,
      quarantineId,
      source,
      totalBytes,
      entries,
      now: options.now,
    });

    await commitStagedQuarantine({
      source,
      artifactsRoot,
      stagingRoot: staging,
      target,
      targetParent,
      pinnedManifest,
      fault: options.fault,
    });
    committed = true;
    await finalizeQuarantinedSources(artifactsRoot, candidates);

    return {
      quarantineId,
      quarantineRoot: target,
      manifestPath: join(target, QUARANTINE_MANIFEST_NAME),
      quarantinedCount: entries.length,
      totalBytes,
      quarantinedIds: entries.map((entry) => entry.artifactId),
      entries,
    };
  } catch (error) {
    if (!committed) await cleanupStagingDirectory(staging, targetParent);
    throw error;
  } finally {
    await lease.release();
  }
}
