import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { link, mkdir, open, lstat, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { NativeArtifactMetadata, NativeJobRecord } from '../../packages/contracts/src/index.ts';
import { inspectIdmlBuffer } from '../../packages/idml-core/src/index.ts';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';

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
  fenceToken?: WriterFenceToken;
}

const HASH = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const ID = /^art_[a-f0-9-]{36}$/;

function isActiveDerivativeArtifact(
  derivative: NativeArtifactMetadata | null,
): derivative is NativeArtifactMetadata & { sourceArtifactId: string; jobId: string } {
  return Boolean(
    derivative &&
      derivative.kind === 'derivative' &&
      derivative.cleanupState === 'active' &&
      derivative.sourceArtifactId &&
      derivative.jobId,
  );
}

function hasMatchingDerivativeLineage(
  derivative: NativeArtifactMetadata,
  source: NativeArtifactMetadata | null,
  job: NativeJobRecord | null,
  artifactId: string,
): source is NativeArtifactMetadata {
  if (!source || source.kind !== 'source' || source.projectId !== derivative.projectId) {
    return false;
  }
  if (!job || job.state !== 'succeeded' || job.projectId !== derivative.projectId) {
    return false;
  }
  return (
    job.sourceArtifactId === source.artifactId &&
    job.sourceSha256 === source.sha256 &&
    Boolean(job.resultArtifactIds?.includes(artifactId))
  );
}

function isOwnedPrivateDirectory(st: Stats): boolean {
  const ownerOk = st.uid === process.getuid?.();
  return st.isDirectory() && !st.isSymbolicLink() && (st.mode & 0o077) === 0 && ownerOk;
}

function isSafeMaterializedStat(st: Stats): boolean {
  return st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && (st.mode & 0o077) === 0 && (st.mode & 0o222) === 0;
}

