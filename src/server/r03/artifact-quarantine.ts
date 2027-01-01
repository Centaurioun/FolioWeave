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
import {
  appendQuarantineJournalEntry,
  buildCompleteManifest,
  buildInProgressManifest,
  QUARANTINE_JOURNAL_FILE,
  QUARANTINE_MANIFEST_FILE,
  writeQuarantineManifestAtomic,
  type QuarantineArtifactKind,
  type QuarantinedArtifactEntry,
  type QuarantineJournalRecord,
  type QuarantineManifestDocument,
  type QuarantineManifestStatus,
} from './artifact-quarantine-journal.ts';
import { APPLICATION_RESTORE_STATE, DEFAULT_MAX_BYTES, MAX_MANIFEST_BYTES } from './backup-contracts.ts';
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
} from './backup-fs.ts';
import { acquireLocalDataLease } from './local-data-lease.ts';

export type {
  QuarantinedArtifactEntry,
  QuarantineJournalRecord,
  QuarantineManifestDocument,
  QuarantineManifestStatus,
};

const ARTIFACT_KINDS = ['source', 'derivative', 'report'] as const;
const SAFE_ARTIFACT_ID = /^art_[a-f0-9-]{36}$/;
const ARTIFACT_BLOB_NAME = /^(art_[a-f0-9-]{36})\.blob$/;

type ArtifactKind = QuarantineArtifactKind;

export interface QuarantineOrphanArtifactsResult {
  readonly quarantineId: string;
  readonly quarantineRoot: string;
  readonly manifestPath: string;
  readonly journalPath: string;
  readonly status: 'complete';
  readonly quarantinedCount: number;
  readonly totalBytes: number;
  readonly quarantinedIds: readonly string[];
  readonly entries: readonly QuarantinedArtifactEntry[];
}

