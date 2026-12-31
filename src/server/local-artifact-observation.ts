import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import path from 'node:path';
import { LocalArtifactManifestSchema } from './artifact-store.ts';
import { NativeArtifactMetadataSchema } from '../../packages/contracts/src/index.ts';

const MANIFEST = 'artifact-manifest-v1.json';
const KINDS = ['source', 'derivative', 'report'] as const;
const SAFE_ID = /^art_[a-f0-9-]{36}$/;
const SAFE_SHARD_PREFIX = /^[a-f0-9]{2}$/;
const CONTENT_BLOB_NAME = /^([a-f0-9]{64})\.blob$/;
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_OBJECTS = 20_000;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

type ArtifactMetadata = ReturnType<typeof NativeArtifactMetadataSchema.parse>;
type ObservationState = 'stable' | 'unstable' | 'consistency-not-established';
type StepResult<T> = { ok: true; value: T } | { ok: false; observation: LocalArtifactObservation };

export interface LocalArtifactObservation {
  state: ObservationState;
  orphanFileIds: string[];
  missingArtifactIds: string[];
  corruptArtifactIds: string[];
  unsafeEntries: string[];
  reason?: string;
}

export interface ReadOnlyArtifactHandle {
  stat(): Promise<Stats>;
  readFile(): Promise<Buffer>;
  close(): Promise<void>;
}

/** The observation port deliberately exposes read operations only. */
export interface ArtifactObservationFileSystem {
  lstat(filePath: string): Promise<Stats>;
  openDirectory(directoryPath: string): Promise<AsyncIterable<{ name: string }>>;
  openRead(filePath: string): Promise<ReadOnlyArtifactHandle>;
}

const defaultFileSystem: ArtifactObservationFileSystem = {
  lstat: (filePath) => lstat(filePath, { bigint: false }),
  openDirectory: (directoryPath) => opendir(directoryPath),
  openRead: (filePath) => open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)),
};

function hash(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function sameIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs;
}

function stableNames(names: string[]): string {
  return names.slice().sort().join('\0');
}

function isPrivateDirectoryStat(stat: Stats): boolean {
  return stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0;
}

function isPrivateRegularStat(stat: Stats): boolean {
  return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && (stat.mode & 0o077) === 0;
}

function empty(state: ObservationState, reason: string): LocalArtifactObservation {
  return { state, orphanFileIds: [], missingArtifactIds: [], corruptArtifactIds: [], unsafeEntries: [], reason };
}

function fail<T>(state: ObservationState, reason: string): StepResult<T> {
  return { ok: false, observation: empty(state, reason) };
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined;
}

async function listNames(
  fs: ArtifactObservationFileSystem,
  directoryPath: string,
  limit: number,
): Promise<{ names: string[]; exceeded: boolean }> {
  const directory = await fs.openDirectory(directoryPath);
  const names: string[] = [];
  for await (const entry of directory) {
    if (names.length >= limit) return { names, exceeded: true };
    names.push(entry.name);
  }
  return { names, exceeded: false };
}

async function inspectRootDirectory(
  rootDir: string,
  fs: ArtifactObservationFileSystem,
): Promise<StepResult<{ root: string; rootBefore: Stats; rootNamesBefore: string[]; unsafeEntries: string[] }>> {
  if (!path.isAbsolute(rootDir)) return fail('consistency-not-established', 'artifact-root-must-be-absolute');
  const root = path.resolve(rootDir);
  let rootBefore: Stats;
  try {
    rootBefore = await fs.lstat(root);
  } catch (error) {
    return fail('consistency-not-established', errorCode(error) === 'ENOENT' ? 'artifact-root-missing' : 'artifact-root-unreadable');
  }
  if (!isPrivateDirectoryStat(rootBefore)) return fail('consistency-not-established', 'artifact-root-unsafe');
  try {
    const listing = await listNames(fs, root, MAX_OBJECTS);
    if (listing.exceeded) return fail('consistency-not-established', 'artifact-root-entry-limit-exceeded');
    const unsafeEntries = listing.names.filter((name) => name !== MANIFEST && name !== 'objects');
    return { ok: true, value: { root, rootBefore, rootNamesBefore: listing.names, unsafeEntries } };
  } catch {
    return fail('consistency-not-established', 'artifact-root-unreadable');
  }
}