function matchesPublishedIdentityAndHash(params: {
  opened: Stats;
  before: Stats;
  readback: Buffer;
  expectedLength: number;
  expectedSha256: string;
}): boolean {
  const { opened, before, readback, expectedLength, expectedSha256 } = params;
  const sameInode = opened.isFile() && opened.nlink === 1 && opened.dev === before.dev && opened.ino === before.ino;
  return sameInode && readback.length === expectedLength && HASH(readback) === expectedSha256;
}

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
    assertWriterFenceToken(this.options.fenceToken);
    const { derivative, source, job, bytes } = await this.loadAndValidateLineage(artifactId);
    const root = await this.ensurePrivateWorkspaceRoot();
    const name = `${randomUUID()}.idml`;
    const finalPath = path.join(root, name);
    const tempPath = path.join(root, `.${randomUUID()}.tmp`);

    const tempIdentity = await this.writeAndSyncTempDerivative(tempPath, bytes);
    try {
      const opened = await this.publishAndVerifyMaterializedFile({ tempPath, finalPath, root, bytes, expectedSha256: derivative.sha256 });
      const record: MaterializationRecord = {
        materializationId: `mat_${randomUUID()}`, derivativeArtifactId: artifactId, projectId: derivative.projectId,
        sourceArtifactId: source.artifactId, jobId: job.jobId, fileName: name, format: 'idml',
        sourceSha256: source.sha256, sha256: derivative.sha256, sizeBytes: bytes.length, device: Number(opened.dev),
        inode: Number(opened.ino), linkCount: 1, createdAt: new Date().toISOString(), state: 'ready', cleanupEligible: false,
      };
      assertWriterFenceToken(this.options.fenceToken);
      await this.registry.recordMaterialization(record);
      return { ...record, absolutePath: finalPath, workspaceRoot: root };
    } catch (error) {
      // Only remove our temp name. If publication already happened, leave finalPath intact.
      if (tempIdentity) await unlinkOwnedTemporary(tempPath, tempIdentity, finalPath);
      throw error;
    }
  }

  private async loadAndValidateLineage(artifactId: string) {
    if (!ID.test(artifactId)) throw new Error('Invalid derivative artifact ID');
    const derivative = await this.artifacts.get(artifactId);
    if (!isActiveDerivativeArtifact(derivative)) {
      throw new Error('Active derivative artifact is required');
    }
    const [source, job, bytes] = await Promise.all([
      this.artifacts.get(derivative.sourceArtifactId), this.jobs.get(derivative.jobId), this.artifacts.read(artifactId),
    ]);
    if (!hasMatchingDerivativeLineage(derivative, source, job, artifactId) || !job) {
      throw new Error('Derivative lineage or successful job membership is invalid');
    }
    if (bytes.length !== derivative.sizeBytes || HASH(bytes) !== derivative.sha256) {
      throw new Error('Derivative bytes do not match artifact metadata');
    }
    await inspectIdmlBuffer(bytes, { fileId: artifactId, fileName: 'derivative.idml' });
    return { derivative, source, job, bytes };
  }

  private async ensurePrivateWorkspaceRoot(): Promise<string> {
    await mkdir(this.workspace, { recursive: true, mode: 0o700 });
    const rootStat = await lstat(this.workspace);
    if (!isOwnedPrivateDirectory(rootStat)) {
      throw new Error('Materialization workspace must be a private, owned non-symlink directory');
    }
    return realpath(this.workspace);
  }

  private async writeAndSyncTempDerivative(tempPath: string, bytes: Buffer) {
    const file = await open(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    let tempIdentity;
    try {
      tempIdentity = await file.stat();
      await this.runFaultedStep(tempPath, 'before-temp-write', 'after-temp-write', () => file.writeFile(bytes));
      await this.runFaultedStep(tempPath, 'before-temp-chmod', 'after-temp-chmod', () => file.chmod(0o400));
      await this.runFaultedStep(tempPath, 'before-temp-sync', 'after-temp-sync', () => file.sync());
      await file.close();
      return tempIdentity;
    } catch (error) {
      await file.close().catch(() => {});
      if (tempIdentity) await unlinkOwnedTemporary(tempPath, tempIdentity);
      throw error;
    }
  }

  private async runFaultedStep(
    tempPath: string,
    beforePoint: Parameters<NonNullable<NativeDerivativeMaterializerOptions['fault']>>[0],
    afterPoint: Parameters<NonNullable<NativeDerivativeMaterializerOptions['fault']>>[0],
    action: () => Promise<unknown>,
  ): Promise<void> {
    await this.options.fault?.(beforePoint, tempPath);
    await action();
    await this.options.fault?.(afterPoint, tempPath);
  }

  private async publishAndVerifyMaterializedFile(params: {
    tempPath: string; finalPath: string; root: string; bytes: Buffer; expectedSha256: string;
  }) {
    const { tempPath, finalPath, root, bytes, expectedSha256 } = params;
    assertWriterFenceToken(this.options.fenceToken);
    await link(tempPath, finalPath); // same-filesystem atomic no-replace publication
    await unlink(tempPath);
    await syncDirectoryIgnoringUnsupported(root);
    const before = await lstat(finalPath);
    if (!isSafeMaterializedStat(before)) {
      throw new Error('Unsafe materialized IDML file');
    }
    const readHandle = await open(finalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let readback: Buffer;
    let opened;
    try { opened = await readHandle.stat(); readback = await readHandle.readFile(); }
    finally { await readHandle.close(); }
    if (!matchesPublishedIdentityAndHash({ opened, before, readback, expectedLength: bytes.length, expectedSha256 })) {
      throw new Error('Materialized file identity or bytes changed');
    }
    return opened;
  }
}

async function syncDirectoryIgnoringUnsupported(root: string): Promise<void> {
  const directory = await open(root, constants.O_RDONLY);
  try {
    try { await directory.sync(); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'ENOSYS'].includes(String(code))) throw error;
    }
  } finally { await directory.close(); }
}

function matchesOwnedFileIdentity(st: Stats, identity: { dev: number | bigint; ino: number | bigint }): boolean {
  return st.isFile() && !st.isSymbolicLink() && st.dev === identity.dev && st.ino === identity.ino;
}

async function unlinkOwnedTemporary(tempPath: string, identity: { dev: number | bigint; ino: number | bigint }, publishedPath?: string): Promise<void> {
  try {
    const current = await lstat(tempPath);
    if (!matchesOwnedFileIdentity(current, identity)) return;
    if (current.nlink === 1) {
      await unlink(tempPath);
      return;
    }
    if (current.nlink === 2 && publishedPath && matchesOwnedFileIdentity(await lstat(publishedPath), identity)) {
      await unlink(tempPath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
