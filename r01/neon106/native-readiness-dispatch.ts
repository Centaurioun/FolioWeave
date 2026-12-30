import crypto from 'node:crypto';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { mkdir, lstat } from 'node:fs/promises';
import { inspectIdmlBuffer } from '../../packages/idml-core/src/index.ts';
import { runSyntheticReadinessWorker } from '../../packages/native-bridge/src/synthetic-readiness-worker.ts';
import type { NativeJobStore } from '../../src/server/native-job-store.ts';
import { TrustedNativeCatalog } from '../../src/server/trusted-native-catalog.ts';
import { canonicalJson, type ServerRouteContext } from '../server-context.ts';

const PHASE_BY_EVENT = {
  locked: 'starting',
  ready: 'ready',
  running: 'dispatched',
  'cancellation-requested': 'cancellation-requested',
  'termination-acknowledged': 'termination-acknowledged',
  'response-received': 'response-received',
  exited: 'worker-exited',
  'unknown-outcome': 'unknown-outcome',
} as const;

type CatalogResolution = Parameters<ConstructorParameters<typeof TrustedNativeCatalog>[0]['dispatch']>[0];
type JobRecord = Awaited<ReturnType<NativeJobStore['get']>>;
type WorkerLifecycleEvent = Parameters<
  NonNullable<Parameters<typeof runSyntheticReadinessWorker>[1]['onLifecycle']>
>[0];

async function findOrCreateInspectJob(
  jobStore: NativeJobStore,
  resolution: CatalogResolution,
  idempotencyKey: string,
  requestDigest: string,
): Promise<NonNullable<JobRecord>> {
  const existing = await jobStore.findIdempotent(resolution.projectId, idempotencyKey);
  if (existing) return existing;
  return jobStore.create({
    projectId: resolution.projectId,
    idempotencyKey,
    requestDigest,
    mode: 'inspect',
    documentId: resolution.fileId,
    sourceArtifactId: resolution.sourceArtifactId,
    sourceSha256: resolution.sourceSha256,
    issuePlanId: resolution.issuePlanId,
    issuePlanVersion: resolution.issuePlanVersion,
  });
}

async function verifyDerivativeArtifactLineage(
  artifactStore: ServerRouteContext['artifactStore'],
  derivativeJob: NonNullable<JobRecord>,
): Promise<string> {
  if (derivativeJob.state !== 'succeeded' || derivativeJob.resultArtifactIds?.length !== 1) {
    throw new Error('Derivative job is incomplete or uncertain; reconciliation required');
  }
  const derivativeId = derivativeJob.resultArtifactIds[0]!;
  const derivativeMeta = await artifactStore.get(derivativeId);
  const validLineage = Boolean(derivativeMeta) && derivativeMeta!.kind === 'derivative';
  if (!validLineage || derivativeMeta!.jobId !== derivativeJob.jobId) {
    throw new Error('Derivative artifact lineage unavailable');
  }
  return derivativeId;
}

async function ensureReadinessDerivative(
  ctx: Pick<ServerRouteContext, 'artifactStore' | 'jobStore'>,
  resolution: CatalogResolution,
): Promise<string> {
  const { artifactStore, jobStore } = ctx;
  const derivativeDigest = crypto
    .createHash('sha256')
    .update(canonicalJson({ purpose: 'native-readiness-derivative-v1', requestDigest: resolution.requestDigest }))
    .digest('hex');
  const derivativeKey = `readiness-derivative:${derivativeDigest}`;
  let derivativeJob = await findOrCreateInspectJob(jobStore, resolution, derivativeKey, derivativeDigest);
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
  return verifyDerivativeArtifactLineage(artifactStore, derivativeJob);
}

function isSafePrivateDirectory(stat: Stats): boolean {
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  return (stat.mode & 0o077) === 0;
}

async function ensureWorkerLockRoot(dataRoot: string): Promise<string> {
  const lockRoot = path.join(dataRoot, 'native-worker');
  await mkdir(lockRoot, { recursive: true, mode: 0o700 });
  const lockRootStat = await lstat(lockRoot);
  if (!isSafePrivateDirectory(lockRootStat)) {
    throw new Error('Worker lock directory is unsafe');
  }
  return lockRoot;
}

async function recordUncertainLifecyclePhase(
  jobStore: NativeJobStore,
  jobId: string,
  workerSession: NonNullable<JobRecord>['workerSession'],
  phase: 'unknown-outcome' | 'reconciliation-required',
  timestamp: () => string,
) {
  if (!workerSession) return undefined;
  const updated = await jobStore.recordWorkerLifecycle(jobId, {
    ...workerSession,
    phase,
    updatedAt: timestamp(),
    hostContacted: false,
  });
  return updated.workerSession;
}

