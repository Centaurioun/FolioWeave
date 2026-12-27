import crypto from 'node:crypto';
import { IdempotencyConflictError } from '../native-job-store.ts';
import { isProjectWriterAuthorityError } from '../writer-authority.ts';
import { canonicalJson, type ServerRuntimeContext } from './server-context.ts';

export interface RenderJobHttpResult {
  statusCode: number;
  body: Record<string, unknown>;
}

export class RenderJobService {
  private readonly ctx: ServerRuntimeContext;

  constructor(ctx: ServerRuntimeContext) {
    this.ctx = ctx;
  }

  async listRenderJobs(projectId: unknown): Promise<RenderJobHttpResult> {
    const { repository, jobStore } = this.ctx;
    if (typeof projectId !== 'string' || !projectId.trim()) {
      return { statusCode: 400, body: { error: 'PROJECT_ID_REQUIRED' } };
    }
    if (!repository.hasProject(projectId)) {
      return { statusCode: 404, body: { error: 'PROJECT_NOT_FOUND' } };
    }
    const jobs = (await jobStore.list())
      .filter((job) => job.projectId === projectId)
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
      .map((job) => ({
        jobId: job.jobId,
        state: job.state,
        jobVersion: job.jobVersion,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        ...(job.failureCode ? { failureCode: job.failureCode } : {}),
        resultArtifactIds: job.resultArtifactIds ?? [],
      }));
    return { statusCode: 200, body: { jobs } };
  }

