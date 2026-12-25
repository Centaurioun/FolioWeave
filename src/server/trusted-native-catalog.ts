import { createHash } from 'node:crypto';
import {
  ProjectRecordSchema,
  UploadedFileRecordSchema,
  type ProjectRecord,
  type UploadedFileRecord,
} from '../../packages/contracts/src/common.ts';
import { VersionedIssuePlanSchema, type VersionedIssuePlan } from '../../packages/contracts/src/issue-plan.ts';
import { NativeArtifactMetadataSchema, type NativeArtifactMetadata, type NativeJobRecord } from '../../packages/contracts/src/native-authority.ts';

const MAX_SOURCE_BYTES = 64 * 1024 * 1024;
const HASH = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

export interface CatalogCurrentState {
  project: ProjectRecord;
  files: UploadedFileRecord[];
  plans: VersionedIssuePlan[];
}
export interface CatalogArtifactAccess {
  list(): Promise<NativeArtifactMetadata[]>;
  get(artifactId: string): Promise<NativeArtifactMetadata | null>;
  read(artifactId: string): Promise<Buffer>;
}
export interface CatalogJobAccess {
  findIdempotent(projectId: string, idempotencyKey: string): Promise<NativeJobRecord | null>;
  get(jobId: string): Promise<NativeJobRecord | null>;
}
export interface TrustedCatalogRequest {
  projectId: string;
  fileId: string;
  sourceArtifactId: string;
  issuePlanId: string;
  expectedIssuePlanVersion: number;
  idempotencyKey: string;
}
export interface TrustedCatalogResolution {
  readonly projectId: string;
  readonly fileId: string;
  readonly sourceArtifactId: string;
  readonly sourceSha256: string;
  readonly sourceSizeBytes: number;
  readonly issuePlanId: string;
  readonly issuePlanVersion: number;
  readonly issuePlanDigest: string;
  readonly requestDigest: string;
  /** Verified immutable source bytes are only passed in-process to the server callback. */
  readonly sourceBytes: Buffer;
}
export interface TrustedNativeCatalogOptions {
  readonly artifacts: CatalogArtifactAccess;
  readonly jobs: CatalogJobAccess;
  readonly lookupCurrent: (projectId: string) => Promise<CatalogCurrentState | null>;
  /** Must be a fixed synthetic worker pipeline; no request data is executable. */
  readonly dispatch: (resolution: TrustedCatalogResolution) => Promise<unknown>;
}
export interface TrustedCatalogResult {
  readonly status: 'synthetic-readiness-dispatched' | 'existing-job';
  readonly requestDigest: string;
  readonly sourceSha256: string;
  readonly issuePlanId: string;
  readonly issuePlanVersion: number;
  readonly job?: Pick<NativeJobRecord, 'jobId' | 'state' | 'jobVersion'>;
  readonly nativeInspectionAvailable: false;
  readonly nativeMutationEnabled: false;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
}

function parseRequest(input: unknown): TrustedCatalogRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Catalog request must be an object');
  const value = input as Record<string, unknown>;
  const allowed = ['projectId', 'fileId', 'sourceArtifactId', 'issuePlanId', 'expectedIssuePlanVersion', 'idempotencyKey'];
  if (Object.keys(value).some((key) => !allowed.includes(key)) || Object.keys(value).length !== allowed.length) {
    throw new Error('Catalog request contains unknown or missing authority fields');
  }
  for (const key of ['projectId', 'fileId', 'sourceArtifactId', 'issuePlanId', 'idempotencyKey']) {
    if (typeof value[key] !== 'string' || value[key].length < 1 || value[key].length > 256) throw new Error(`Invalid ${key}`);
  }
  if (!Number.isSafeInteger(value.expectedIssuePlanVersion) || (value.expectedIssuePlanVersion as number) < 1) throw new Error('Invalid expected issue plan version');
  return value as unknown as TrustedCatalogRequest;
}

/**
 * Resolves only current in-process application state and verified artifact/job records.
 * It is intentionally not a cross-process authorization source: missing repository state
 * after restart, ambiguous mappings, or changed state all refuse before dispatch.
 */
export class TrustedNativeCatalog {
  constructor(readonly options: TrustedNativeCatalogOptions) {}

