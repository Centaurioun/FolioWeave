import { constants as fsConstants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, parse, resolve, sep } from 'node:path';
import { VersionedIssuePlanSchema, type VersionedIssuePlan } from '../../contracts/src/issue-plan.ts';
import {
  NativeInspectionRequestSchema,
  NativeInspectionErrorSchema,
  NativeArtifactMetadataSchema,
  type NativeArtifactMetadata,
  type NativeInspectionRequest,
  type NativeInspectionError,
} from '../../contracts/src/native-authority.ts';

/** Trusted catalog evidence. This interface must only be populated inside the local worker boundary. */
export interface TrustedTargetArtifact extends NativeArtifactMetadata {
  /** Exact absolute path of the materialized document, never supplied by the request. */
  canonicalPath: string;
  /** True only when this artifact is a native-openable derivative, not the artifact store's .blob object. */
  nativeEligible: boolean;
  /** Optional identity captured when the catalog opened/verified this path. */
  fileIdentity?: { device: number; inode: number; links: number };
}

export interface TrustedNativeDocument {
  documentId: string;
  /** Native host's saved path observation, not a caller path or frontmost-document inference. */
  canonicalPath: string;
  state: 'open-saved' | 'open-unsaved' | 'closed' | 'unknown';
  /** Opaque ID must be minted by the trusted local broker and bound to this inventory entry. */
  opaqueTargetId: string;
}

export interface TrustedTargetEvidence {
  projectId: string;
  source: NativeArtifactMetadata;
  /** Exact source object path derived from the trusted artifact catalog, not a request path. */
  sourceCanonicalPath: string;
  derivative: TrustedTargetArtifact;
  issuePlan: VersionedIssuePlan;
  documents: readonly TrustedNativeDocument[];
}

export interface TargetFileSystem {
  realpath(path: string): Promise<string>;
  lstat(path: string): Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean; dev: number; ino: number; nlink: number }>;
  openReadNoFollow(path: string): Promise<{
    stat(): Promise<{ isFile(): boolean; dev: number; ino: number; nlink: number; size: number }>;
    readFile(): Promise<Uint8Array>;
    close(): Promise<void>;
  }>;
}

const localFileSystem: TargetFileSystem = {
  realpath,
  lstat,
  async openReadNoFollow(path) {
    const handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    return {
      stat: async () => handle.stat(),
      readFile: async () => handle.readFile(),
      close: async () => handle.close(),
    };
  },
};
const MAX_NATIVE_TARGET_BYTES = 25 * 1024 * 1024;

export type TargetResolutionErrorCode =
  | 'INVALID_REQUEST' | 'PROJECT_MISMATCH' | 'ARTIFACT_MISMATCH'
  | 'PLAN_MISMATCH' | 'TARGET_UNAVAILABLE' | 'UNSAFE_PATH';

export class TargetResolutionError extends Error {
  constructor(readonly code: TargetResolutionErrorCode, message: string) {
    super(message);
    this.name = 'TargetResolutionError';
  }
}

export interface ResolvedNativeTarget {
  readonly request: NativeInspectionRequest;
  readonly canonicalDerivativePath: string;
  readonly nativeDocumentId: string;
}

// A resolved target is an in-process capability. Plain JSON/HTTP objects cannot mint one.
const resolvedTargets = new WeakSet<object>();

export function isTrustedResolvedNativeTarget(value: unknown): value is ResolvedNativeTarget {
  return typeof value === 'object' && value !== null && resolvedTargets.has(value);
}

/** Consume a resolved capability exactly once immediately before dispatch. */
export function consumeTrustedResolvedNativeTarget(value: unknown): value is ResolvedNativeTarget {
  return typeof value === 'object' && value !== null && resolvedTargets.delete(value);
}

function fail(code: TargetResolutionErrorCode, message: string): never {
  throw new TargetResolutionError(code, message);
}