async function readManifestFile(
  root: string,
  fs: ArtifactObservationFileSystem,
): Promise<StepResult<{ manifestBefore: Stats; manifestBytes: Buffer }>> {
  const manifestPath = path.join(root, MANIFEST);
  try {
    const manifestBefore = await fs.lstat(manifestPath);
    if (!isPrivateRegularStat(manifestBefore) || manifestBefore.size > MAX_MANIFEST_BYTES) {
      return fail('consistency-not-established', 'artifact-manifest-unsafe');
    }
    const handle = await fs.openRead(manifestPath);
    try {
      const opened = await handle.stat();
      if (!isPrivateRegularStat(opened) || !sameIdentity(manifestBefore, opened)) {
        return fail('unstable', 'artifact-manifest-replaced-during-open');
      }
      const manifestBytes = await handle.readFile();
      if (manifestBytes.length > MAX_MANIFEST_BYTES) {
        return fail('consistency-not-established', 'artifact-manifest-too-large');
      }
      return { ok: true, value: { manifestBefore, manifestBytes } };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return fail('consistency-not-established', errorCode(error) === 'ENOENT' ? 'artifact-manifest-missing' : 'artifact-manifest-unreadable');
  }
}

function parseObservationManifest(manifestBytes: Buffer): StepResult<ArtifactMetadata[]> {
  let metadata: ArtifactMetadata[];
  try {
    const manifest = LocalArtifactManifestSchema.parse(JSON.parse(manifestBytes.toString('utf8')));
    metadata = manifest.artifacts.map((item) => NativeArtifactMetadataSchema.parse(item));
  } catch {
    return fail('consistency-not-established', 'artifact-manifest-invalid');
  }
  const hasInvalidId = metadata.length > MAX_OBJECTS ||
    metadata.some((item) => !SAFE_ID.test(item.artifactId)) ||
    new Set(metadata.map((item) => item.artifactId)).size !== metadata.length;
  if (hasInvalidId) return fail('consistency-not-established', 'artifact-manifest-identities-invalid');
  if (metadata.some((item) => !KINDS.includes(item.kind as typeof KINDS[number]))) {
    return fail('consistency-not-established', 'artifact-manifest-kind-unsupported');
  }
  if (metadata.reduce((total, item) => total + item.sizeBytes, 0) > MAX_TOTAL_BYTES) {
    return fail('consistency-not-established', 'artifact-observation-size-limit-exceeded');
  }
  return { ok: true, value: metadata };
}

function artifactKey(item: ArtifactMetadata): string {
  return item.storageLayout === 'content-addressed-sha256'
    ? `sha256/${item.sha256.slice(0, 2)}/${item.sha256}.blob`
    : `${item.kind}/${item.artifactId}.blob`;
}

async function inspectObjectsRoot(
  root: string,
  fs: ArtifactObservationFileSystem,
  unsafeEntries: string[],
): Promise<StepResult<{ objectsRootBefore: Stats; objectsNamesBefore: string[] }>> {
  const objectsDir = path.join(root, 'objects');
  try {
    const objectsRootBefore = await fs.lstat(objectsDir);
    if (!isPrivateDirectoryStat(objectsRootBefore)) return fail('consistency-not-established', 'artifact-objects-root-unsafe');
    const listing = await listNames(fs, objectsDir, MAX_OBJECTS);
    if (listing.exceeded) return fail('consistency-not-established', 'artifact-objects-entry-limit-exceeded');
    for (const name of listing.names) {
      if (!KINDS.includes(name as typeof KINDS[number]) && name !== 'sha256') unsafeEntries.push(`objects/${name}`);
    }
    return { ok: true, value: { objectsRootBefore, objectsNamesBefore: listing.names } };
  } catch (error) {
    return fail('consistency-not-established', errorCode(error) === 'ENOENT' ? 'artifact-objects-root-missing' : 'artifact-objects-root-unreadable');
  }
}

interface KindScanState {
  fs: ArtifactObservationFileSystem;
  known: ReadonlyMap<string, ArtifactMetadata[]>;
  listed: Map<string, string[]>;
  directories: Map<string, { directory: string; before: Stats; names: string[] }>;
  unsafeEntries: string[];
  entryCount: number;
  observedBytes: number;
}

async function readAndVerifyObjectContent(params: {
  fs: ArtifactObservationFileSystem;
  objectPath: string;
  before: Stats;
  expectedItems: readonly ArtifactMetadata[] | undefined;
  expectedDigest?: string;
}): Promise<boolean> {
  const { fs, objectPath, before, expectedItems, expectedDigest } = params;
  const handle = await fs.openRead(objectPath);
  try {
    const opened = await handle.stat();
    if (!isPrivateRegularStat(opened) || !sameIdentity(before, opened)) return false;
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (!sameIdentity(opened, after) || bytes.length !== after.size) return false;
    const needsDigest = expectedDigest !== undefined || (expectedItems !== undefined && expectedItems.length > 0);
    if (!needsDigest) return true;
    const actualDigest = hash(bytes);
    if (expectedDigest !== undefined && actualDigest !== expectedDigest) return false;
    if (expectedItems && expectedItems.some((item) => bytes.length !== item.sizeBytes || actualDigest !== item.sha256)) {
      return false;
    }
    return true;
  } finally {
    await handle.close();
  }
}

async function inspectSingleObjectEntry(params: {
  state: KindScanState;
  kind: typeof KINDS[number];
  directory: string;
  name: string;
}): Promise<LocalArtifactObservation | null> {
  const { state, kind, directory, name } = params;
  const relative = `objects/${kind}/${name}`;
  const match = /^(art_[a-f0-9-]{36})\.blob$/.exec(name);
  if (!match) {
    state.unsafeEntries.push(relative);
    return null;
  }
  const key = `${kind}/${name}`;
  const ids = state.listed.get(key) ?? [];
  ids.push(match[1]);
  state.listed.set(key, ids);

  const objectPath = path.join(directory, name);
  try {
    const before = await state.fs.lstat(objectPath);
    if (!isPrivateRegularStat(before)) {
      state.unsafeEntries.push(relative);
      return null;
    }
    state.observedBytes += before.size;
    if (state.observedBytes > MAX_TOTAL_BYTES) {
      return empty('consistency-not-established', 'artifact-observation-size-limit-exceeded');
    }
    const ok = await readAndVerifyObjectContent({
      fs: state.fs,
      objectPath,
      before,
      expectedItems: state.known.get(key),
    });
    if (!ok) state.unsafeEntries.push(relative);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') state.unsafeEntries.push(relative);
  }
  return null;
}

async function inspectSingleKindDirectory(
  state: KindScanState,
  root: string,
  kind: typeof KINDS[number],
): Promise<LocalArtifactObservation | null> {
  const directory = path.join(root, 'objects', kind);
  let directoryStat: Stats;
  let names: string[];
  try {
    directoryStat = await state.fs.lstat(directory);
    if (!isPrivateDirectoryStat(directoryStat)) {
      state.unsafeEntries.push(`objects/${kind}`);
      return null;
    }
    const listing = await listNames(state.fs, directory, MAX_OBJECTS - state.entryCount);
    if (listing.exceeded) return empty('consistency-not-established', 'artifact-observation-entry-limit-exceeded');
    names = listing.names;
  } catch (error) {
    return empty('consistency-not-established', errorCode(error) === 'ENOENT' ? `artifact-kind-directory-missing:${kind}` : `artifact-kind-directory-unreadable:${kind}`);
  }
  state.entryCount += names.length;
  state.directories.set(kind, { directory, before: directoryStat, names });
  for (const name of names) {
    const earlyFail = await inspectSingleObjectEntry({ state, kind, directory, name });
    if (earlyFail) return earlyFail;
  }
  return null;
}

async function inspectSingleContentObjectEntry(params: {
  state: KindScanState;
  shard: string;
  shardDirectory: string;
  name: string;
}): Promise<LocalArtifactObservation | null> {
  const { state, shard, shardDirectory, name } = params;
  const relative = `objects/sha256/${shard}/${name}`;
  const match = CONTENT_BLOB_NAME.exec(name);
  if (!match || !match[1].startsWith(shard)) {
    state.unsafeEntries.push(relative);
    return null;
  }
  const key = `sha256/${shard}/${name}`;
  const ids = state.listed.get(key) ?? [];
  ids.push(`sha256:${match[1]}`);
  state.listed.set(key, ids);

  const objectPath = path.join(shardDirectory, name);
  try {
    const before = await state.fs.lstat(objectPath);
    if (!isPrivateRegularStat(before)) {
      state.unsafeEntries.push(relative);
      return null;
    }
    state.observedBytes += before.size;
    if (state.observedBytes > MAX_TOTAL_BYTES) {
      return empty('consistency-not-established', 'artifact-observation-size-limit-exceeded');
    }
    const ok = await readAndVerifyObjectContent({
      fs: state.fs,
      objectPath,
      before,
      expectedItems: state.known.get(key),
      expectedDigest: match[1],
    });
    if (!ok) state.unsafeEntries.push(relative);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') state.unsafeEntries.push(relative);
  }
  return null;
}

async function inspectSha256ShardDirectory(
  state: KindScanState,
  shaRoot: string,
  shard: string,
): Promise<LocalArtifactObservation | null> {
  const shardRelative = `objects/sha256/${shard}`;
  if (!SAFE_SHARD_PREFIX.test(shard)) {
    state.unsafeEntries.push(shardRelative);
    return null;
  }
  const shardDirectory = path.join(shaRoot, shard);
  const shardStat = await state.fs.lstat(shardDirectory);
  if (!isPrivateDirectoryStat(shardStat)) {
    state.unsafeEntries.push(shardRelative);
    return null;
  }
  const listing = await listNames(state.fs, shardDirectory, MAX_OBJECTS - state.entryCount);
  if (listing.exceeded) return empty('consistency-not-established', 'artifact-observation-entry-limit-exceeded');
  const names = listing.names;
  state.entryCount += names.length;
  state.directories.set(`sha256/${shard}`, { directory: shardDirectory, before: shardStat, names });
  for (const name of names) {
    const earlyFail = await inspectSingleContentObjectEntry({ state, shard, shardDirectory, name });
    if (earlyFail) return earlyFail;
  }
  return null;
}

async function inspectSha256Directory(
  state: KindScanState,
  root: string,
): Promise<LocalArtifactObservation | null> {
  const shaRoot = path.join(root, 'objects', 'sha256');
  try {
    const shaRootStat = await state.fs.lstat(shaRoot);
    if (!isPrivateDirectoryStat(shaRootStat)) {
      state.unsafeEntries.push('objects/sha256');
      return null;
    }
    const shardListing = await listNames(state.fs, shaRoot, MAX_OBJECTS - state.entryCount);
    if (shardListing.exceeded) return empty('consistency-not-established', 'artifact-observation-entry-limit-exceeded');
    const shardNames = shardListing.names;
    state.entryCount += shardNames.length;
    state.directories.set('sha256', { directory: shaRoot, before: shaRootStat, names: shardNames });
    for (const shard of shardNames) {
      const earlyFail = await inspectSha256ShardDirectory(state, shaRoot, shard);
      if (earlyFail) return earlyFail;
    }
    return null;
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      return empty('consistency-not-established', 'artifact-kind-directory-unreadable:sha256');
    }
    return null;
  }
}

