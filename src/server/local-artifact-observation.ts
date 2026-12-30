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

type ObservationState = 'stable' | 'unstable' | 'consistency-not-established';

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
  if (!path.isAbsolute(rootDir)) return empty('consistency-not-established', 'artifact-root-must-be-absolute');
  const root = path.resolve(rootDir);
  let rootBefore: Stats;
  try {
    rootBefore = await fs.lstat(root);
  } catch (error) {
    return empty('consistency-not-established', errorCode(error) === 'ENOENT' ? 'artifact-root-missing' : 'artifact-root-unreadable');
  }
  if (!rootBefore.isDirectory() || rootBefore.isSymbolicLink() || (rootBefore.mode & 0o077) !== 0) {
    return empty('consistency-not-established', 'artifact-root-unsafe');
  }
  let rootNamesBefore: string[];
  try {
    const listing = await listNames(fs, root, MAX_OBJECTS);
    if (listing.exceeded) return empty('consistency-not-established', 'artifact-root-entry-limit-exceeded');
    rootNamesBefore = listing.names;
  } catch {
    return empty('consistency-not-established', 'artifact-root-unreadable');
  }

  const unsafeEntries: string[] = rootNamesBefore
    .filter((name) => name !== MANIFEST && name !== 'objects')
    .map((name) => name);
  let manifestBefore: Stats;
  let manifestHandle: ReadOnlyArtifactHandle;
  let manifestBytes: Buffer;
  try {
    manifestBefore = await fs.lstat(path.join(root, MANIFEST));
    if (!manifestBefore.isFile() || manifestBefore.isSymbolicLink() || manifestBefore.nlink !== 1 ||
        (manifestBefore.mode & 0o077) !== 0 || manifestBefore.size > MAX_MANIFEST_BYTES) {
      return empty('consistency-not-established', 'artifact-manifest-unsafe');
    }
    manifestHandle = await fs.openRead(path.join(root, MANIFEST));
    try {
      const opened = await manifestHandle.stat();
      if (!opened.isFile() || opened.isSymbolicLink() || opened.nlink !== 1 || !sameIdentity(manifestBefore, opened)) {
        return empty('unstable', 'artifact-manifest-replaced-during-open');
      }
      manifestBytes = await manifestHandle.readFile();
      if (manifestBytes.length > MAX_MANIFEST_BYTES) return empty('consistency-not-established', 'artifact-manifest-too-large');
    } finally {
      await manifestHandle.close();
    }
  } catch (error) {
    return empty('consistency-not-established', errorCode(error) === 'ENOENT' ? 'artifact-manifest-missing' : 'artifact-manifest-unreadable');
  }

  let metadata: ReturnType<typeof NativeArtifactMetadataSchema.parse>[];
  try {
    const manifest = LocalArtifactManifestSchema.parse(JSON.parse(manifestBytes.toString('utf8')));
    metadata = manifest.artifacts.map((item) => NativeArtifactMetadataSchema.parse(item));
    if (metadata.length > MAX_OBJECTS || metadata.some((item) => !SAFE_ID.test(item.artifactId)) ||
        new Set(metadata.map((item) => item.artifactId)).size !== metadata.length) {
      return empty('consistency-not-established', 'artifact-manifest-identities-invalid');
    }
    if (metadata.some((item) => !KINDS.includes(item.kind as typeof KINDS[number]))) {
      return empty('consistency-not-established', 'artifact-manifest-kind-unsupported');
    }
  } catch {
    return empty('consistency-not-established', 'artifact-manifest-invalid');
  }
  if (metadata.reduce((total, item) => total + item.sizeBytes, 0) > MAX_TOTAL_BYTES) {
    return empty('consistency-not-established', 'artifact-observation-size-limit-exceeded');
  }

  const artifactKey = (item: ReturnType<typeof NativeArtifactMetadataSchema.parse>): string =>
    item.storageLayout === 'content-addressed-sha256'
      ? `sha256/${item.sha256.slice(0, 2)}/${item.sha256}.blob`
      : `${item.kind}/${item.artifactId}.blob`;
  const known = new Map<string, ReturnType<typeof NativeArtifactMetadataSchema.parse>[]>();
  for (const item of metadata) {
    const key = artifactKey(item);
    const group = known.get(key) ?? [];
    group.push(item);
    known.set(key, group);
  }
  const listed = new Map<string, string[]>();
  const directories = new Map<string, { directory: string; before: Stats; names: string[] }>();
  let entryCount = 0;
  let observedBytes = 0;
  let objectsRootBefore: Stats;
  let objectsNamesBefore: string[];
  try {
    objectsRootBefore = await fs.lstat(path.join(root, 'objects'));
    if (!objectsRootBefore.isDirectory() || objectsRootBefore.isSymbolicLink() || (objectsRootBefore.mode & 0o077) !== 0) {
      return empty('consistency-not-established', 'artifact-objects-root-unsafe');
    }
    const listing = await listNames(fs, path.join(root, 'objects'), MAX_OBJECTS);
    if (listing.exceeded) {
      return empty('consistency-not-established', 'artifact-objects-entry-limit-exceeded');
    }
    objectsNamesBefore = listing.names;
    for (const name of objectsNamesBefore) {
      if (!KINDS.includes(name as typeof KINDS[number]) && name !== 'sha256') unsafeEntries.push(`objects/${name}`);
    }
  } catch (error) {
    return empty('consistency-not-established', errorCode(error) === 'ENOENT' ? 'artifact-objects-root-missing' : 'artifact-objects-root-unreadable');
  }
  for (const kind of KINDS) {
    const directory = path.join(root, 'objects', kind);
    try {
      const directoryStat = await fs.lstat(directory);
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || (directoryStat.mode & 0o077) !== 0) {
        unsafeEntries.push(`objects/${kind}`);
        continue;
      }
      const listing = await listNames(fs, directory, MAX_OBJECTS - entryCount);
      if (listing.exceeded) return empty('consistency-not-established', 'artifact-observation-entry-limit-exceeded');
      const names = listing.names;
      entryCount += names.length;
      directories.set(kind, { directory, before: directoryStat, names });
      for (const name of names) {
        const relative = `objects/${kind}/${name}`;
        const match = /^(art_[a-f0-9-]{36})\.blob$/.exec(name);
        if (!match) {
          unsafeEntries.push(relative);
          continue;
        }
        const key = `${kind}/${name}`;
        const ids = listed.get(key) ?? [];
        ids.push(match[1]);
        listed.set(key, ids);
        const objectPath = path.join(directory, name);
        try {
          const before = await fs.lstat(objectPath);
          if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0) {
            unsafeEntries.push(relative);
            continue;
          }
          observedBytes += before.size;
          if (observedBytes > MAX_TOTAL_BYTES) return empty('consistency-not-established', 'artifact-observation-size-limit-exceeded');
          const handle = await fs.openRead(objectPath);
          try {
            const opened = await handle.stat();
            if (!opened.isFile() || opened.isSymbolicLink() || opened.nlink !== 1 || !sameIdentity(before, opened)) {
              unsafeEntries.push(relative);
              continue;
            }
            const bytes = await handle.readFile();
            const after = await handle.stat();
            if (!sameIdentity(opened, after) || bytes.length !== after.size) unsafeEntries.push(relative);
            const items = known.get(key);
            if (items && items.some((item) => bytes.length !== item.sizeBytes || hash(bytes) !== item.sha256)) {
              unsafeEntries.push(relative);
            }
          } finally {
            await handle.close();
          }
        } catch (error) {
          if (errorCode(error) !== 'ENOENT') unsafeEntries.push(relative);
        }
      }
    } catch (error) {
      return empty('consistency-not-established', errorCode(error) === 'ENOENT' ? `artifact-kind-directory-missing:${kind}` : `artifact-kind-directory-unreadable:${kind}`);
    }
  }

  if (objectsNamesBefore.includes('sha256')) {
    const shaRoot = path.join(root, 'objects', 'sha256');
    try {
      const shaRootStat = await fs.lstat(shaRoot);
      if (!shaRootStat.isDirectory() || shaRootStat.isSymbolicLink() || (shaRootStat.mode & 0o077) !== 0) {
        unsafeEntries.push('objects/sha256');
      } else {
        const shardListing = await listNames(fs, shaRoot, MAX_OBJECTS - entryCount);
        if (shardListing.exceeded) return empty('consistency-not-established', 'artifact-observation-entry-limit-exceeded');
        const shardNames = shardListing.names;
        entryCount += shardNames.length;
        directories.set('sha256', { directory: shaRoot, before: shaRootStat, names: shardNames });
        for (const shard of shardNames) {
          const shardRelative = `objects/sha256/${shard}`;
          if (!SAFE_SHARD_PREFIX.test(shard)) {
            unsafeEntries.push(shardRelative);
            continue;
          }
          const shardDirectory = path.join(shaRoot, shard);
          const shardStat = await fs.lstat(shardDirectory);
          if (!shardStat.isDirectory() || shardStat.isSymbolicLink() || (shardStat.mode & 0o077) !== 0) {
            unsafeEntries.push(shardRelative);
            continue;
          }
          const listing = await listNames(fs, shardDirectory, MAX_OBJECTS - entryCount);
          if (listing.exceeded) return empty('consistency-not-established', 'artifact-observation-entry-limit-exceeded');
          const names = listing.names;
          entryCount += names.length;
          directories.set(`sha256/${shard}`, { directory: shardDirectory, before: shardStat, names });
          for (const name of names) {
            const relative = `objects/sha256/${shard}/${name}`;
            const match = CONTENT_BLOB_NAME.exec(name);
            if (!match || !match[1].startsWith(shard)) {
              unsafeEntries.push(relative);
              continue;
            }
            const key = `sha256/${shard}/${name}`;
            const ids = listed.get(key) ?? [];
            ids.push(`sha256:${match[1]}`);
            listed.set(key, ids);
            const objectPath = path.join(shardDirectory, name);
            try {
              const before = await fs.lstat(objectPath);
              if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0) {
                unsafeEntries.push(relative);
                continue;
              }
              observedBytes += before.size;
              if (observedBytes > MAX_TOTAL_BYTES) return empty('consistency-not-established', 'artifact-observation-size-limit-exceeded');
              const handle = await fs.openRead(objectPath);
              try {
                const opened = await handle.stat();
                if (!opened.isFile() || opened.isSymbolicLink() || opened.nlink !== 1 || !sameIdentity(before, opened)) {
                  unsafeEntries.push(relative);
                  continue;
                }
                const bytes = await handle.readFile();
                const after = await handle.stat();
                const actualDigest = hash(bytes);
                if (!sameIdentity(opened, after) || bytes.length !== after.size || actualDigest !== match[1]) {
                  unsafeEntries.push(relative);
                }
                const items = known.get(key);
                if (items && items.some((item) => bytes.length !== item.sizeBytes || actualDigest !== item.sha256)) {
                  unsafeEntries.push(relative);
                }
              } finally {
                await handle.close();
              }
            } catch (error) {
              if (errorCode(error) !== 'ENOENT') unsafeEntries.push(relative);
            }
          }
        }
      }
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        return empty('consistency-not-established', 'artifact-kind-directory-unreadable:sha256');
      }
    }
  }

  const orphanFileIds: string[] = [];
  for (const [key, ids] of listed) if (!known.has(key)) orphanFileIds.push(...ids);
  const missingArtifactIds = metadata.filter((item) => !listed.has(artifactKey(item))).map((item) => item.artifactId);
  const corruptArtifactIds = metadata.filter((item) => unsafeEntries.includes(`objects/${artifactKey(item)}`)).map((item) => item.artifactId);

  let unstable = false;
  try {
    const rootAfter = await fs.lstat(root);
    if (!sameIdentity(rootBefore, rootAfter)) unstable = true;
    const rootListingAfter = await listNames(fs, root, MAX_OBJECTS);
    if (rootListingAfter.exceeded || stableNames(rootNamesBefore) !== stableNames(rootListingAfter.names)) unstable = true;
    const objectsRootAfter = await fs.lstat(path.join(root, 'objects'));
    if (!sameIdentity(objectsRootBefore, objectsRootAfter)) unstable = true;
    const objectsListingAfter = await listNames(fs, path.join(root, 'objects'), MAX_OBJECTS);
    if (objectsListingAfter.exceeded || stableNames(objectsNamesBefore) !== stableNames(objectsListingAfter.names)) unstable = true;
    const manifestAfter = await fs.lstat(path.join(root, MANIFEST));
    if (!sameIdentity(manifestBefore, manifestAfter)) unstable = true;
    for (const recorded of directories.values()) {
      const after = await fs.lstat(recorded.directory);
      const listingAfter = await listNames(fs, recorded.directory, MAX_OBJECTS);
      if (listingAfter.exceeded || !sameIdentity(recorded.before, after) || stableNames(recorded.names) !== stableNames(listingAfter.names)) unstable = true;
    }
  } catch {
    unstable = true;
  }

  const result: LocalArtifactObservation = {
    state: unstable ? 'unstable' : unsafeEntries.length ? 'consistency-not-established' : 'stable',
    orphanFileIds: [...new Set(orphanFileIds)].sort(),
    missingArtifactIds: [...new Set(missingArtifactIds)].sort(),
    corruptArtifactIds: [...new Set(corruptArtifactIds)].sort(),
    unsafeEntries: [...new Set(unsafeEntries)].sort(),
  };
  return result;
}

function empty(state: ObservationState, reason: string): LocalArtifactObservation {
  return { state, orphanFileIds: [], missingArtifactIds: [], corruptArtifactIds: [], unsafeEntries: [], reason };
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined;
}