function samePath(left: string, right: string): boolean {
  return resolve(left) === resolve(right);
}

function artifactMetadataProjection(artifact: TrustedTargetArtifact): unknown {
  return {
    schemaVersion: artifact.schemaVersion,
    artifactId: artifact.artifactId,
    kind: artifact.kind,
    sha256: artifact.sha256,
    sizeBytes: artifact.sizeBytes,
    createdAt: artifact.createdAt,
    projectId: artifact.projectId,
    ...(artifact.sourceArtifactId === undefined ? {} : { sourceArtifactId: artifact.sourceArtifactId }),
    ...(artifact.jobId === undefined ? {} : { jobId: artifact.jobId }),
    validationStatus: artifact.validationStatus,
    ...(artifact.cleanupState === undefined ? {} : { cleanupState: artifact.cleanupState }),
    cleanupEligible: artifact.cleanupEligible,
  };
}

async function rejectLinkedPathComponents(path: string, fs: TargetFileSystem): Promise<void> {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  const relativeParts = absolute.slice(root.length).split(sep).filter(Boolean);
  let current = root;
  for (let index = 0; index < relativeParts.length; index += 1) {
    current = resolve(current, relativeParts[index]!);
    const item = await fs.lstat(current);
    if (item.isSymbolicLink() || (index < relativeParts.length - 1 && !item.isDirectory())) {
      fail('UNSAFE_PATH', 'Target path contains a symbolic link or non-directory component.');
    }
  }
}

/**
 * Resolves a request against trusted local evidence before any host command is dispatched.
 * This function only observes metadata and reads the selected derivative bytes; it never commands a document.
 */