  async resolve(input: unknown): Promise<TrustedCatalogResolution> {
    const request = parseRequest(input);
    const current = await this.options.lookupCurrent(request.projectId);
    if (!current) throw new Error('Current project state is unavailable');
    const project = ProjectRecordSchema.parse(current.project);
    if (project.projectId !== request.projectId) throw new Error('Current project identity mismatch');

    const files = current.files.map((item) => UploadedFileRecordSchema.parse(item));
    const selectedFiles = files.filter((item) => item.fileId === request.fileId && item.projectId === request.projectId);
    if (selectedFiles.length !== 1) throw new Error('Target project file is missing or ambiguous');
    const file = selectedFiles[0]!;
    if (file.kind !== 'idml' || file.status !== 'parsed' || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('A parsed IDML source file is required');
    const sameByteFiles = files.filter((item) => item.projectId === request.projectId && item.kind === 'idml' && item.status === 'parsed' && item.sha256 === file.sha256 && item.sizeBytes === file.sizeBytes);
    if (sameByteFiles.length !== 1 || sameByteFiles[0]!.fileId !== file.fileId) throw new Error('Source-to-file mapping is ambiguous');

    const plans = current.plans.map((item) => VersionedIssuePlanSchema.parse(item)).filter((item) => item.planId === request.issuePlanId);
    if (plans.length !== 1) throw new Error('Current issue plan is missing or ambiguous');
    const plan = plans[0]!;
    if (plan.projectId !== request.projectId || plan.version !== request.expectedIssuePlanVersion) throw new Error('Issue plan is stale or belongs to another project');
    const issuePlanDigest = HASH(canonical(plan));

    const candidates = (await this.options.artifacts.list()).map((item) => NativeArtifactMetadataSchema.parse(item)).filter((item) =>
      item.kind === 'source' && item.projectId === request.projectId && item.sha256 === file.sha256 && item.sizeBytes === file.sizeBytes);
    if (candidates.length !== 1 || candidates[0]!.artifactId !== request.sourceArtifactId) throw new Error('Source artifact mapping is missing or ambiguous');
    const source = await this.options.artifacts.get(request.sourceArtifactId);
    if (!source) throw new Error('Source artifact metadata is unavailable');
    const metadata = NativeArtifactMetadataSchema.parse(source);
    if (metadata.kind !== 'source' || metadata.projectId !== request.projectId || metadata.sha256 !== file.sha256 || metadata.sizeBytes !== file.sizeBytes || metadata.cleanupState === 'pending') {
      throw new Error('Source artifact metadata does not match current project file');
    }
    const sourceBytes = await this.options.artifacts.read(metadata.artifactId);
    if (sourceBytes.length > MAX_SOURCE_BYTES || sourceBytes.length !== metadata.sizeBytes || HASH(sourceBytes) !== metadata.sha256) throw new Error('Source artifact bytes failed integrity verification');

    const requestDigest = HASH(canonical({ projectId: request.projectId, fileId: request.fileId, sourceArtifactId: request.sourceArtifactId,
      sourceSha256: metadata.sha256, issuePlanId: plan.planId, issuePlanVersion: plan.version, issuePlanDigest, idempotencyKey: request.idempotencyKey }));
    return Object.freeze({ projectId: request.projectId, fileId: file.fileId, sourceArtifactId: metadata.artifactId,
      sourceSha256: metadata.sha256, sourceSizeBytes: metadata.sizeBytes, issuePlanId: plan.planId,
      issuePlanVersion: plan.version, issuePlanDigest, requestDigest, sourceBytes: Buffer.from(sourceBytes) });
  }

  async dispatch(input: unknown): Promise<TrustedCatalogResult> {
    const request = parseRequest(input);
    const resolution = await this.resolve(request);
    const existing = await this.options.jobs.findIdempotent(request.projectId, request.idempotencyKey);
    if (existing) {
      if (existing.requestDigest !== resolution.requestDigest || existing.projectId !== request.projectId || existing.sourceArtifactId !== request.sourceArtifactId || existing.issuePlanId !== request.issuePlanId || existing.issuePlanVersion !== request.expectedIssuePlanVersion || existing.mode !== 'inspect') {
        throw new Error('Idempotency key conflicts with a different or unbound job');
      }
      const currentJob = await this.options.jobs.get(existing.jobId);
      if (!currentJob || currentJob.requestDigest !== existing.requestDigest || currentJob.projectId !== request.projectId ||
          currentJob.idempotencyKey !== request.idempotencyKey || currentJob.sourceArtifactId !== request.sourceArtifactId ||
          currentJob.issuePlanId !== request.issuePlanId || currentJob.issuePlanVersion !== request.expectedIssuePlanVersion || currentJob.mode !== 'inspect') {
        throw new Error('Existing job authority is unavailable or inconsistent');
      }
      return { status: 'existing-job', requestDigest: resolution.requestDigest, sourceSha256: resolution.sourceSha256,
        issuePlanId: resolution.issuePlanId, issuePlanVersion: resolution.issuePlanVersion,
        job: { jobId: currentJob.jobId, state: currentJob.state, jobVersion: currentJob.jobVersion },
        nativeInspectionAvailable: false, nativeMutationEnabled: false };
    }

    const latest = await this.resolve(request);
    if (latest.requestDigest !== resolution.requestDigest || latest.issuePlanDigest !== resolution.issuePlanDigest || latest.sourceSha256 !== resolution.sourceSha256 || latest.sourceSizeBytes !== resolution.sourceSizeBytes) {
      throw new Error('Catalog authority changed before synthetic dispatch');
    }
    await this.options.dispatch(latest);
    return { status: 'synthetic-readiness-dispatched', requestDigest: latest.requestDigest, sourceSha256: latest.sourceSha256,
      issuePlanId: latest.issuePlanId, issuePlanVersion: latest.issuePlanVersion,
      nativeInspectionAvailable: false, nativeMutationEnabled: false };
  }
}