  async createRenderJob(body: Record<string, unknown>): Promise<RenderJobHttpResult> {
    const { assertWritable, repository, artifactStore, jobStore, dryRunAdapter, indesignAdapter } = this.ctx;
    try {
      const { adapterId, projectId, issuePlanId, sourceFileId, idempotencyKey } = body;
      const adapter = adapterId === 'adobe-indesign-uxp-bridge' ? indesignAdapter : dryRunAdapter;

      if (adapter === indesignAdapter) {
        const result = await adapter.render({
          projectId: String(projectId || 'project-demo-mizan'),
          issuePlanId: String(issuePlanId || 'plan-demo-01'),
          designProfileVersion: '0.1.0',
          approvedOperations: [],
          outputDirectoryId: 'ephemeral-out',
        });
        return { statusCode: 200, body: { ...result, nativeMutationEnabled: false } };
      }

      if (typeof projectId !== 'string' || typeof issuePlanId !== 'string' ||
          typeof sourceFileId !== 'string' || typeof idempotencyKey !== 'string' ||
          !idempotencyKey.trim() || idempotencyKey.length > 256) {
        return {
          statusCode: 400,
          body: { error: 'PROJECT_PLAN_SOURCE_AND_IDEMPOTENCY_KEY_REQUIRED', nativeMutationEnabled: false },
        };
      }
      const hasProject = repository.hasProject(projectId);
      const rawPlan = repository.getIssuePlan(issuePlanId);
      const plan = rawPlan?.projectId === projectId ? rawPlan : undefined;
      const rawSourceFile = repository.getFile(sourceFileId);
      const sourceFile = rawSourceFile && rawSourceFile.projectId === projectId && rawSourceFile.kind === 'idml' ? rawSourceFile : undefined;
      const sourceBytes = repository.getFileBuffer(sourceFileId);
      if (!hasProject || !plan || !sourceFile || !sourceBytes) {
        return { statusCode: 404, body: { error: 'PROJECT_PLAN_OR_SOURCE_NOT_FOUND', nativeMutationEnabled: false } };
      }
      let sourceArtifact = (await artifactStore.list()).find(
        (item) => item.kind === 'source' && item.projectId === projectId && item.sha256 === sourceFile.sha256,
      );
      if (!sourceArtifact) {
        assertWritable();
        sourceArtifact = await artifactStore.putSource({ projectId, bytes: sourceBytes });
      }
      if (sourceArtifact.sha256 !== sourceFile.sha256 || sourceArtifact.sizeBytes !== sourceFile.sizeBytes) {
        return { statusCode: 409, body: { error: 'SOURCE_ARTIFACT_IDENTITY_MISMATCH', nativeMutationEnabled: false } };
      }
      const persistedSource = await artifactStore.read(sourceArtifact.artifactId);
      if (!persistedSource.equals(sourceBytes)) {
        return { statusCode: 409, body: { error: 'SOURCE_ARTIFACT_CONTENT_MISMATCH', nativeMutationEnabled: false } };
      }

      const requestIdentity = {
        projectId,
        issuePlanId,
        issuePlanVersion: plan.version,
        sourceFileId,
        sourceArtifactId: sourceArtifact.artifactId,
        sourceSha256: sourceArtifact.sha256,
        mode: 'inspect' as const,
        adapterId: String(adapterId || adapter.id),
      };
      const requestDigest = crypto.createHash('sha256').update(canonicalJson(requestIdentity)).digest('hex');
      const existing = await jobStore.findIdempotent(projectId, idempotencyKey);
      if (existing) {
        if (existing.requestDigest !== requestDigest) throw new IdempotencyConflictError();
        const artifacts = [];
        for (const artifactId of existing.resultArtifactIds ?? []) {
          const metadata = await artifactStore.get(artifactId);
          if (!metadata || !(await artifactStore.read(artifactId))) {
            return {
              statusCode: 409,
              body: { error: 'PERSISTED_JOB_ARTIFACT_INTEGRITY_FAILURE', nativeMutationEnabled: false },
            };
          }
          artifacts.push({
            kind: 'report' as const,
            fileId: metadata.artifactId,
            sha256: metadata.sha256,
            validationStatus: metadata.validationStatus,
          });
        }
        return {
          statusCode: 200,
          body: {
            jobId: existing.jobId,
            status: existing.state === 'succeeded' ? 'structurally-validated' : existing.state,
            artifacts,
            warnings: ['Kalıcı idempotent iş kaydı döndürüldü; geçici renderer ayrıntıları saklanmaz.'],
            job: existing,
            nativeMutationEnabled: false,
          },
        };
      }

      assertWritable();
      let job = await jobStore.create({
        projectId,
        idempotencyKey,
        requestDigest,
        mode: 'inspect',
        documentId: sourceFile.fileId,
        sourceArtifactId: sourceArtifact.artifactId,
        sourceSha256: sourceArtifact.sha256,
        issuePlanId,
        issuePlanVersion: plan.version,
      });
      try {
        job = await jobStore.transition(job.jobId, 'running');
      } catch {
        const raced = await jobStore.findIdempotent(projectId, idempotencyKey);
        if (raced) {
          return {
            statusCode: 200,
            body: { jobId: raced.jobId, status: raced.state, artifacts: [], warnings: [], job: raced, nativeMutationEnabled: false },
          };
        }
        throw new Error('NATIVE_JOB_START_FAILED');
      }

      const result = await adapter.render({
        projectId,
        issuePlanId,
        designProfileVersion: '0.1.0',
        approvedOperations: [],
        outputDirectoryId: 'ephemeral-out',
      });
      const reportBytes = Buffer.from(JSON.stringify({
        schemaVersion: 1,
        reportType: 'folio-weave-dry-run-summary',
        jobId: job.jobId,
        adapterId: adapter.id,
        rendererStatus: result.status,
        sourceSha256: sourceArtifact.sha256,
        issuePlanId,
        issuePlanVersion: plan.version,
        warnings: result.warnings,
        recordedAt: new Date().toISOString(),
      }));
      const reportArtifact = await artifactStore.putDerivative({
        projectId,
        sourceArtifactId: sourceArtifact.artifactId,
        jobId: job.jobId,
        bytes: reportBytes,
        validationStatus: 'structural',
      });
      job = await jobStore.transition(
        job.jobId,
        result.status === 'failed' || result.status === 'not-configured' ? 'failed' : 'succeeded',
        result.status === 'failed' || result.status === 'not-configured'
          ? { failureCode: result.status, resultArtifactIds: [reportArtifact.artifactId] }
          : { resultArtifactIds: [reportArtifact.artifactId] },
      );
      return {
        statusCode: 201,
        body: {
          ...result,
          jobId: job.jobId,
          job,
          artifacts: [{
            kind: 'report',
            fileId: reportArtifact.artifactId,
            sha256: reportArtifact.sha256,
            validationStatus: reportArtifact.validationStatus,
          }],
          nativeMutationEnabled: false,
        },
      };
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      if (err instanceof IdempotencyConflictError) {
        return {
          statusCode: 409,
          body: { error: 'IDEMPOTENCY_KEY_REQUEST_CONFLICT', nativeMutationEnabled: false },
        };
      }
      return {
        statusCode: 400,
        body: { error: (err as Error).message, nativeMutationEnabled: false },
      };
    }
  }
}