async function resolveNativeTargetOrThrow(
  input: unknown,
  evidence: TrustedTargetEvidence,
  fs: TargetFileSystem = localFileSystem,
): Promise<ResolvedNativeTarget> {
  const parsed = NativeInspectionRequestSchema.safeParse(input);
  if (!parsed.success) fail('INVALID_REQUEST', 'Request is not a valid inspect-only native target.');
  const request = parsed.data;

  const source = NativeArtifactMetadataSchema.safeParse(evidence.source);
  const derivative = NativeArtifactMetadataSchema.safeParse(artifactMetadataProjection(evidence.derivative));
  const plan = VersionedIssuePlanSchema.safeParse(evidence.issuePlan);
  if (!source.success || !derivative.success || !plan.success) {
    fail('ARTIFACT_MISMATCH', 'Trusted catalog evidence does not satisfy the versioned contracts.');
  }
  const sourceRecord = source.data;
  const derivativeRecord = evidence.derivative;
  const planRecord = plan.data;

  if (evidence.projectId !== request.projectId || sourceRecord.projectId !== request.projectId ||
      derivativeRecord.projectId !== request.projectId || planRecord.projectId !== request.projectId) {
    fail('PROJECT_MISMATCH', 'Project identity does not match the trusted target evidence.');
  }
  if (sourceRecord.kind !== 'source' || sourceRecord.artifactId !== request.sourceArtifactId ||
      sourceRecord.sha256 !== request.sourceSha256 || derivativeRecord.kind !== 'derivative' ||
      derivativeRecord.artifactId !== request.derivativeArtifactId || derivativeRecord.sha256 !== request.derivativeSha256 ||
      derivativeRecord.sourceArtifactId !== sourceRecord.artifactId ||
      derivativeRecord.artifactId === sourceRecord.artifactId || !derivativeRecord.nativeEligible ||
      derivativeRecord.canonicalPath.endsWith('.blob')) {
    fail('ARTIFACT_MISMATCH', 'Source or native derivative identity is invalid or not eligible for native inspection.');
  }
  if (sourceRecord.sizeBytes > MAX_NATIVE_TARGET_BYTES || derivativeRecord.sizeBytes > MAX_NATIVE_TARGET_BYTES) {
    fail('ARTIFACT_MISMATCH', 'Native target exceeds the bounded local inspection size.');
  }
  if (planRecord.planId !== request.expectedIssuePlanId || planRecord.version !== request.expectedIssuePlanVersion) {
    fail('PLAN_MISMATCH', 'Issue plan identity or version is stale.');
  }
  if (!request.nativeDocumentId) {
    fail('TARGET_UNAVAILABLE', 'An exact native document identity is required; implicit document selection is disabled.');
  }

  const matches = evidence.documents.filter((item) =>
    item.opaqueTargetId === request.opaqueTargetId &&
    item.documentId === request.nativeDocumentId,
  );
  if (matches.length !== 1) fail('TARGET_UNAVAILABLE', 'Opaque target does not resolve to exactly one native document.');
  const document = matches[0]!;
  if (document.state !== 'open-saved' || !document.documentId || !document.opaqueTargetId ||
      (request.nativeDocumentId !== undefined && request.nativeDocumentId !== document.documentId) ||
      !samePath(document.canonicalPath, derivativeRecord.canonicalPath)) {
    fail('TARGET_UNAVAILABLE', 'The exact derivative is not uniquely open and saved in the native host.');
  }
  if (!isAbsolute(derivativeRecord.canonicalPath) || !isAbsolute(document.canonicalPath)) {
    fail('UNSAFE_PATH', 'Trusted target paths must be absolute.');
  }

  // Source bytes are read independently too. A metadata hash alone is not byte identity.
  if (!isAbsolute(evidence.sourceCanonicalPath)) fail('UNSAFE_PATH', 'Trusted source path must be absolute.');
  try {
    await rejectLinkedPathComponents(evidence.sourceCanonicalPath, fs);
    const canonicalSource = await fs.realpath(evidence.sourceCanonicalPath);
    const sourceStat = await fs.lstat(evidence.sourceCanonicalPath);
    if (!samePath(canonicalSource, evidence.sourceCanonicalPath) || sourceStat.isSymbolicLink() ||
        !sourceStat.isFile() || sourceStat.nlink !== 1) {
      fail('UNSAFE_PATH', 'Source path is aliased, linked, or not a regular file.');
    }
    const sourceHandle = await fs.openReadNoFollow(evidence.sourceCanonicalPath);
    try {
      const openedSource = await sourceHandle.stat();
      if (!openedSource.isFile() || openedSource.dev !== sourceStat.dev || openedSource.ino !== sourceStat.ino ||
          openedSource.nlink !== 1 || openedSource.size !== sourceRecord.sizeBytes || openedSource.size > MAX_NATIVE_TARGET_BYTES) {
        fail('UNSAFE_PATH', 'Opened source identity differs from the trusted catalog entry.');
      }
      const sourceBytes = await sourceHandle.readFile();
      const sourceDigest = createHash('sha256').update(sourceBytes).digest('hex');
      const afterSourceRead = await sourceHandle.stat();
      if (sourceDigest !== request.sourceSha256 || sourceBytes.byteLength !== sourceRecord.sizeBytes ||
          afterSourceRead.dev !== openedSource.dev || afterSourceRead.ino !== openedSource.ino || afterSourceRead.nlink !== 1) {
        fail('ARTIFACT_MISMATCH', 'Source bytes or file identity do not match the request.');
      }
    } finally { await sourceHandle.close(); }
  } catch (error) {
    if (error instanceof TargetResolutionError) throw error;
    fail('UNSAFE_PATH', 'Trusted source bytes cannot be verified safely.');
  }

  // Resolve aliases and reject link-based substitutions. This only proves identity during
  // resolution; a future host open of the returned path string would still need an
  // authenticated, race-safe handoff. No such host transport is configured in this gate.
  let canonicalArtifact: string;
  let canonicalDocument: string;
  let initial: Awaited<ReturnType<TargetFileSystem['lstat']>>;
  try {
    await rejectLinkedPathComponents(derivativeRecord.canonicalPath, fs);
    [canonicalArtifact, canonicalDocument, initial] = await Promise.all([
      fs.realpath(derivativeRecord.canonicalPath), fs.realpath(document.canonicalPath),
      fs.lstat(derivativeRecord.canonicalPath),
    ]);
  } catch {
    fail('UNSAFE_PATH', 'Target path cannot be resolved safely.');
  }
  if (!samePath(canonicalArtifact, derivativeRecord.canonicalPath) ||
      !samePath(canonicalDocument, canonicalArtifact) || initial.isSymbolicLink() || !initial.isFile() || initial.nlink !== 1) {
    fail('UNSAFE_PATH', 'Target path is aliased, linked, or differs from its canonical identity.');
  }
  if (derivativeRecord.fileIdentity &&
      (initial.dev !== derivativeRecord.fileIdentity.device || initial.ino !== derivativeRecord.fileIdentity.inode ||
       initial.nlink !== derivativeRecord.fileIdentity.links || derivativeRecord.fileIdentity.links !== 1)) {
    fail('UNSAFE_PATH', 'Target file identity differs from the trusted catalog observation.');
  }
  let handle: Awaited<ReturnType<TargetFileSystem['openReadNoFollow']>>;
  try { handle = await fs.openReadNoFollow(derivativeRecord.canonicalPath); }
  catch { fail('UNSAFE_PATH', 'Target file cannot be opened without following links.'); }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== initial.dev || opened.ino !== initial.ino || opened.nlink !== 1 ||
        opened.size !== derivativeRecord.sizeBytes || opened.size > MAX_NATIVE_TARGET_BYTES) {
      fail('UNSAFE_PATH', 'Opened target identity differs from the validated regular file.');
    }
    const bytes = await handle.readFile();
    const digest = createHash('sha256').update(bytes).digest('hex');
    const afterRead = await handle.stat();
    if (digest !== request.derivativeSha256 || bytes.byteLength !== derivativeRecord.sizeBytes ||
        afterRead.dev !== opened.dev || afterRead.ino !== opened.ino || afterRead.nlink !== 1) {
      fail('ARTIFACT_MISMATCH', 'Derivative bytes or file identity do not match the trusted request.');
    }
  } finally {
    await handle.close();
  }

  const immutableRequest = Object.freeze({ ...request, capabilities: Object.freeze([...request.capabilities]) }) as unknown as NativeInspectionRequest;
  const resolved = Object.freeze({ request: immutableRequest, canonicalDerivativePath: canonicalArtifact, nativeDocumentId: document.documentId });
  resolvedTargets.add(resolved);
  return resolved;
}

/** Fail-closed resolution result suitable for the local inspector's typed error path. */
export async function resolveNativeTarget(
  input: unknown,
  evidence: TrustedTargetEvidence,
  fs: TargetFileSystem = localFileSystem,
): Promise<ResolvedNativeTarget | NativeInspectionError> {
  try {
    return await resolveNativeTargetOrThrow(input, evidence, fs);
  } catch (error) {
    const resolution = error instanceof TargetResolutionError ? error : undefined;
    const code: NativeInspectionError['code'] = resolution?.code === 'INVALID_REQUEST'
      ? 'INVALID_REQUEST'
      : resolution?.code === 'PROJECT_MISMATCH' || resolution?.code === 'ARTIFACT_MISMATCH' || resolution?.code === 'PLAN_MISMATCH'
        ? 'IDENTITY_MISMATCH'
        : 'TARGET_UNAVAILABLE';
    const parsedRequest = NativeInspectionRequestSchema.safeParse(input);
    return NativeInspectionErrorSchema.parse({
      schemaVersion: '1.0.0', code,
      message: resolution?.message ?? 'Target resolution failed closed.', retryable: false,
      ...(parsedRequest.success ? { requestId: parsedRequest.data.requestId } : {}),
    });
  }
}
