import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { open, lstat } from 'node:fs/promises';
import path from 'node:path';
import type { NativeArtifactMetadata, NativeJobRecord } from '../../packages/contracts/src/index.ts';
import { inspectIdmlBuffer } from '../../packages/idml-core/src/index.ts';
import {
  assertAuxiliaryFsFenceBinding,
  createFencedAuxiliaryFs,
  createStandaloneAuxiliaryFsFallback,
  type FencedAuxiliaryFs,
} from './fenced-auxiliary-fs.ts';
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
  auxiliaryFs?: FencedAuxiliaryFs;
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
  private readonly fallbackAuxiliaryFs = createStandaloneAuxiliaryFsFallback();
  constructor(private readonly workspace: string, private readonly artifacts: ArtifactAccess,
    private readonly jobs: JobAccess, private readonly registry: MaterializationRegistry,
    private readonly options: NativeDerivativeMaterializerOptions = {}) {
    if (!path.isAbsolute(workspace)) throw new Error('Materialization workspace must be absolute');
  }

  private resolveAuxiliaryFs(): FencedAuxiliaryFs {
    assertWriterFenceToken(this.options.fenceToken);
    if (this.options.auxiliaryFs) {
      if (this.options.fenceToken) assertAuxiliaryFsFenceBinding(this.options.auxiliaryFs, this.options.fenceToken);
      return this.options.auxiliaryFs;
    }
    return this.options.fenceToken ? createFencedAuxiliaryFs(this.options.fenceToken) : this.fallbackAuxiliaryFs;
  }

  async materialize(artifactId: string): Promise<MaterializedDerivative> {
    const auxiliaryFs = this.resolveAuxiliaryFs();
    const { derivative, source, job, bytes } = await this.loadAndValidateLineage(artifactId);
    const name = `${randomUUID()}.idml`;
    const published = await auxiliaryFs.publishImmutable(path.join(this.workspace, name), bytes, {
      tempPrefix: '.',
      onFault: this.options.fault
        ? (point, tempPath) => (point === 'before-link' ? undefined : this.options.fault?.(point, tempPath))
        : undefined,
    });
    const opened = await this.verifyPublishedFile(published.path, bytes.length, derivative.sha256);
    const record: MaterializationRecord = {
      materializationId: `mat_${randomUUID()}`, derivativeArtifactId: artifactId, projectId: derivative.projectId,
      sourceArtifactId: source.artifactId, jobId: job.jobId, fileName: name, format: 'idml',
      sourceSha256: source.sha256, sha256: derivative.sha256, sizeBytes: bytes.length, device: Number(opened.dev),
      inode: Number(opened.ino), linkCount: 1, createdAt: new Date().toISOString(), state: 'ready', cleanupEligible: false,
    };
    assertWriterFenceToken(this.options.fenceToken);
    await this.registry.recordMaterialization(record);
    return { ...record, absolutePath: published.path, workspaceRoot: published.directory };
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

  private async verifyPublishedFile(finalPath: string, expectedLength: number, expectedSha256: string): Promise<Stats> {
    const before = await lstat(finalPath);
    if (!isSafeMaterializedStat(before)) {
      throw new Error('Unsafe materialized IDML file');
    }
    const readHandle = await open(finalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let readback: Buffer;
    let opened: Stats;
    try { opened = await readHandle.stat(); readback = await readHandle.readFile(); }
    finally { await readHandle.close(); }
    if (!matchesPublishedIdentityAndHash({ opened, before, readback, expectedLength, expectedSha256 })) {
      throw new Error('Materialized file identity or bytes changed');
    }
    return opened;
  }
}