export interface QuarantineOrphanArtifactsOptions {
  readonly maxBytes?: number;
  readonly now?: () => Date;
  readonly beforeFirstMove?: () => void | Promise<void>;
  readonly onBeforeMove?: (entry: QuarantinedArtifactEntry, index: number) => void | Promise<void>;
  readonly renameBlob?: (sourcePath: string, destPath: string) => Promise<void>;
  readonly onAfterExdevCopy?: (params: {
    readonly sourcePath: string;
    readonly destPath: string;
    readonly artifactId: string;
  }) => void | Promise<void>;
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

interface PinnedManifestIdentity {
  readonly manifestPath: string;
  readonly dev: number;
  readonly ino: number;
  readonly sizeBytes: number;
  readonly sha256: string;
}

function isSupportedArtifactKind(kind: string): kind is ArtifactKind {
  if (kind === 'source') return true;
  return kind === 'derivative' || kind === 'report';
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

async function assertNotRestoreQuarantined(source: string): Promise<void> {
  if (await exists(join(source, APPLICATION_RESTORE_STATE))) {
    throw new Error(
      `RESTORE_REPROVISION_REQUIRED: cannot quarantine orphan artifacts while ${APPLICATION_RESTORE_STATE} is present`,
    );
  }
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

async function readAndPinArtifactManifest(artifactsRoot: string): Promise<{
  manifestBytes: Buffer;
  pinnedManifest: PinnedManifestIdentity;
}> {
  const manifestPath = join(artifactsRoot, 'artifact-manifest-v1.json');
  const manifestBytes = await readPrivateFile(manifestPath, MAX_MANIFEST_BYTES, 'artifact manifest');
  const identity = await streamHashPrivateFileWithIdentity(manifestPath, MAX_MANIFEST_BYTES, 'artifact manifest');
  if (manifestBytes.length !== identity.sizeBytes || digest(manifestBytes) !== identity.sha256) {
    throw new Error('Artifact manifest changed while being read');
  }
  return {
    manifestBytes,
    pinnedManifest: {
      manifestPath,
      dev: identity.dev,
      ino: identity.ino,
      sizeBytes: identity.sizeBytes,
      sha256: identity.sha256,
    },
  };
}

function matchesPinnedManifest(
  current: { dev: number; ino: number; sizeBytes: number; sha256: string },
  pinned: PinnedManifestIdentity,
): boolean {
  if (current.dev !== pinned.dev || current.ino !== pinned.ino) return false;
  return current.sizeBytes === pinned.sizeBytes && current.sha256 === pinned.sha256;
}

async function verifyPinnedArtifactManifest(pinned: PinnedManifestIdentity): Promise<void> {
  const current = await streamHashPrivateFileWithIdentity(pinned.manifestPath, MAX_MANIFEST_BYTES, 'artifact manifest');
  if (!matchesPinnedManifest(current, pinned)) {
    throw new Error('Artifact manifest changed before orphan quarantine moves began');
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

async function unlinkDestinationQuietly(destPath: string): Promise<void> {
  try {
    await unlink(destPath);
    await syncDirectory(dirname(destPath));
  } catch {
    // Best-effort cleanup of partial/mismatched destination file; preserve primary error.
  }
}

async function copyAcrossDevicesAndUnlink(params: {
  candidate: CandidateOrphanBlob;
  destPath: string;
  maxBytes: number;
  onAfterExdevCopy?: QuarantineOrphanArtifactsOptions['onAfterExdevCopy'];
}): Promise<void> {
  const { candidate, destPath, maxBytes, onAfterExdevCopy } = params;
  try {
    const copied = await streamCopyAndHashPrivateFileWithIdentity(
      candidate.sourcePath,
      destPath,
      maxBytes,
      candidate.relativePath,
    );
    await onAfterExdevCopy?.({ sourcePath: candidate.sourcePath, destPath, artifactId: candidate.artifactId });
    if (copied.sizeBytes !== candidate.sizeBytes || copied.sha256 !== candidate.sha256) {
      throw new Error(`Quarantine copy integrity check failed: ${candidate.artifactId}`);
    }
    await syncDirectory(dirname(destPath));
    const afterCopy = await lstat(candidate.sourcePath);
    if (afterCopy.dev !== candidate.dev || afterCopy.ino !== candidate.ino) {
      throw new Error(`Orphan artifact changed during quarantine copy: ${candidate.artifactId}`);
    }
  } catch (error) {
    await unlinkDestinationQuietly(destPath);
    throw error;
  }
  await unlink(candidate.sourcePath);
}

async function moveOrphanBlobToQuarantine(params: {
  candidate: CandidateOrphanBlob;
  destPath: string;
  maxBytes: number;
  options: QuarantineOrphanArtifactsOptions;
}): Promise<void> {
  const { candidate, destPath, maxBytes, options } = params;
  const current = await lstat(candidate.sourcePath);
  assertSafePrivateOrphanStat(current, candidate.relativePath);
  if (!matchesCandidateIdentity(current, candidate)) {
    throw new Error(`Orphan artifact changed before quarantine: ${candidate.artifactId}`);
  }
  try {
    const renameFn = options.renameBlob ?? rename;
    await renameFn(candidate.sourcePath, destPath);
    await chmod(destPath, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    await copyAcrossDevicesAndUnlink({
      candidate,
      destPath,
      maxBytes,
      onAfterExdevCopy: options.onAfterExdevCopy,
    });
  }
}

async function collectAllOrphanCandidates(
  artifactsRoot: string,
  maxBytes: number,
): Promise<{ candidates: CandidateOrphanBlob[]; totalBytes: number; pinnedManifest: PinnedManifestIdentity }> {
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

interface QuarantineSession {
  readonly quarantineId: string;
  readonly createdAt: string;
  readonly dataRoot: string;
  readonly target: string;
  readonly manifestPath: string;
  readonly journalPath: string;
  readonly plannedEntries: readonly QuarantinedArtifactEntry[];
  readonly plannedTotalBytes: number;
  readonly now: () => Date;
}

function createQuarantineSession(params: {
  readonly source: string;
  readonly target: string;
  readonly candidates: readonly CandidateOrphanBlob[];
  readonly totalBytes: number;
  readonly now: () => Date;
}): QuarantineSession {
  return {
    quarantineId: randomUUID(),
    createdAt: params.now().toISOString(),
    dataRoot: params.source,
    target: params.target,
    manifestPath: join(params.target, QUARANTINE_MANIFEST_FILE),
    journalPath: join(params.target, QUARANTINE_JOURNAL_FILE),
    plannedEntries: params.candidates.map(toQuarantinedEntry),
    plannedTotalBytes: params.totalBytes,
    now: params.now,
  };
}

async function moveCandidatesWithJournal(params: {
  readonly session: QuarantineSession;
  readonly candidates: readonly CandidateOrphanBlob[];
  readonly maxBytes: number;
  readonly options: QuarantineOrphanArtifactsOptions;
}): Promise<{ entries: QuarantinedArtifactEntry[]; movedBytes: number }> {
  const { session, candidates, maxBytes, options } = params;
  const entries: QuarantinedArtifactEntry[] = [];
  let movedBytes = 0;
  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index]!;
    const entry = toQuarantinedEntry(candidate);
    const destPath = join(session.target, 'objects', candidate.kind, `${candidate.artifactId}.blob`);
    await options.onBeforeMove?.(entry, index);
    await moveOrphanBlobToQuarantine({ candidate, destPath, maxBytes, options });
    await syncDirectory(dirname(destPath));
    entries.push(entry);
    movedBytes += entry.sizeBytes;
    await appendQuarantineJournalEntry({
      journalPath: session.journalPath,
      quarantineId: session.quarantineId,
      recordedAt: session.now().toISOString(),
      entry,
    });
    await writeQuarantineManifestAtomic(
      session.manifestPath,
      buildInProgressManifest({ ...session, entries, totalBytes: movedBytes }),
    );
  }
  return { entries, movedBytes };
}

async function finalizeQuarantineSession(params: {
  readonly session: QuarantineSession;
  readonly artifactsRoot: string;
  readonly entries: readonly QuarantinedArtifactEntry[];
  readonly movedBytes: number;
}): Promise<QuarantineOrphanArtifactsResult> {
  const { session, artifactsRoot, entries, movedBytes } = params;
  await syncQuarantineDirectories(artifactsRoot, session.target);
  const postCheck = await observeLocalArtifactRoot(artifactsRoot);
  if (postCheck.orphanFileIds.length > 0) {
    throw new Error('Orphan artifact quarantine verification failed: orphan blobs remain');
  }
  await writeQuarantineManifestAtomic(
    session.manifestPath,
    buildCompleteManifest({
      ...session,
      completedAt: session.now().toISOString(),
      entries,
      totalBytes: movedBytes,
    }),
  );
  return {
    quarantineId: session.quarantineId,
    quarantineRoot: session.target,
    manifestPath: session.manifestPath,
    journalPath: session.journalPath,
    status: 'complete',
    quarantinedCount: entries.length,
    totalBytes: movedBytes,
    quarantinedIds: entries.map((entry) => entry.artifactId),
    entries,
  };
}

/**
 * Moves unreferenced orphan artifact blobs out of an offline `dataRoot/artifacts-v1` store into
 * a fresh private quarantine directory under the exclusive local-data lease, preserving bytes
 * and recording crash-safe incremental journal and manifest state (`in_progress` -> `complete`).
 */
export async function quarantineOrphanArtifacts(
  dataRoot: string,
  quarantineDestination: string,
  options: QuarantineOrphanArtifactsOptions = {},
): Promise<QuarantineOrphanArtifactsResult> {
  const { source, target, maxBytes } = await resolveQuarantineEndpoints(dataRoot, quarantineDestination, options);
  const lease = await acquireLocalDataLease(source, { adjustRootPermissions: false });
  try {
    await assertNotRestoreQuarantined(source);
    const artifactsRoot = await requirePrivateDirectory(join(source, 'artifacts-v1'), 'artifact store');
    const { candidates, totalBytes, pinnedManifest } = await collectAllOrphanCandidates(artifactsRoot, maxBytes);
    await verifyPinnedArtifactManifest(pinnedManifest);
    await initializeQuarantineTree(target);

    const session = createQuarantineSession({
      source,
      target,
      candidates,
      totalBytes,
      now: options.now ?? (() => new Date()),
    });
    await writeQuarantineManifestAtomic(
      session.manifestPath,
      buildInProgressManifest({ ...session, entries: [], totalBytes: 0 }),
    );
    await options.beforeFirstMove?.();
    await verifyPinnedArtifactManifest(pinnedManifest);

    const { entries, movedBytes } = await moveCandidatesWithJournal({ session, candidates, maxBytes, options });
    return await finalizeQuarantineSession({ session, artifactsRoot, entries, movedBytes });
  } finally {
    await lease.release();
  }
}
