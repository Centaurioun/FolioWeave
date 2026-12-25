import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, lstat, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { NativeArtifactMetadata, NativeJobRecord } from '../../packages/contracts/src/index.ts';
import { inspectIdmlBuffer } from '../../packages/idml-core/src/index.ts';

export interface ArtifactAccess {
  get(artifactId: string): Promise<NativeArtifactMetadata | null>;
  read(artifactId: string): Promise<Buffer>;
}
export interface JobAccess { get(jobId: string): Promise<NativeJobRecord | null>; }
export interface MaterializationRecord {
  materializationId: string; derivativeArtifactId: string; projectId: string; sourceArtifactId: string; jobId: string;
  fileName: string; format: 'idml'; sourceSha256: string; sha256: string; sizeBytes: number; device: number; inode: number;
  linkCount: 1; createdAt: string; state: 'ready'; cleanupEligible: false;
}
export interface MaterializationRegistry { recordMaterialization(record: MaterializationRecord): Promise<void>; }
export interface MaterializedDerivative extends MaterializationRecord { absolutePath: string; workspaceRoot: string; }
export interface NativeDerivativeMaterializerOptions {
  /** Deterministic fault points used by focused filesystem-safety tests. */
  fault?: (point: 'before-temp-write' | 'after-temp-write' | 'before-temp-chmod' | 'after-temp-chmod' | 'before-temp-sync' | 'after-temp-sync', tempPath: string) => void | Promise<void>;
}

const HASH = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const ID = /^art_[a-f0-9-]{36}$/;

/** Creates a new private, byte-identical IDML copy. Published copies are retained on every uncertain outcome. */
export class NativeDerivativeMaterializer {
  private readonly workspace: string;
  private readonly artifacts: ArtifactAccess;
  private readonly jobs: JobAccess;
  private readonly registry: MaterializationRegistry;
  private readonly options: NativeDerivativeMaterializerOptions;

  constructor(workspace: string, artifacts: ArtifactAccess,
    jobs: JobAccess, registry: MaterializationRegistry,
    options: NativeDerivativeMaterializerOptions = {}) {
    if (!path.isAbsolute(workspace)) throw new Error('Materialization workspace must be absolute');
    this.workspace = workspace;
    this.artifacts = artifacts;
    this.jobs = jobs;
    this.registry = registry;
    this.options = options;
  }

  async materialize(artifactId: string): Promise<MaterializedDerivative> {
    if (!ID.test(artifactId)) throw new Error('Invalid derivative artifact ID');
    const derivative = await this.artifacts.get(artifactId);
    if (!derivative || derivative.kind !== 'derivative' || derivative.cleanupState !== 'active' || !derivative.sourceArtifactId || !derivative.jobId) throw new Error('Active derivative artifact is required');
    const [source, job, bytes] = await Promise.all([
      this.artifacts.get(derivative.sourceArtifactId), this.jobs.get(derivative.jobId), this.artifacts.read(artifactId),
    ]);
    if (!source || source.kind !== 'source' || source.projectId !== derivative.projectId ||
      job?.state !== 'succeeded' || job.projectId !== derivative.projectId || job.sourceArtifactId !== source.artifactId ||
      job.sourceSha256 !== source.sha256 || !job.resultArtifactIds?.includes(artifactId)) throw new Error('Derivative lineage or successful job membership is invalid');
    if (bytes.length !== derivative.sizeBytes || HASH(bytes) !== derivative.sha256) throw new Error('Derivative bytes do not match artifact metadata');
    await inspectIdmlBuffer(bytes, { fileId: artifactId, fileName: 'derivative.idml' });

    await mkdir(this.workspace, { recursive: true, mode: 0o700 });
    const rootStat = await lstat(this.workspace);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o077) !== 0 || rootStat.uid !== process.getuid?.()) throw new Error('Materialization workspace must be a private, owned non-symlink directory');
    const root = await realpath(this.workspace);
    const name = `${randomUUID()}.idml`;
    const finalPath = path.join(root, name);
    const tempPath = path.join(root, `.${randomUUID()}.tmp`);
    const file = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    let tempIdentity;
    try {
      tempIdentity = await file.stat();
      await this.options.fault?.('before-temp-write', tempPath);
      await file.writeFile(bytes);
      await this.options.fault?.('after-temp-write', tempPath);
      await this.options.fault?.('before-temp-chmod', tempPath);
      await file.chmod(0o400);
      await this.options.fault?.('after-temp-chmod', tempPath);
      await this.options.fault?.('before-temp-sync', tempPath);
      await file.sync();
      await this.options.fault?.('after-temp-sync', tempPath);
      await file.close();
    } catch (error) {
      try { await file.close(); } catch { /* close was already attempted or the handle is invalid */ }
      if (tempIdentity) await unlinkOwnedTemporary(tempPath, tempIdentity);
      throw error;
    }
    try {
      await link(tempPath, finalPath); // same-filesystem atomic no-replace publication
      await unlink(tempPath);
      const directory = await open(root, constants.O_RDONLY);
      try {
        try { await directory.sync(); }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'ENOSYS'].includes(String(code))) throw error;
        }
      } finally { await directory.close(); }
      const before = await lstat(finalPath);
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0 || (before.mode & 0o222) !== 0) throw new Error('Unsafe materialized IDML file');
      const readHandle = await open(finalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let readback: Buffer;
      let opened;
      try { opened = await readHandle.stat(); readback = await readHandle.readFile(); }
      finally { await readHandle.close(); }
      if (!opened!.isFile() || opened!.nlink !== 1 || opened!.dev !== before.dev || opened!.ino !== before.ino ||
        readback!.length !== bytes.length || HASH(readback!) !== derivative.sha256) throw new Error('Materialized file identity or bytes changed');
      const record: MaterializationRecord = {
        materializationId: `mat_${randomUUID()}`, derivativeArtifactId: artifactId, projectId: derivative.projectId,
        sourceArtifactId: source.artifactId, jobId: job.jobId, fileName: name, format: 'idml',
        sourceSha256: source.sha256, sha256: derivative.sha256, sizeBytes: bytes.length, device: Number(opened!.dev),
        inode: Number(opened!.ino), linkCount: 1, createdAt: new Date().toISOString(), state: 'ready', cleanupEligible: false,
      };
      await this.registry.recordMaterialization(record);
      return { ...record, absolutePath: finalPath, workspaceRoot: root };
    } catch (error) {
      // Only remove our temp name. If publication already happened, leave finalPath intact.
      if (tempIdentity) await unlinkOwnedTemporary(tempPath, tempIdentity, finalPath);
      throw error;
    }
  }
}

async function unlinkOwnedTemporary(tempPath: string, identity: { dev: number | bigint; ino: number | bigint }, publishedPath?: string): Promise<void> {
  try {
    const current = await lstat(tempPath);
    if (!current.isFile() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino) return;
    if (current.nlink === 1) {
      await unlink(tempPath);
      return;
    }
    if (current.nlink !== 2 || !publishedPath) return;
    const published = await lstat(publishedPath);
    if (published.isFile() && !published.isSymbolicLink() && published.dev === identity.dev && published.ino === identity.ino) await unlink(tempPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