async function verifyDirectoryUnchanged(params: {
  fs: ArtifactObservationFileSystem;
  dirPath: string;
  beforeStat: Stats;
  beforeNames: string[];
}): Promise<boolean> {
  const afterStat = await params.fs.lstat(params.dirPath);
  if (!sameIdentity(params.beforeStat, afterStat)) return false;
  const listingAfter = await listNames(params.fs, params.dirPath, MAX_OBJECTS);
  return !listingAfter.exceeded && stableNames(params.beforeNames) === stableNames(listingAfter.names);
}

async function checkObservationStability(params: {
  fs: ArtifactObservationFileSystem;
  root: string;
  rootBefore: Stats;
  rootNamesBefore: string[];
  objectsRootBefore: Stats;
  objectsNamesBefore: string[];
  manifestBefore: Stats;
  directories: ReadonlyMap<string, { directory: string; before: Stats; names: string[] }>;
}): Promise<boolean> {
  const { fs, root, rootBefore, rootNamesBefore, objectsRootBefore, objectsNamesBefore, manifestBefore, directories } = params;
  try {
    const rootOk = await verifyDirectoryUnchanged({ fs, dirPath: root, beforeStat: rootBefore, beforeNames: rootNamesBefore });
    if (!rootOk) return false;
    const objectsOk = await verifyDirectoryUnchanged({
      fs,
      dirPath: path.join(root, 'objects'),
      beforeStat: objectsRootBefore,
      beforeNames: objectsNamesBefore,
    });
    if (!objectsOk) return false;
    if (!sameIdentity(manifestBefore, await fs.lstat(path.join(root, MANIFEST)))) return false;
    for (const recorded of directories.values()) {
      const dirOk = await verifyDirectoryUnchanged({
        fs,
        dirPath: recorded.directory,
        beforeStat: recorded.before,
        beforeNames: recorded.names,
      });
      if (!dirOk) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function summarizeObservationFindings(params: {
  metadata: readonly ArtifactMetadata[];
  known: ReadonlyMap<string, ArtifactMetadata[]>;
  listed: ReadonlyMap<string, string[]>;
  unsafeEntries: readonly string[];
  stableCheckPassed: boolean;
}): LocalArtifactObservation {
  const { metadata, known, listed, unsafeEntries, stableCheckPassed } = params;
  const orphanFileIds: string[] = [];
  for (const [key, ids] of listed) {
    if (!known.has(key)) orphanFileIds.push(...ids);
  }
  const missingArtifactIds = metadata
    .filter((item) => !listed.has(artifactKey(item)))
    .map((item) => item.artifactId);
  const corruptArtifactIds = metadata
    .filter((item) => unsafeEntries.includes(`objects/${artifactKey(item)}`))
    .map((item) => item.artifactId);

  return {
    state: !stableCheckPassed ? 'unstable' : unsafeEntries.length ? 'consistency-not-established' : 'stable',
    orphanFileIds: [...new Set(orphanFileIds)].sort(),
    missingArtifactIds: [...new Set(missingArtifactIds)].sort(),
    corruptArtifactIds: [...new Set(corruptArtifactIds)].sort(),
    unsafeEntries: [...new Set(unsafeEntries)].sort(),
  };
}

/**
 * Observe one artifact root without acquiring a writer lease or creating, repairing,
 * quarantining, truncating, deleting, or changing permissions on any filesystem entry.
 * A stable result means no inconsistency was detected during this pass; it is not a
 * linearizable snapshot and does not authorize later recovery actions.
 */
export async function observeLocalArtifactRoot(
  rootDir: string,
  fs: ArtifactObservationFileSystem = defaultFileSystem,
): Promise<LocalArtifactObservation> {
  const rootInfo = await inspectRootDirectory(rootDir, fs);
  if (!rootInfo.ok) return rootInfo.observation;
  const { root, rootBefore, rootNamesBefore, unsafeEntries } = rootInfo.value;

  const manifestRead = await readManifestFile(root, fs);
  if (!manifestRead.ok) return manifestRead.observation;
  const { manifestBefore, manifestBytes } = manifestRead.value;

  const parsedManifest = parseObservationManifest(manifestBytes);
  if (!parsedManifest.ok) return parsedManifest.observation;
  const metadata = parsedManifest.value;

  const objectsRootInfo = await inspectObjectsRoot(root, fs, unsafeEntries);
  if (!objectsRootInfo.ok) return objectsRootInfo.observation;
  const { objectsRootBefore, objectsNamesBefore } = objectsRootInfo.value;

  const known = new Map<string, ArtifactMetadata[]>();
  for (const item of metadata) {
    const key = artifactKey(item);
    const group = known.get(key) ?? [];
    group.push(item);
    known.set(key, group);
  }
  const state: KindScanState = {
    fs,
    known,
    listed: new Map<string, string[]>(),
    directories: new Map<string, { directory: string; before: Stats; names: string[] }>(),
    unsafeEntries,
    entryCount: 0,
    observedBytes: 0,
  };

  for (const kind of KINDS) {
    const failure = await inspectSingleKindDirectory(state, root, kind);
    if (failure) return failure;
  }

  if (objectsNamesBefore.includes('sha256')) {
    const failure = await inspectSha256Directory(state, root);
    if (failure) return failure;
  }

  const stableCheckPassed = await checkObservationStability({
    fs,
    root,
    rootBefore,
    rootNamesBefore,
    objectsRootBefore,
    objectsNamesBefore,
    manifestBefore,
    directories: state.directories,
  });

  return summarizeObservationFindings({
    metadata,
    known,
    listed: state.listed,
    unsafeEntries: state.unsafeEntries,
    stableCheckPassed,
  });
}
