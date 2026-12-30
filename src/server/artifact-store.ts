import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, lstat, link, unlink, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { NativeArtifactMetadata, NativeArtifactMetadataSchema, type NativeJobState } from '../../packages/contracts/src/index.ts';
import { fencedAtomicReplaceFile } from './fenced-persistence.ts';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';

const MANIFEST = 'artifact-manifest-v1.json';
export const LocalArtifactManifestSchema = z.object({ schemaVersion: z.literal(1), artifacts: z.array(NativeArtifactMetadataSchema) }).strict();
const HASH = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const SAFE_ID = /^art_[a-f0-9-]{36}$/;
const SAFE_SHA256 = /^[a-f0-9]{64}$/;
const SAFE_SHARD_PREFIX = /^[a-f0-9]{2}$/;
const STREAM_CHUNK_BYTES = 64 * 1024;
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
  private sourcesByProjectAndSha = new Map<string, string>();
  private artifactsByJobId = new Map<string, Set<string>>();
  private contentAddressedRefCount = new Map<string, number>();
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
    store.setArtifacts(await store.readManifest(manifest));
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
    await this.ensureSafeDirectory(join(this.root, 'objects', 'sha256'));
    const manifestPath = join(this.root, MANIFEST);
    try {
      this.setArtifacts(await this.readManifest(manifestPath));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.setArtifacts(new Map());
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

  async findSourceBySha256(projectId: string, sha256: string): Promise<NativeArtifactMetadata | null> {
    this.requireLoaded();
    if (!projectId || !SAFE_SHA256.test(sha256)) return null;
    const artifactId = this.sourcesByProjectAndSha.get(`${projectId}\u0000${sha256}`);
    if (!artifactId) return null;
    const value = this.artifacts.get(artifactId);
    return value ? { ...value } : null;
  }

  async listByJobId(jobId: string): Promise<NativeArtifactMetadata[]> {
    this.requireLoaded();
    if (!jobId) return [];
    const ids = this.artifactsByJobId.get(jobId);
    if (!ids) return [];
    const results: NativeArtifactMetadata[] = [];
    for (const id of ids) {
      const value = this.artifacts.get(id);
      if (value) results.push({ ...value });
    }
    return results;
  }

  async verifyIntegrity(artifactId: string): Promise<NativeArtifactMetadata> {
    this.requireLoaded();
    const metadata = this.artifacts.get(artifactId);
    if (!metadata || !SAFE_ID.test(artifactId)) throw new Error('Artifact not found');
    const path = this.objectPath(metadata);
    const verified = await this.streamHashFile(path);
    if (verified.sizeBytes !== metadata.sizeBytes || verified.sha256 !== metadata.sha256) {
      throw new Error('Artifact integrity check failed');
    }
    return { ...metadata };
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
      this.setArtifacts(next);
    });
  }

  async audit(): Promise<{ orphanFileIds: string[]; missingArtifactIds: string[]; corruptArtifactIds: string[] }> {
    this.requireLoaded();
    const legacyKnown = new Set<string>();
    for (const metadata of this.artifacts.values()) {
      if (metadata.storageLayout !== 'content-addressed-sha256') {
        legacyKnown.add(metadata.artifactId);
      }
    }
    const orphanFileIds: string[] = [];
    for (const kind of ['source', 'derivative', 'report'] as const) {
      const entries = await readdir(join(this.root, 'objects', kind), { withFileTypes: true });
      for (const entry of entries) {
        const match = /^(art_[a-f0-9-]{36})\.blob$/.exec(entry.name);
        if (match && !legacyKnown.has(match[1])) orphanFileIds.push(match[1]);
      }
    }
    const shaRoot = join(this.root, 'objects', 'sha256');
    const shardEntries = await readdir(shaRoot, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const shard of shardEntries) {
      if (!shard.isDirectory() || !SAFE_SHARD_PREFIX.test(shard.name)) continue;
      const entries = await readdir(join(shaRoot, shard.name), { withFileTypes: true });
      for (const entry of entries) {
        const match = /^([a-f0-9]{64})\.blob$/.exec(entry.name);
        if (!match) continue;
        const digest = match[1];
        if (!digest.startsWith(shard.name) || !this.contentAddressedRefCount.has(digest)) {
          orphanFileIds.push(`sha256:${digest}`);
        }
      }
    }
    const missingArtifactIds: string[] = [];
    const corruptArtifactIds: string[] = [];
    const pathVerificationCache = new Map<string, { ok: true; sizeBytes: number; sha256: string } | { ok: false; missing: boolean }>();
    for (const metadata of this.artifacts.values()) {
      const path = this.objectPath(metadata);
      let cached = pathVerificationCache.get(path);
      if (!cached) {
        try {
          const verified = await this.streamHashFile(path);
          cached = { ok: true, sizeBytes: verified.sizeBytes, sha256: verified.sha256 };
        } catch (error) {
          cached = { ok: false, missing: (error as NodeJS.ErrnoException).code === 'ENOENT' };
        }
        pathVerificationCache.set(path, cached);
      }
      if (!cached.ok) {
        if (cached.missing) missingArtifactIds.push(metadata.artifactId);
        else corruptArtifactIds.push(metadata.artifactId);
      } else if (cached.sizeBytes !== metadata.sizeBytes || cached.sha256 !== metadata.sha256) {
        corruptArtifactIds.push(metadata.artifactId);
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
      this.setArtifacts(pending);

      const remainingContentRefs = new Map(this.contentAddressedRefCount);
      const removed: string[] = [];
      const completed = new Set<string>();
      const syncedDirs = new Set<string>();
      for (const item of selected) {
        if (item.storageLayout === 'content-addressed-sha256') {
          const currentRefs = remainingContentRefs.get(item.sha256) ?? 0;
          if (currentRefs > 1) {
            // Another active manifest entry still references this content-addressed blob.
            remainingContentRefs.set(item.sha256, currentRefs - 1);
            removed.push(item.artifactId);
            completed.add(item.artifactId);
            continue;
          }
          try {
            const path = this.objectPath(item);
            const stat = await lstat(path);
            if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue;
            await this.fault('artifact-cleanup-unlink');
            assertWriterFenceToken(this.fenceToken);
            await unlink(path);
            syncedDirs.add(dirname(path));
            remainingContentRefs.delete(item.sha256);
            removed.push(item.artifactId);
            completed.add(item.artifactId);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              remainingContentRefs.delete(item.sha256);
              completed.add(item.artifactId);
            } else throw error;
          }
          continue;
        }
        try {
          const path = this.objectPath(item);
          const stat = await lstat(path);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue;
          await this.fault('artifact-cleanup-unlink');
          assertWriterFenceToken(this.fenceToken);
          await unlink(path);
          syncedDirs.add(dirname(path));
          removed.push(item.artifactId);
          completed.add(item.artifactId);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') completed.add(item.artifactId);
          else throw error;
        }
      }

      if (completed.size === 0) return [];
      for (const dir of syncedDirs) {
        await this.syncDirectory(dir);
      }
      const next = new Map(this.artifacts);
      for (const artifactId of completed) next.delete(artifactId);
      await this.persistManifest(next);
      this.setArtifacts(next);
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
    const originalHash = HASH(input.bytes);
    const prefix = originalHash.slice(0, 2);
    const shardDir = join(this.root, 'objects', 'sha256', prefix);
    await this.ensureSafeDirectory(shardDir);
    const finalPath = join(shardDir, `${originalHash}.blob`);
    const tempPath = join(shardDir, `.tmp-${randomUUID()}`);

    let blobExists = false;
    try {
      await lstat(finalPath);
      blobExists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    if (!blobExists) {
      try {
        const file = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
        try {
          await file.writeFile(input.bytes);
          await this.fault('artifact-write');
          await file.sync();
          await this.fault('artifact-sync');
        } finally { await file.close(); }
      } catch (error) {
        try { await unlink(tempPath); } catch { /* absent after an earlier failure */ }
        throw error;
      }
      try {
        assertWriterFenceToken(this.fenceToken);
        try {
          await link(tempPath, finalPath); // Atomic no-replace publication on the same filesystem.
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        await unlink(tempPath);
        await this.syncDirectory(shardDir);
        await this.fault('artifact-rename');
      } catch (error) {
        // A published but unmanifested blob is deliberately retained and reported as orphan.
        try { await unlink(tempPath); } catch { /* temp may already be gone */ }
        throw error;
      }
    }

    const verified = await this.streamHashFile(finalPath);
    if (verified.sizeBytes !== input.bytes.length || verified.sha256 !== originalHash) {
      throw new Error('Published artifact integrity check failed');
    }

    const metadata = NativeArtifactMetadataSchema.parse({
      schemaVersion: 1,
      artifactId,
      kind,
      sha256: originalHash,
      sizeBytes: verified.sizeBytes,
      createdAt: new Date(this.now()).toISOString(),
      projectId: input.projectId,
      ...(input.sourceArtifactId ? { sourceArtifactId: input.sourceArtifactId } : {}),
      ...(input.jobId ? { jobId: input.jobId } : {}),
      validationStatus: input.validationStatus ?? 'unverified',
      cleanupState: 'active',
      cleanupEligible: kind === 'derivative' && input.cleanupEligible === true,
      storageLayout: 'content-addressed-sha256',
    });
    const next = new Map(this.artifacts);
    next.set(artifactId, metadata);
    await this.persistManifest(next);
    this.setArtifacts(next);
    return { ...metadata };
  }

  private async streamHashFile(filePath: string): Promise<{ sizeBytes: number; sha256: string }> {
    const before = await lstat(filePath);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) throw new Error('Unsafe artifact object');
    const file = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const after = await file.stat();
      if (!after.isFile() || after.nlink !== 1 || before.dev !== after.dev || before.ino !== after.ino) {
        throw new Error('Artifact object changed during read');
      }
      const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
      const hasher = createHash('sha256');
      let sizeBytes = 0;
      while (true) {
        const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
        if (bytesRead === 0) break;
        sizeBytes += bytesRead;
        hasher.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
      }
      if (sizeBytes !== after.size) throw new Error('Artifact object changed during read');
      const finalStat = await lstat(filePath);
      if (!finalStat.isFile() || finalStat.isSymbolicLink() || finalStat.nlink !== 1 ||
          finalStat.dev !== after.dev || finalStat.ino !== after.ino || finalStat.size !== sizeBytes) {
        throw new Error('Artifact object changed during read');
      }
      return { sizeBytes, sha256: hasher.digest('hex') };
    } finally {
      await file.close();
    }
  }

  private setArtifacts(next: Map<string, NativeArtifactMetadata>): void {
    this.artifacts = next;
    this.sourcesByProjectAndSha = new Map();
    this.artifactsByJobId = new Map();
    this.contentAddressedRefCount = new Map();
    for (const entry of next.values()) {
      if (entry.kind === 'source') {
        const key = `${entry.projectId}\u0000${entry.sha256}`;
        if (!this.sourcesByProjectAndSha.has(key)) {
          this.sourcesByProjectAndSha.set(key, entry.artifactId);
        }
      }
      if (entry.jobId) {
        let ids = this.artifactsByJobId.get(entry.jobId);
        if (!ids) {
          ids = new Set();
          this.artifactsByJobId.set(entry.jobId, ids);
        }
        ids.add(entry.artifactId);
      }
      if (entry.storageLayout === 'content-addressed-sha256') {
        this.contentAddressedRefCount.set(entry.sha256, (this.contentAddressedRefCount.get(entry.sha256) ?? 0) + 1);
      }
    }
  }

  private objectPath(metadata: NativeArtifactMetadata): string {
    if (!SAFE_ID.test(metadata.artifactId) || !['source', 'derivative', 'report'].includes(metadata.kind)) throw new Error('Invalid artifact reference');
    if (metadata.storageLayout === 'content-addressed-sha256') {
      if (!SAFE_SHA256.test(metadata.sha256)) throw new Error('Invalid artifact digest');
      return join(this.root, 'objects', 'sha256', metadata.sha256.slice(0, 2), `${metadata.sha256}.blob`);
    }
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
            this.setArtifacts(await this.readManifest(path));
          } catch {
            this.poisoned = true;
          }
          if (!directorySynced) this.poisoned = true;
        }
      },
    });
  }

  private async readManifest(manifestPath: string): Promise<Map<string, NativeArtifactMetadata>> {
    const stat = await lstat(manifestPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('Unsafe artifact manifest');
    const file = await open(manifestPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await file.stat();
      if (opened.dev !== stat.dev || opened.ino !== stat.ino || !opened.isFile() || opened.nlink !== 1) throw new Error('Artifact manifest changed during open');
      const value = LocalArtifactManifestSchema.parse(JSON.parse(await file.readFile('utf8')));
      const map = new Map<string, NativeArtifactMetadata>();
      for (const raw of value.artifacts) {
        const entry = NativeArtifactMetadataSchema.parse(raw);
        if (!SAFE_ID.test(entry.artifactId) || map.has(entry.artifactId)) throw new Error('Invalid or duplicate artifact identity');
        map.set(entry.artifactId, { ...entry, cleanupState: entry.cleanupState ?? 'active' });
      }
      return map;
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

export function bindArtifactStoreWriterFence(store: LocalArtifactStore, token: WriterFenceToken): void {
  if (!(store instanceof LocalArtifactStore)) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
  store[BIND_SERVER_WRITER_FENCE](token, true);
}

export function assertArtifactStoreWriterFenceBinding(store: LocalArtifactStore, token: WriterFenceToken): void {
  if (!(store instanceof LocalArtifactStore)) throw new Error('PROJECT_WRITER_STORE_FENCE_BINDING_MISMATCH');
  store[BIND_SERVER_WRITER_FENCE](token, false);
}
