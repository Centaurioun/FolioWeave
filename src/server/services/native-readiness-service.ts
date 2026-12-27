import crypto from 'node:crypto';
import path from 'node:path';
import { lstat, mkdir } from 'node:fs/promises';
import { inspectIdmlBuffer } from '../../../packages/idml-core/src/index.ts';
import { runSyntheticReadinessWorker } from '../../../packages/native-bridge/src/index.ts';
import type { NativeJobStore } from '../native-job-store.ts';
import { TrustedNativeCatalog } from '../trusted-native-catalog.ts';
import { canonicalJson, type ServerRuntimeContext } from './server-context.ts';

export interface NativeReadinessDispatchResult {
  statusCode: 200 | 201;
  body: Record<string, unknown>;
}

export class NativeReadinessService {
  private readonly ctx: ServerRuntimeContext;

  constructor(ctx: ServerRuntimeContext) {
    this.ctx = ctx;
  }

  async dispatchReadiness(
    requestBody: unknown,
    identity: { actorId: string; expiresAt: string },
  ): Promise<NativeReadinessDispatchResult> {
    const { artifactStore, jobStore, options, repository, materializer, dataRoot } = this.ctx;
    let readinessJobResult: Awaited<ReturnType<NativeJobStore['get']>> = null;
    let syntheticPilotEvidence: Record<string, unknown> | undefined;
    const reqBody = requestBody as Record<string, unknown> | null | undefined;
    const idempotencyKey = typeof reqBody?.idempotencyKey === 'string' ? reqBody.idempotencyKey : '';

    const catalog = new TrustedNativeCatalog({
      artifacts: artifactStore,
      jobs: jobStore,
      lookupCurrent: async (projectId) => {
        const snapshot = (options.readinessSnapshotLookup ?? repository.getWorkspaceSnapshot.bind(repository))(projectId);
        return snapshot ? { project: snapshot.project, files: snapshot.files, plans: snapshot.issuePlans } : null;
      },
      dispatch: async (resolution) => {
        if (identity.expiresAt <= new Date((options.now ?? Date.now)()).toISOString()) {
          throw new Error('Paired local session expired before dispatch');
        }
        await inspectIdmlBuffer(resolution.sourceBytes, { fileId: resolution.fileId, fileName: 'trusted-source.idml' });
        const derivativeDigest = crypto
          .createHash('sha256')
          .update(canonicalJson({ purpose: 'native-readiness-derivative-v1', requestDigest: resolution.requestDigest }))
          .digest('hex');
        const derivativeKey = `readiness-derivative:${derivativeDigest}`;
        let derivativeJob = await jobStore.findIdempotent(resolution.projectId, derivativeKey);
        if (!derivativeJob) {
          derivativeJob = await jobStore.create({
            projectId: resolution.projectId,
            idempotencyKey: derivativeKey,
            requestDigest: derivativeDigest,
            mode: 'inspect',
            documentId: resolution.fileId,
            sourceArtifactId: resolution.sourceArtifactId,
            sourceSha256: resolution.sourceSha256,
            issuePlanId: resolution.issuePlanId,
            issuePlanVersion: resolution.issuePlanVersion,
          });
        }
        if (derivativeJob.requestDigest !== derivativeDigest) throw new Error('Derivative job idempotency conflict');
        if (derivativeJob.state === 'queued') {
          derivativeJob = await jobStore.transition(derivativeJob.jobId, 'running');
          const derivative = await artifactStore.putDerivative({
            projectId: resolution.projectId,
            sourceArtifactId: resolution.sourceArtifactId,
            jobId: derivativeJob.jobId,
            bytes: resolution.sourceBytes,
            validationStatus: 'structural',
            cleanupEligible: false,
          });
          derivativeJob = await jobStore.transition(derivativeJob.jobId, 'succeeded', {
            resultArtifactIds: [derivative.artifactId],
          });
        }
        if (derivativeJob.state !== 'succeeded' || derivativeJob.resultArtifactIds?.length !== 1) {
          throw new Error('Derivative job is incomplete or uncertain; reconciliation required');
        }
        const derivativeId = derivativeJob.resultArtifactIds[0]!;
        const derivativeMeta = await artifactStore.get(derivativeId);
        if (!derivativeMeta || derivativeMeta.kind !== 'derivative' || derivativeMeta.jobId !== derivativeJob.jobId) {
          throw new Error('Derivative artifact lineage unavailable');
        }

        let readinessJob = await jobStore.findIdempotent(resolution.projectId, idempotencyKey);
        if (!readinessJob) {
          readinessJob = await jobStore.create({
            projectId: resolution.projectId,
            idempotencyKey,
            requestDigest: resolution.requestDigest,
            mode: 'inspect',
            documentId: resolution.fileId,
            sourceArtifactId: resolution.sourceArtifactId,
            sourceSha256: resolution.sourceSha256,
            issuePlanId: resolution.issuePlanId,
            issuePlanVersion: resolution.issuePlanVersion,
          });
        }
        if (readinessJob.requestDigest !== resolution.requestDigest || readinessJob.state !== 'queued') {
          throw new Error('Readiness request is already active or completed; automatic replay is refused');
        }
        readinessJob = await jobStore.transition(readinessJob.jobId, 'running');

        let workerDispatched = false;
        try {
          const latest = await catalog.resolve(requestBody);
          if (latest.requestDigest !== resolution.requestDigest) {
            throw new Error('Catalog identity changed before worker handoff');
          }
          const materialized = await materializer.materialize(derivativeId);
          const lockRoot = path.join(dataRoot, 'native-worker');
          await mkdir(lockRoot, { recursive: true, mode: 0o700 });
          const lockRootStat = await lstat(lockRoot);
          if (!lockRootStat.isDirectory() || lockRootStat.isSymbolicLink() || (lockRootStat.mode & 0o077) !== 0) {
            throw new Error('Worker lock directory is unsafe');
          }
          const receipt = await runSyntheticReadinessWorker({
            jobId: readinessJob.jobId,
            scope: {
              projectId: resolution.projectId,
              documentId: resolution.fileId,
              sourceArtifactId: resolution.sourceArtifactId,
              sourceSha256: resolution.sourceSha256,
              derivativeArtifactId: derivativeId,
              issuePlanId: resolution.issuePlanId,
              issuePlanVersion: resolution.issuePlanVersion,
              catalogRequestDigest: resolution.requestDigest,
            },
            materialization: materialized,
            deadlineMs: 15_000,
          }, {
            lockPath: path.join(lockRoot, 'worker.lock'),
            now: options.now,
            onLifecycle: async (event) => {
              if (event.requestId !== readinessJob?.jobId) {
                throw new Error('Worker IPC request ID does not match the durable readiness job');
              }
              const phaseByEvent = {
                locked: 'starting',
                ready: 'ready',
                running: 'dispatched',
                'cancellation-requested': 'cancellation-requested',
                'termination-acknowledged': 'termination-acknowledged',
                'response-received': 'response-received',
                exited: 'worker-exited',
                'unknown-outcome': 'unknown-outcome',
              } as const;
              if (event.state === 'refused') return;
              const phase = phaseByEvent[event.state];
              if (readinessJob?.workerSession?.phase === phase) return;
              if (!readinessJob) throw new Error('Readiness job disappeared before lifecycle persistence');
              const updated = await jobStore.recordWorkerLifecycle(readinessJob.jobId, {
                workerKind: 'synthetic-readiness',
                sessionId: event.sessionId,
                ...(event.childPid ? { childPid: event.childPid } : {}),
                requestDigest: event.requestDigest,
                nonceDigest: event.nonceDigest,
                phase,
                deadlineAt: event.deadlineAt,
                updatedAt: event.occurredAt,
                hostContacted: false,
                ...(event.terminationAcknowledged !== undefined ? { terminationAcknowledged: event.terminationAcknowledged } : {}),
                ...(event.exitCode !== undefined && event.exitCode !== null ? { exitCode: event.exitCode } : {}),
                ...(event.exitSignal ? { exitSignal: event.exitSignal } : {}),
                ...(event.responseDigest ? { responseDigest: event.responseDigest } : {}),
              });
              readinessJob = updated;
              // The worker emits this event immediately before stdin.end(frame). If persistence
              // fails here, the request has not been handed to the child and is definitely unsent.
              if (event.state === 'running') workerDispatched = true;
            },
          });
          readinessJob = await jobStore.transition(readinessJob.jobId, 'succeeded');
          readinessJobResult = readinessJob;
          const sourceMeta = await artifactStore.get(resolution.sourceArtifactId);
          const refreshedDerivativeMeta = await artifactStore.get(derivativeId);
          if (!sourceMeta || !refreshedDerivativeMeta || !readinessJob.workerSession || readinessJob.workerSession.phase !== 'worker-exited') {
            throw new Error('Synthetic pilot evidence is incomplete; reconciliation required');
          }
          syntheticPilotEvidence = {
            classification: 'synthetic-structural-idml-not-native-validated',
            project: { projectId: resolution.projectId },
            source: {
              fileId: resolution.fileId,
              artifactId: sourceMeta.artifactId,
              sha256: sourceMeta.sha256,
              sizeBytes: sourceMeta.sizeBytes,
            },
            issuePlan: {
              planId: resolution.issuePlanId,
              version: resolution.issuePlanVersion,
              digest: resolution.issuePlanDigest,
            },
            readinessJobId: readinessJob.jobId,
            derivative: {
              artifactId: refreshedDerivativeMeta.artifactId,
              sha256: refreshedDerivativeMeta.sha256,
              sizeBytes: refreshedDerivativeMeta.sizeBytes,
            },
            materialization: {
              materializationId: materialized.materializationId,
              path: materialized.absolutePath,
              sha256: materialized.sha256,
              sizeBytes: materialized.sizeBytes,
              device: materialized.device,
              inode: materialized.inode,
              linkCount: materialized.linkCount,
            },
            worker: {
              phase: readinessJob.workerSession.phase,
              hostContacted: readinessJob.workerSession.hostContacted,
              exitCode: readinessJob.workerSession.exitCode,
              responseDigest: readinessJob.workerSession.responseDigest,
            },
          };
          return { job: readinessJob, receipt };
        } catch (error) {
          const session = await jobStore.get(readinessJob.jobId);
          if (workerDispatched && session?.state === 'running') {
            let uncertain = session.workerSession;
            if (uncertain && uncertain.phase !== 'unknown-outcome') {
              uncertain = await jobStore.recordWorkerLifecycle(readinessJob.jobId, {
                ...uncertain,
                phase: 'unknown-outcome',
                updatedAt: new Date((options.now ?? Date.now)()).toISOString(),
                hostContacted: false,
              }).then((job) => job.workerSession);
            }
            await jobStore.transition(readinessJob.jobId, 'unknown-outcome');
            if (uncertain) {
              await jobStore.recordWorkerLifecycle(readinessJob.jobId, {
                ...uncertain,
                phase: 'reconciliation-required',
                updatedAt: new Date((options.now ?? Date.now)()).toISOString(),
                hostContacted: false,
              });
            }
            await jobStore.transition(readinessJob.jobId, 'reconciliation-required');
          } else if (session?.state === 'running') {
            await jobStore.transition(readinessJob.jobId, 'failed', { failureCode: 'worker-not-dispatched' });
          }
          throw error;
        }
      },
    });

    this.ctx.assertWritable();
    const result = await catalog.dispatch(requestBody);
    return {
      statusCode: result.status === 'existing-job' ? 200 : 201,
      body: {
        ...result,
        ...(readinessJobResult ? { job: readinessJobResult } : {}),
        ...(syntheticPilotEvidence ? { syntheticPilotEvidence } : {}),
        nativeInspectionAvailable: false,
        nativeMutationEnabled: false,
      },
    };
  }
}
