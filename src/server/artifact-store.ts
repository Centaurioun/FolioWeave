import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { mkdir, open, readFile, readdir, lstat, link, unlink, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { NativeArtifactMetadata, NativeArtifactMetadataSchema, type NativeJobState } from '../../packages/contracts/src/index.ts';
import { fencedAtomicReplaceFile } from './fenced-persistence.ts';
import {
  assertOwnedPrivateDirectory,
  DEFAULT_READONLY_MAX_ARTIFACT_BYTES,
  DEFAULT_READONLY_MAX_METADATA_BYTES,
  isMissingFsError,
  isUnchangedFileStat,
  readOwnedPrivateFile,
} from './readonly-fs-helpers.ts';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';

const MANIFEST = 'artifact-manifest-v1.json';
export const LocalArtifactManifestSchema = z.object({ schemaVersion: z.literal(1), artifacts: z.array(NativeArtifactMetadataSchema) }).strict();
const HASH = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const SAFE_ID = /^art_[a-f0-9-]{36}$/;
type ValidationStatus = 'unverified' | 'structural';
const BIND_SERVER_WRITER_FENCE = Symbol('bind server writer fence');

export interface LocalArtifactStoreOptions {
  now?: () => number;
  fault?: (point: string) => void | Promise<void>;
  /** Missing, failed, or nonterminal lookups never authorize derivative deletion. */
  jobStateLookup?: (jobId: string) => Promise<NativeJobState | null>;
  fenceToken?: WriterFenceToken;
}

/**
 * Local immutable artifact storage. The caller supplies only trusted root configuration;
 * IDs and all relative object names are generated here. Portable Node/Bun fs APIs cannot
 * make every multi-syscall operation immune to a hostile process running as the same OS
 * user. The store narrows that risk with private roots, O_NOFOLLOW, exclusive creation,
 * inode checks, and no request-controlled paths; it is not a defense against same-UID races.
 */
export class LocalArtifactStore {
  private root: string;
  private readonly now: () => number;
  private readonly fault: (point: string) => void | Promise<void>;
  private readonly jobStateLookup?: LocalArtifactStoreOptions['jobStateLookup'];
  private fenceToken?: WriterFenceToken;
  private artifacts = new Map<string, NativeArtifactMetadata>();
  private loaded = false;
  private poisoned = false;
  private queue: Promise<void> = Promise.resolve();

  [BIND_SERVER_WRITER_FENCE](token: WriterFenceToken, bind = true): void {
    if (this.fenceToken && this.fenceToken !== token) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
    assertWriterFenceToken(token);
    if (bind) this.fenceToken = token;
  }

  constructor(rootDir: string, options: LocalArtifactStoreOptions = {}) {
    if (!rootDir || !isAbsolute(rootDir)) throw new Error('Artifact root must be absolute');
    this.root = resolve(rootDir);
    this.now = options.now ?? Date.now;
    this.fault = options.fault ?? (() => undefined);
    this.jobStateLookup = options.jobStateLookup;
    this.fenceToken = options.fenceToken;
  }

  // A reader must never initialize storage, reconcile jobs, or expose a writer handle.
  static async openProductionReader(rootDir:string) {
    const store=new LocalArtifactStore(rootDir);
    const folders=[store.root,join(store.root,'objects'),...['source','derivative','report'].map(k=>join(store.root,'objects',k))];
    const pins=await Promise.all(folders.map(async folder=>{
      const stat=await lstat(folder);
      if (!stat.isDirectory() || await realpath(folder)!==folder || (stat.mode & 0o077) || stat.uid!==process.getuid?.())
        throw new Error('ARTIFACT_DIRECTORY_UNAVAILABLE');
      return {folder,dev:stat.dev,ino:stat.ino};
    }));
    async function unchanged() {
      for (const pin of pins) {
        const current=await lstat(pin.folder);
        if (!current.isDirectory() || current.dev!==pin.dev || current.ino!==pin.ino ||
            (current.mode & 0o077) || current.uid!==process.getuid?.()) throw new Error('ARTIFACT_STORE_CHANGED');
      }
    }
    const manifest=join(store.root,MANIFEST);
    const stat=await lstat(manifest);
    if (stat.size>32*1024*1024 || stat.uid!==process.getuid?.()) throw new Error('ARTIFACT_INDEX_UNAVAILABLE');
    store.artifacts=await store.readManifest(manifest);
    store.loaded=true;
    await unchanged();
    return {
      get:(id:string)=>store.get(id),
      async read(id:string) {
        const meta=await store.get(id);
        if (!meta || meta.cleanupState!=='active' || meta.sizeBytes>128*1024*1024) throw new Error('ARTIFACT_UNAVAILABLE');
        await unchanged();
        const before=await lstat(store.objectPath(meta));
        if (before.size!==meta.sizeBytes || before.uid!==process.getuid?.()) throw new Error('ARTIFACT_CHANGED');
        const bytes=await store.read(id);
        await unchanged();
        const current=await lstat(manifest);
        if (current.ino!==stat.ino || current.dev!==stat.dev || current.mtimeMs!==stat.mtimeMs)
          throw new Error('ARTIFACT_INDEX_CHANGED');
        return bytes;
      },
    };
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    await this.ensureSafeDirectory(this.root);
    this.root = await realpath(this.root);
    await this.ensureSafeDirectory(join(this.root, 'objects'));
    await this.ensureSafeDirectory(join(this.root, 'objects', 'source'));
    await this.ensureSafeDirectory(join(this.root, 'objects', 'derivative'));
    await this.ensureSafeDirectory(join(this.root, 'objects', 'report'));
    const manifestPath = join(this.root, MANIFEST);
    try {
      this.artifacts = await this.readManifest(manifestPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.artifacts = new Map();
      await this.persistManifest(this.artifacts);
    }
    this.loaded = true;
  }

  async putSource(input: { projectId: string; bytes: Buffer; validationStatus?: ValidationStatus }): Promise<NativeArtifactMetadata> {
    return this.serialize(async () => this.put(input, 'source'));
  }

  async putDerivative(input: { projectId: string; sourceArtifactId: string; jobId: string; bytes: Buffer; validationStatus?: ValidationStatus; cleanupEligible?: boolean }): Promise<NativeArtifactMetadata> {
    return this.serialize(async () => {
      this.requireLoaded();
      const source = this.artifacts.get(input.sourceArtifactId);
      if (!source || source.kind !== 'source' || source.projectId !== input.projectId) throw new Error('Derivative source artifact is missing or mismatched');
      return this.put(input, 'derivative');
    });
  }

  async putReport(input: { projectId: string; sourceArtifactId: string; jobId: string; bytes: Buffer }): Promise<NativeArtifactMetadata> {
    return this.serialize(async () => {
      this.requireLoaded();
      const source = this.artifacts.get(input.sourceArtifactId);
      if (!source || source.kind !== 'source' || source.projectId !== input.projectId) throw new Error('Report source artifact is missing or mismatched');
      return this.put({ ...input, validationStatus: 'structural' }, 'report');
    });
  }

  async get(artifactId: string): Promise<NativeArtifactMetadata | null> {
    this.requireLoaded();
    if (!SAFE_ID.test(artifactId)) return null;
    const value = this.artifacts.get(artifactId);
    return value ? { ...value } : null;
  }

  async read(artifactId: string): Promise<Buffer> {
    this.requireLoaded();
    const metadata = this.artifacts.get(artifactId);
    if (!metadata || !SAFE_ID.test(artifactId)) throw new Error('Artifact not found');
    const path = this.objectPath(metadata);
    const before = await lstat(path);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) throw new Error('Unsafe artifact object');
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let bytes: Buffer;
    try {
      const after = await file.stat();
      if (!after.isFile() || after.nlink !== 1 || before.dev !== after.dev || before.ino !== after.ino) throw new Error('Artifact object changed during read');
      bytes = await file.readFile();
    } finally { await file.close(); }
    if (bytes.length !== metadata.sizeBytes || HASH(bytes) !== metadata.sha256) throw new Error('Artifact integrity check failed');
    return bytes;
  }

  async list(): Promise<NativeArtifactMetadata[]> {
    this.requireLoaded();
    return [...this.artifacts.values()].map(value => ({ ...value }));
  }

  async readOnlyGet(artifactId: string): Promise<NativeArtifactMetadata | null> {
    if (!SAFE_ID.test(artifactId)) return null;
    const { artifacts } = await this.readOnlySnapshot();
    const value = artifacts.get(artifactId);
    return value ? { ...value } : null;
  }

  async readOnlyList(): Promise<NativeArtifactMetadata[]> {
    const { artifacts } = await this.readOnlySnapshot();
    return [...artifacts.values()].map((value) => ({ ...value }));
  }

  async readOnlyRead(artifactId: string): Promise<Buffer> {
    if (!SAFE_ID.test(artifactId)) throw new Error('Artifact not found');
    const { artifacts, manifestStat } = await this.readOnlySnapshot();
    const metadata = artifacts.get(artifactId);
    if (!metadata || !manifestStat) throw new Error('Artifact not found');
    const bytes = await this.readOnlyObjectBytes(metadata);
    const currentManifest = await lstat(join(this.root, MANIFEST));
    if (!isUnchangedFileStat(manifestStat, currentManifest)) {
      throw new Error('ARTIFACT_INDEX_CHANGED');
    }
    return bytes;
  }

  async readOnlyAudit(): Promise<{ orphanFileIds: string[]; missingArtifactIds: string[]; corruptArtifactIds: string[] }> {
    const { exists, artifacts } = await this.readOnlySnapshot();
    if (!exists) {
      return { orphanFileIds: [], missingArtifactIds: [], corruptArtifactIds: [] };
    }
    const orphanFileIds = await this.collectReadOnlyOrphans(new Set(artifacts.keys()));
    const missingArtifactIds: string[] = [];
    const corruptArtifactIds: string[] = [];
    for (const metadata of artifacts.values()) {
      const status = await this.classifyReadOnlyArtifact(metadata);
      if (status === 'missing') missingArtifactIds.push(metadata.artifactId);
      else if (status === 'corrupt') corruptArtifactIds.push(metadata.artifactId);
    }
    return {
      orphanFileIds: orphanFileIds.sort(),
      missingArtifactIds: missingArtifactIds.sort(),
      corruptArtifactIds: corruptArtifactIds.sort(),
    };
  }

  async recordMaterialization(record: NonNullable<NativeArtifactMetadata['materializations']>[number]): Promise<void> {
    return this.serialize(async () => {
      this.requireWritable();
      const derivative = this.artifacts.get(record.derivativeArtifactId);
      const source = this.artifacts.get(record.sourceArtifactId);
      if (!derivative || derivative.kind !== 'derivative' || derivative.projectId !== record.projectId ||
          derivative.sha256 !== record.sha256 || derivative.sizeBytes !== record.sizeBytes ||
          derivative.sourceArtifactId !== record.sourceArtifactId || derivative.jobId !== record.jobId ||
          !source || source.kind !== 'source' || source.projectId !== record.projectId || source.sha256 !== record.sourceSha256) {
        throw new Error('Materialization provenance lineage or digest mismatch');
      }
      const current = derivative.materializations ?? [];
      if (current.some((item) => item.materializationId === record.materializationId || item.fileName === record.fileName)) {
        throw new Error('Materialization identity already exists');
      }
      const updated = NativeArtifactMetadataSchema.parse({ ...derivative, materializations: [...current, record] });
      const next = new Map(this.artifacts);
      next.set(derivative.artifactId, updated);
      await this.persistManifest(next);
      this.artifacts = next;
    });
  }

  async audit(): Promise<{ orphanFileIds: string[]; missingArtifactIds: string[]; corruptArtifactIds: string[] }> {
    this.requireLoaded();
    const known = new Set(this.artifacts.keys());
    const orphanFileIds: string[] = [];
    for (const kind of ['source', 'derivative', 'report'] as const) {
      const entries = await readdir(join(this.root, 'objects', kind), { withFileTypes: true });
      for (const entry of entries) {
        const match = /^(art_[a-f0-9-]{36})\.blob$/.exec(entry.name);
        if (match && !known.has(match[1])) orphanFileIds.push(match[1]);
      }
    }
    const missingArtifactIds: string[] = [];
    const corruptArtifactIds: string[] = [];
    for (const metadata of this.artifacts.values()) {
      try { await this.read(metadata.artifactId); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') missingArtifactIds.push(metadata.artifactId);
        else corruptArtifactIds.push(metadata.artifactId);
      }
    }
    return { orphanFileIds: orphanFileIds.sort(), missingArtifactIds: missingArtifactIds.sort(), corruptArtifactIds: corruptArtifactIds.sort() };
  }

  async cleanupEligibleDerivatives(): Promise<string[]> {
    return this.serialize(async () => {
      this.requireWritable();
      const selected: NativeArtifactMetadata[] = [];
      for (const item of this.artifacts.values()) {
        if (item.kind !== 'derivative' || !item.cleanupEligible || !item.jobId || !this.jobStateLookup) continue;
        try {
          const state = await this.jobStateLookup(item.jobId);
          if (state === 'succeeded' || state === 'failed') selected.push(item);
        } catch {
          // An unavailable authoritative job state is never permission to delete.
        }
      }
      if (selected.length === 0) return [];

      // Durably record intent before touching bytes. If a crash or unlink failure
      // interrupts cleanup, a restart can distinguish pending deletion from a live
      // artifact and retry without resurrecting active metadata.
      const pending = new Map(this.artifacts);
      for (const item of selected) pending.set(item.artifactId, { ...item, cleanupState: 'pending' });
      await this.persistManifest(pending);
      this.artifacts = pending;

      const removed: string[] = [];
      const completed = new Set<string>();
      for (const item of selected) {
        try {
          const path = this.objectPath(item);
          const stat = await lstat(path);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue;
          await this.fault('artifact-cleanup-unlink');
          assertWriterFenceToken(this.fenceToken);
          await unlink(path);
          removed.push(item.artifactId);
          completed.add(item.artifactId);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') completed.add(item.artifactId);
          else throw error;
        }
      }

      if (completed.size === 0) return [];
      await this.syncDirectory(join(this.root, 'objects', 'derivative'));
      const next = new Map(this.artifacts);
      for (const artifactId of completed) next.delete(artifactId);
      await this.persistManifest(next);
      this.artifacts = next;
      return removed;
    });
  }

  private async put(input: { projectId: string; bytes: Buffer; validationStatus?: ValidationStatus; sourceArtifactId?: string; jobId?: string; cleanupEligible?: boolean }, kind: 'source' | 'derivative' | 'report'): Promise<NativeArtifactMetadata> {
    this.requireWritable();
    assertWriterFenceToken(this.fenceToken);
    if (!input.projectId || input.projectId.length > 128 || !Buffer.isBuffer(input.bytes)) throw new Error('Invalid artifact input');
    if (input.validationStatus !== undefined && input.validationStatus !== 'unverified' && input.validationStatus !== 'structural') {
      throw new Error('Native-app-verified status requires validated native proof evidence');
    }
    const artifactId = `art_${randomUUID()}`;
    const folder = join(this.root, 'objects', kind);
    const finalPath = join(folder, `${artifactId}.blob`);
    const tempPath = join(folder, `.tmp-${randomUUID()}`);
    const originalHash = HASH(input.bytes);
    try {
      const file = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
      try {
        await file.writeFile(input.bytes);
        await this.fault('artifact-write');
        await file.sync();
        await this.fault('artifact-sync');
      } finally { await file.close(); }
      const check = await readFile(tempPath);
      if (HASH(check) !== originalHash) throw new Error('Artifact changed before publication');
    } catch (error) {
      try { await unlink(tempPath); } catch { /* absent after an earlier failure */ }
      throw error;
    }
    try {
      assertWriterFenceToken(this.fenceToken);
      await link(tempPath, finalPath); // Atomic no-replace publication on the same filesystem.
      await unlink(tempPath);
      await this.syncDirectory(folder);
      await this.fault('artifact-rename');
      const stat = await lstat(finalPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('Unsafe published artifact');
      const stored = await readFile(finalPath);
      if (stored.length !== input.bytes.length || HASH(stored) !== originalHash) throw new Error('Published artifact integrity check failed');
      const metadata = NativeArtifactMetadataSchema.parse({
        schemaVersion: 1,
        artifactId,
        kind,
        sha256: originalHash,
        sizeBytes: stored.length,
        createdAt: new Date(this.now()).toISOString(),
        projectId: input.projectId,
        ...(input.sourceArtifactId ? { sourceArtifactId: input.sourceArtifactId } : {}),
        ...(input.jobId ? { jobId: input.jobId } : {}),
        validationStatus: input.validationStatus ?? 'unverified',
        cleanupState: 'active',
        cleanupEligible: kind === 'derivative' && input.cleanupEligible === true,
      });
      const next = new Map(this.artifacts);
      next.set(artifactId, metadata);
      await this.persistManifest(next);
      this.artifacts = next;
      return { ...metadata };
    } catch (error) {
      // A published but unmanifested blob is deliberately retained and reported as orphan.
      try { await unlink(tempPath); } catch { /* temp may already be gone */ }
      throw error;
    }
  }

  private objectPath(metadata: NativeArtifactMetadata): string {
    if (!SAFE_ID.test(metadata.artifactId) || !['source', 'derivative', 'report'].includes(metadata.kind)) throw new Error('Invalid artifact reference');
    return join(this.root, 'objects', metadata.kind, `${metadata.artifactId}.blob`);
  }

  private async persistManifest(entries: Map<string, NativeArtifactMetadata>): Promise<void> {
    const path = join(this.root, MANIFEST);
    const temp = join(this.root, `.manifest-${randomUUID()}.tmp`);
    const content = Buffer.from(JSON.stringify({ schemaVersion: 1, artifacts: [...entries.values()] }));
    await fencedAtomicReplaceFile({
      targetPath: path,
      tempPath: temp,
      content,
      directoryPath: this.root,
      fenceToken: this.fenceToken,
      onAfterWrite: () => this.fault('manifest-write'),
      onAfterSync: () => this.fault('manifest-sync'),
      onBeforeRename: () => this.fault('manifest-before-rename'),
      onAfterRename: () => this.fault('manifest-after-rename'),
      onBeforeDirSync: () => this.fault('manifest-directory-sync'),
      // Kept as a post-durability injection point for existing callers/tests.
      onAfterDirSync: () => this.fault('manifest-rename'),
      onFailure: async ({ renamed, directorySynced }) => {
        if (renamed) {
          try {
            this.artifacts = await this.readManifest(path);
          } catch {
            this.poisoned = true;
          }
          if (!directorySynced) this.poisoned = true;
        }
      },
    });
  }

  private async readOnlySnapshot(): Promise<{
    exists: boolean;
    artifacts: Map<string, NativeArtifactMetadata>;
    manifestStat: Stats | null;
  }> {
    const rootStat = await assertOwnedPrivateDirectory(this.root, 'ARTIFACT_DIRECTORY_UNAVAILABLE');
    if (!rootStat) return { exists: false, artifacts: new Map(), manifestStat: null };
    const manifestPath = join(this.root, MANIFEST);
    const manifest = await readOwnedPrivateFile(manifestPath, {
      maxBytes: DEFAULT_READONLY_MAX_METADATA_BYTES,
      unsafeMessage: 'Unsafe artifact manifest',
      changedMessage: 'Artifact manifest changed during open',
      tooLargeMessage: 'ARTIFACT_INDEX_UNAVAILABLE',
    });
    if (!manifest) return { exists: true, artifacts: new Map(), manifestStat: null };
    return {
      exists: true,
      artifacts: parseArtifactManifestText(manifest.bytes.toString('utf8')),
      manifestStat: manifest.stat,
    };
  }

  private async readOnlyObjectBytes(metadata: NativeArtifactMetadata): Promise<Buffer> {
    if (metadata.sizeBytes > DEFAULT_READONLY_MAX_ARTIFACT_BYTES) {
      throw new Error('ARTIFACT_UNAVAILABLE');
    }
    await assertOwnedPrivateDirectory(join(this.root, 'objects'), 'ARTIFACT_DIRECTORY_UNAVAILABLE');
    await assertOwnedPrivateDirectory(join(this.root, 'objects', metadata.kind), 'ARTIFACT_DIRECTORY_UNAVAILABLE');
    const objectFile = await readOwnedPrivateFile(this.objectPath(metadata), {
      maxBytes: DEFAULT_READONLY_MAX_ARTIFACT_BYTES,
      unsafeMessage: 'Unsafe artifact object',
      changedMessage: 'Artifact object changed during read',
      tooLargeMessage: 'ARTIFACT_UNAVAILABLE',
    });
    if (!objectFile) {
      const missing = new Error('Artifact not found') as NodeJS.ErrnoException;
      missing.code = 'ENOENT';
      throw missing;
    }
    if (objectFile.bytes.length !== metadata.sizeBytes || HASH(objectFile.bytes) !== metadata.sha256) {
      throw new Error('Artifact integrity check failed');
    }
    return objectFile.bytes;
  }

  private async classifyReadOnlyArtifact(metadata: NativeArtifactMetadata): Promise<'ok' | 'missing' | 'corrupt'> {
    try {
      await this.readOnlyObjectBytes(metadata);
      return 'ok';
    } catch (error) {
      return isMissingFsError(error) ? 'missing' : 'corrupt';
    }
  }

  private async collectReadOnlyOrphans(known: ReadonlySet<string>): Promise<string[]> {
    const objectsDir = await assertOwnedPrivateDirectory(join(this.root, 'objects'), 'ARTIFACT_DIRECTORY_UNAVAILABLE');
    if (!objectsDir) return [];
    const orphanFileIds: string[] = [];
    for (const kind of ['source', 'derivative', 'report'] as const) {
      const kindOrphans = await collectReadOnlyOrphansInKind(join(this.root, 'objects', kind), known);
      orphanFileIds.push(...kindOrphans);
    }
    return orphanFileIds;
  }

  private async readManifest(manifestPath: string): Promise<Map<string, NativeArtifactMetadata>> {
    const stat = await lstat(manifestPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('Unsafe artifact manifest');
    const file = await open(manifestPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await file.stat();
      if (opened.dev !== stat.dev || opened.ino !== stat.ino || !opened.isFile() || opened.nlink !== 1) throw new Error('Artifact manifest changed during open');
      return parseArtifactManifestText(await file.readFile('utf8'));
    } finally { await file.close(); }
  }

  private async ensureSafeDirectory(path: string): Promise<void> {
    const absolute = resolve(path);
    await mkdir(absolute, { recursive: true, mode: 0o700 });
    const stat = await lstat(absolute);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
      throw new Error(`Unsafe or non-private artifact directory: ${absolute}`);
    }
    // Once the configured root is canonicalized, all managed descendants must remain
    // beneath it without symlink components. Ancestors chosen by the OS (for example
    // macOS /tmp -> /private/tmp) are trusted configuration, not request input.
    if (absolute !== this.root) {
      const relative = absolute.slice(this.root.length).split(sep).filter(Boolean);
      let current = this.root;
      for (const component of relative) {
        current = join(current, component);
        const child = await lstat(current);
        if (!child.isDirectory() || child.isSymbolicLink()) throw new Error(`Unsafe artifact directory: ${current}`);
      }
    }
  }

  private async syncDirectory(path: string): Promise<void> {
    const handle = await open(path, constants.O_RDONLY);
    try { await handle.sync(); } finally { await handle.close(); }
  }

  private requireLoaded(): void {
    if (!this.loaded) throw new Error('Artifact store is not loaded');
  }

  private requireWritable(): void {
    this.requireLoaded();
    if (this.poisoned) throw new Error('Artifact store writer is poisoned after an uncertain manifest commit; restart and reconcile before writing');
  }

  private async serialize<T>(operation: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>(resolve => { release = resolve; });
    const prior = this.queue;
    this.queue = prior.then(() => next);
    await prior;
    try { return await operation(); } finally { release(); }
  }
}

const ORPHAN_BLOB_NAME = /^(art_[a-f0-9-]{36})\.blob$/;

function parseOrphanArtifactId(name: string, known: ReadonlySet<string>): string | null {
  const match = ORPHAN_BLOB_NAME.exec(name);
  if (!match) return null;
  return known.has(match[1]) ? null : match[1];
}

async function collectReadOnlyOrphansInKind(kindPath: string, known: ReadonlySet<string>): Promise<string[]> {
  const kindStat = await assertOwnedPrivateDirectory(kindPath, 'ARTIFACT_DIRECTORY_UNAVAILABLE');
  if (!kindStat) return [];
  const entries = await readdir(kindPath, { withFileTypes: true });
  return entries
    .map((entry) => parseOrphanArtifactId(entry.name, known))
    .filter((artifactId): artifactId is string => artifactId !== null);
}

function parseArtifactManifestText(text: string): Map<string, NativeArtifactMetadata> {
  const value = LocalArtifactManifestSchema.parse(JSON.parse(text));
  const map = new Map<string, NativeArtifactMetadata>();
  for (const raw of value.artifacts) {
    const entry = NativeArtifactMetadataSchema.parse(raw);
    if (!SAFE_ID.test(entry.artifactId) || map.has(entry.artifactId)) {
      throw new Error('Invalid or duplicate artifact identity');
    }
    map.set(entry.artifactId, { ...entry, cleanupState: entry.cleanupState ?? 'active' });
  }
  return map;
}

export function bindArtifactStoreWriterFence(store: LocalArtifactStore, token: WriterFenceToken): void {
  if (!(store instanceof LocalArtifactStore)) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
  store[BIND_SERVER_WRITER_FENCE](token, true);
}

export function assertArtifactStoreWriterFenceBinding(store: LocalArtifactStore, token: WriterFenceToken): void {
  if (!(store instanceof LocalArtifactStore)) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
  store[BIND_SERVER_WRITER_FENCE](token, false);
}