async function handleReadinessFailure(ctx: {
  jobStore: NativeJobStore;
  jobId: string;
  workerDispatched: boolean;
  now?: () => number;
}): Promise<void> {
  const { jobStore, jobId, workerDispatched, now } = ctx;
  const session = await jobStore.get(jobId);
  if (!session || session.state !== 'running') return;
  if (!workerDispatched) {
    await jobStore.transition(jobId, 'failed', { failureCode: 'worker-not-dispatched' });
    return;
  }
  const timestamp = () => new Date((now ?? Date.now)()).toISOString();
  let uncertain = session.workerSession;
  if (uncertain && uncertain.phase !== 'unknown-outcome') {
    uncertain = await recordUncertainLifecyclePhase(jobStore, jobId, uncertain, 'unknown-outcome', timestamp);
  }
  await jobStore.transition(jobId, 'unknown-outcome');
  await recordUncertainLifecyclePhase(jobStore, jobId, uncertain, 'reconciliation-required', timestamp);
  await jobStore.transition(jobId, 'reconciliation-required');
}

function hasExitedWorkerSession(
  session: NonNullable<JobRecord>['workerSession'],
): session is NonNullable<NonNullable<JobRecord>['workerSession']> {
  return Boolean(session && session.phase === 'worker-exited');
}

async function buildSyntheticPilotEvidence(ctx: {
  artifactStore: ServerRouteContext['artifactStore'];
  resolution: CatalogResolution;
  derivativeId: string;
  readinessJob: NonNullable<JobRecord>;
  materialized: Awaited<ReturnType<ServerRouteContext['materializer']['materialize']>>;
}): Promise<Record<string, unknown>> {
  const { artifactStore, resolution, derivativeId, readinessJob, materialized } = ctx;
  const sourceMeta = await artifactStore.get(resolution.sourceArtifactId);
  const derivativeMeta = await artifactStore.get(derivativeId);
  const workerSession = readinessJob.workerSession;
  if (!sourceMeta || !derivativeMeta) {
    throw new Error('Synthetic pilot evidence is incomplete; reconciliation required');
  }
  if (!hasExitedWorkerSession(workerSession)) {
    throw new Error('Synthetic pilot evidence is incomplete; reconciliation required');
  }
  return {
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
      artifactId: derivativeMeta.artifactId,
      sha256: derivativeMeta.sha256,
      sizeBytes: derivativeMeta.sizeBytes,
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
      phase: workerSession.phase,
      hostContacted: workerSession.hostContacted,
      exitCode: workerSession.exitCode,
      responseDigest: workerSession.responseDigest,
    },
  };
}

function buildWorkerLifecyclePayload(
  event: WorkerLifecycleEvent,
  phase: (typeof PHASE_BY_EVENT)[keyof typeof PHASE_BY_EVENT],
) {
  return {
    workerKind: 'synthetic-readiness' as const,
    sessionId: event.sessionId,
    ...(event.childPid ? { childPid: event.childPid } : {}),
    requestDigest: event.requestDigest,
    nonceDigest: event.nonceDigest,
    phase,
    deadlineAt: event.deadlineAt,
    updatedAt: event.occurredAt,
    hostContacted: false as const,
    ...(event.terminationAcknowledged !== undefined ? { terminationAcknowledged: event.terminationAcknowledged } : {}),
    ...(event.exitCode !== undefined && event.exitCode !== null ? { exitCode: event.exitCode } : {}),
    ...(event.exitSignal ? { exitSignal: event.exitSignal } : {}),
    ...(event.responseDigest ? { responseDigest: event.responseDigest } : {}),
  };
}

async function acquireRunningReadinessJob(
  jobStore: NativeJobStore,
  resolution: CatalogResolution,
  idempotencyKey: string,
): Promise<NonNullable<JobRecord>> {
  const readinessJob = await findOrCreateInspectJob(jobStore, resolution, idempotencyKey, resolution.requestDigest);
  if (readinessJob.requestDigest !== resolution.requestDigest || readinessJob.state !== 'queued') {
    throw new Error('Readiness request is already active or completed; automatic replay is refused');
  }
  return jobStore.transition(readinessJob.jobId, 'running');
}

function createWorkerLifecycleHandler(params: {
  jobStore: NativeJobStore;
  getJob: () => NonNullable<JobRecord>;
  setJob: (job: NonNullable<JobRecord>) => void;
  markDispatched: () => void;
}) {
  const { jobStore, getJob, setJob, markDispatched } = params;
  return async (event: WorkerLifecycleEvent) => {
    const currentJob = getJob();
    if (event.requestId !== currentJob.jobId) {
      throw new Error('Worker IPC request ID does not match the durable readiness job');
    }
    if (event.state === 'refused') return;
    const phase = PHASE_BY_EVENT[event.state];
    if (currentJob.workerSession?.phase === phase) return;
    const updated = await jobStore.recordWorkerLifecycle(currentJob.jobId, buildWorkerLifecyclePayload(event, phase));
    setJob(updated);
    // The worker emits this event immediately before stdin.end(frame). If persistence
    // fails here, the request has not been handed to the child and is definitely unsent.
    if (event.state === 'running') markDispatched();
  };
}

async function executeReadinessDispatch(params: {
  server: ServerRouteContext;
  catalog: TrustedNativeCatalog;
  identity: { expiresAt: string };
  requestBody: Record<string, unknown>;
  resolution: CatalogResolution;
  onResult: (job: NonNullable<JobRecord>, evidence: Record<string, unknown>) => void;
}) {
  const { server, catalog, identity, requestBody, resolution, onResult } = params;
  const { artifactStore, jobStore, materializer, dataRoot, options } = server;
  if (identity.expiresAt <= new Date((options.now ?? Date.now)()).toISOString()) {
    throw new Error('Paired local session expired before dispatch');
  }
  await inspectIdmlBuffer(resolution.sourceBytes, { fileId: resolution.fileId, fileName: 'trusted-source.idml' });
  const derivativeId = await ensureReadinessDerivative({ artifactStore, jobStore }, resolution);
  let readinessJob = await acquireRunningReadinessJob(jobStore, resolution, requestBody.idempotencyKey as string);
  let workerDispatched = false;
  try {
    const latest = await catalog.resolve(requestBody);
    if (latest.requestDigest !== resolution.requestDigest) {
      throw new Error('Catalog identity changed before worker handoff');
    }
    const materialized = await materializer.materialize(derivativeId);
    const lockRoot = await ensureWorkerLockRoot(dataRoot);
    const receipt = await runSyntheticReadinessWorker(
      {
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
      },
      {
        lockPath: path.join(lockRoot, 'worker.lock'),
        now: options.now,
        onLifecycle: createWorkerLifecycleHandler({
          jobStore,
          getJob: () => readinessJob,
          setJob: (job) => {
            readinessJob = job;
          },
          markDispatched: () => {
            workerDispatched = true;
          },
        }),
      },
    );
    readinessJob = await jobStore.transition(readinessJob.jobId, 'succeeded');
    const evidence = await buildSyntheticPilotEvidence({
      artifactStore,
      resolution,
      derivativeId,
      readinessJob,
      materialized,
    });
    onResult(readinessJob, evidence);
    return { job: readinessJob, receipt };
  } catch (error) {
    await handleReadinessFailure({ jobStore, jobId: readinessJob.jobId, workerDispatched, now: options.now });
    throw error;
  }
}

export async function runNativeReadinessDispatch(ctx: {
  server: ServerRouteContext;
  identity: { expiresAt: string };
  requestBody: Record<string, unknown>;
}) {
  const { server, identity, requestBody } = ctx;
  const { repository, artifactStore, jobStore, options } = server;
  let readinessJobResult: JobRecord = null;
  let syntheticPilotEvidence: Record<string, unknown> | undefined;

  const catalog = new TrustedNativeCatalog({
    artifacts: artifactStore,
    jobs: jobStore,
    lookupCurrent: async (projectId) => {
      if (options.readinessSnapshotLookup) {
        const snapshot = options.readinessSnapshotLookup(projectId);
        return snapshot ? { project: snapshot.project, files: snapshot.files, plans: snapshot.issuePlans } : null;
      }
      const project = repository.getProject(projectId);
      if (!project) return null;
      return {
        project,
        files: repository.listProjectFiles(projectId),
        plans: repository.listProjectIssuePlans(projectId),
      };
    },
    dispatch: (resolution) =>
      executeReadinessDispatch({
        server,
        catalog,
        identity,
        requestBody,
        resolution,
        onResult: (job, evidence) => {
          readinessJobResult = job;
          syntheticPilotEvidence = evidence;
        },
      }),
  });

  const result = await catalog.dispatch(requestBody);
  return { result, readinessJobResult, syntheticPilotEvidence };
}
