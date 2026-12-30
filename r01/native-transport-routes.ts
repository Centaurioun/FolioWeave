import crypto from 'node:crypto';
import path from 'node:path';
import { mkdir, lstat, readFile } from 'node:fs/promises';
import express from 'express';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { runSyntheticReadinessWorker } from '../packages/native-bridge/src/synthetic-readiness-worker.ts';
import { UxpRuntimeVersionSchema } from '../packages/native-bridge/src/host-discovery-protocol.ts';
import { MAX_CHANNEL_REPORT_BYTES } from '../src/server/native-channel-service.ts';
import type { NativeJobStore } from '../src/server/native-job-store.ts';
import { TrustedNativeCatalog } from '../src/server/trusted-native-catalog.ts';
import { isProjectWriterAuthorityError, withProjectWriterOperation } from '../src/server/writer-authority.ts';
import {
  canonicalJson,
  DISCOVERY_DISABLED,
  getCookie,
  type ServerRouteContext,
} from './server-context.ts';

export function registerPreJsonNativeTransportRoutes(ctx: ServerRouteContext): void {
  const {
    app,
    repository,
    nativeChannel,
    nativeDiscovery,
    localPairing,
    readOnly,
    discoveryEndpointOrigin,
    assertWritable,
    wrapWriterRoute,
    isStandardLoopbackApiRequest,
    isDiscoveryRequest,
    isDiscoveryStatusReadRequest,
  } = ctx;

  app.post('/api/native-channel/report', express.raw({ type: 'application/json', limit: MAX_CHANNEL_REPORT_BYTES }), wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const disabled = { nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false, nativeCommandDispatches: 0 as const };
    if (!isStandardLoopbackApiRequest(req)) return res.status(403).json({ error: 'LOCAL_CHANNEL_HOST_ORIGIN_REQUIRED', ...disabled });
    if (!req.is('application/json')) return res.status(415).json({ error: 'NATIVE_CHANNEL_JSON_REQUIRED', ...disabled });
    const authorization = req.get('authorization');
    const bearer = authorization && /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization)?.[1];
    const rawBody = Buffer.isBuffer(req.body) ? req.body as Buffer : Buffer.alloc(0);
    try {
      assertWritable();
      const result = await nativeChannel.accept(bearer, rawBody);
      if (result.status === 'accepted-untrusted') return res.status(200).json({ ...result, ...disabled });
      return res.status(409).json({ error: 'NATIVE_CHANNEL_REPORT_REFUSED', reason: result.reason, ...disabled });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(409).json({ error: 'NATIVE_CHANNEL_REPORT_REFUSED', reason: 'channel-session-unavailable', ...disabled });
    }
  }));

  const operatorCapabilities = { nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false } as const;
  app.get('/api/native-discovery/operator-status', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryStatusReadRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...operatorCapabilities });
    const candidateRoot = path.resolve(process.cwd(), 'tools/native-inspector/discovery-candidate');
    const reviewedHashes = { manifest: 'a7114aa1aa64229e214883555d9b110370d4666527524728f63730371852abf7',
      index: '6bca57f677183bf40dfef52b0b9cdf96b156c3847af4862ef0ec706b5129e19a',
      mainJs: '8991a59a9938845d32bf7fdf304207e40030aa5a9aac586d0a813f21d6409f54' };
    let candidateInventoryMatches = false;
    try {
      const [manifest, index, mainJs] = await Promise.all(['manifest.json', 'index.html', 'main.js'].map((file) => readFile(path.join(candidateRoot, file))));
      const current = { manifest: crypto.createHash('sha256').update(manifest).digest('hex'), index: crypto.createHash('sha256').update(index).digest('hex'),
        mainJs: crypto.createHash('sha256').update(mainJs).digest('hex') };
      candidateInventoryMatches = Object.keys(reviewedHashes).every((key) => current[key as keyof typeof current] === reviewedHashes[key as keyof typeof reviewedHashes]);
    } catch { candidateInventoryMatches = false; }
    return res.json({ serverReady: true, discoveryEnabled: nativeDiscovery.enabled, activationReady: await nativeDiscovery.activationReady(),
      endpoint: `${discoveryEndpointOrigin}/api/native-discovery/report`,
      expectedHostVersion: '21.6.0', expectedUxpVersion: 'uxp-9.3.0-local',
      candidateId: 'com.folioweave.native-host-discovery-candidate',
      reviewedCandidateRevision: '2e311e722dece1fb4006279a03986bb22c1c4772',
      candidateSha256: reviewedHashes, candidateInventoryMatches,
      hostValuesAreExpectedClaims: true, nativeCapabilities: operatorCapabilities, ...operatorCapabilities });
  });

  app.get('/api/native-discovery/sessions', wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryStatusReadRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...operatorCapabilities });
    if (!localPairing.authenticate(getCookie(req, 'folio_local_session'))) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...operatorCapabilities });
    try { return res.json({ sessions: await nativeDiscovery.list(), ...operatorCapabilities }); }
    catch (error) { if (isProjectWriterAuthorityError(error)) throw error; return res.status(503).json({ error: 'NATIVE_DISCOVERY_STATUS_UNAVAILABLE', reason: 'discovery-queue-or-store-unavailable', ...operatorCapabilities }); }
  }));

  app.options('/api/native-discovery/report', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(405).json({ error: 'NATIVE_DISCOVERY_PREFLIGHT_NOT_SUPPORTED', ...DISCOVERY_DISABLED });
  });

  app.post('/api/native-discovery/report', (req, res, next) => {
    express.raw({ type: 'application/json', limit: 8 * 1024 })(req, res, (error) => {
      if (!error) return next();
      if (!isDiscoveryRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_HOST_ORIGIN_REQUIRED', ...DISCOVERY_DISABLED });
      const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('authorization') ?? '')?.[1];
      const code = typeof error === 'object' && error !== null ? (error as { type?: unknown }).type : undefined;
      const uncertain = code === 'request.aborted' || code === 'request.size.invalid';
      const handleReject = async () => {
        assertWritable();
        await nativeDiscovery.rejectInput(bearer, uncertain, req.ip || 'loopback');
        if (!res.headersSent && !res.destroyed) {
          res.status(code === 'entity.too.large' ? 413 : 400).json({ error: 'NATIVE_DISCOVERY_REPORT_REFUSED', reason: uncertain ? 'discovery-outcome-uncertain' : 'discovery-report-invalid', ...DISCOVERY_DISABLED });
        }
      };
      const operation = readOnly ? handleReject() : withProjectWriterOperation(repository, handleReject);
      void operation.catch((rejectError: unknown) => {
        if (res.headersSent || res.destroyed) return;
        if (isProjectWriterAuthorityError(rejectError)) {
          res.status(503).json({ error: rejectError.message });
          return;
        }
        res.status(code === 'entity.too.large' ? 413 : 400).json({ error: 'NATIVE_DISCOVERY_REPORT_REFUSED', reason: uncertain ? 'discovery-outcome-uncertain' : 'discovery-report-invalid', ...DISCOVERY_DISABLED });
      });
    });
  }, wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_HOST_ORIGIN_REQUIRED', ...DISCOVERY_DISABLED });
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('authorization') ?? '')?.[1];
    if (!req.is('application/json')) {
      assertWritable();
      await nativeDiscovery.rejectInput(bearer, false, req.ip || 'loopback');
      return res.status(415).json({ error: 'NATIVE_DISCOVERY_JSON_REQUIRED', ...DISCOVERY_DISABLED });
    }
    const raw = Buffer.isBuffer(req.body) ? req.body as Buffer : Buffer.alloc(0);
    assertWritable();
    const result = await nativeDiscovery.accept(bearer, raw, req.ip || 'loopback');
    return result.status === 'accepted-untrusted' ? res.status(200).json({ ...result, transportObserved: true, hostVersionEvidence: 'CLAIMED', nativeDocumentInspection: 'NOT PERFORMED', nativeProof: 'NOT AVAILABLE' })
      : res.status(409).json({ error: 'NATIVE_DISCOVERY_REPORT_REFUSED', reason: result.reason, ...DISCOVERY_DISABLED });
  }));
}

export function registerPostJsonNativeTransportRoutes(ctx: ServerRouteContext): void {
  const {
    app,
    repository,
    artifactStore,
    jobStore,
    localPairing,
    materializer,
    nativeChannel,
    nativeDiscovery,
    dataRoot,
    options,
    assertWritable,
    wrapWriterRoute,
    isStandardLoopbackApiRequest,
    isSameOriginLoopbackBrowserRequest,
    isDiscoveryRequest,
    isDiscoveryStatusReadRequest,
  } = ctx;

  app.post('/api/native-discovery/activation', wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...DISCOVERY_DISABLED });
    if (process.env.FOLIOWEAVE_ENABLE_NATIVE_DISCOVERY !== '1' && options.nativeDiscoveryEnabled !== true) return res.status(403).json({ error: 'NATIVE_DISCOVERY_DISABLED', ...DISCOVERY_DISABLED });
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...DISCOVERY_DISABLED });
    const keys = ['expectedHostVersion', 'expectedUxpVersion', 'confirmZeroDocumentDiscovery'];
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length !== keys.length ||
      Object.keys(req.body).some((key) => !keys.includes(key)) || typeof req.body.expectedHostVersion !== 'string' ||
      typeof req.body.expectedUxpVersion !== 'string' || req.body.confirmZeroDocumentDiscovery !== true) {
      return res.status(400).json({ error: 'EXPLICIT_ZERO_DOCUMENT_DISCOVERY_CONFIRMATION_REQUIRED', ...DISCOVERY_DISABLED });
    }
    const versionPattern = /^\d+\.\d+(?:\.\d+){0,2}$/;
    if (req.body.expectedHostVersion.length < 1 || req.body.expectedHostVersion.length > 32 ||
        req.body.expectedUxpVersion.length < 1 || req.body.expectedUxpVersion.length > 32 ||
        !versionPattern.test(req.body.expectedHostVersion) || !UxpRuntimeVersionSchema.safeParse(req.body.expectedUxpVersion).success) {
      return res.status(400).json({ error: 'NATIVE_DISCOVERY_VERSION_FORMAT_INVALID', ...DISCOVERY_DISABLED });
    }
    try {
      assertWritable();
      const ticket = await nativeDiscovery.activate(req.body.expectedHostVersion, req.body.expectedUxpVersion);
      return res.status(201).json({ ticket, classification: 'uxp-transport-discovery-untrusted-v1', transportStatus: 'not-observed',
        hostVersionEvidence: 'CLAIMED', nativeDocumentInspection: 'NOT PERFORMED', nativeProof: 'NOT AVAILABLE', ...DISCOVERY_DISABLED });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      const safeReasons = new Set(['discovery-disabled-or-journal-unavailable', 'discovery-activation-rate-limited', 'discovery-journal-write-failed', 'discovery-capacity-reached', 'discovery-session-unresolved', 'discovery-journal-unavailable', 'discovery-activation-lock-unavailable']);
      const reason = error instanceof Error && safeReasons.has(error.message) ? error.message : 'discovery-activation-failed';
      return res.status(409).json({ error: 'NATIVE_DISCOVERY_ACTIVATION_REFUSED', reason, ...DISCOVERY_DISABLED });
    }
  }));

  app.post('/api/native-discovery/sessions/:sessionId/revoke', wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...DISCOVERY_DISABLED });
    if (!localPairing.authenticate(getCookie(req, 'folio_local_session'))) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...DISCOVERY_DISABLED });
    try {
      assertWritable();
      const revoked = await nativeDiscovery.revoke(req.params.sessionId);
      return revoked ? res.json({ revoked: true, ...DISCOVERY_DISABLED }) : res.status(409).json({ error: 'NATIVE_DISCOVERY_SESSION_NOT_REVOCABLE', ...DISCOVERY_DISABLED });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(503).json({ error: 'NATIVE_DISCOVERY_REVOCATION_UNAVAILABLE', reason: 'discovery-queue-or-store-unavailable', ...DISCOVERY_DISABLED });
    }
  }));

  app.get('/api/native-discovery/sessions/:sessionId', wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryStatusReadRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...DISCOVERY_DISABLED });
    if (!localPairing.authenticate(getCookie(req, 'folio_local_session'))) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...DISCOVERY_DISABLED });
    try {
      const status = await nativeDiscovery.status(req.params.sessionId);
      return status ? res.json({ session: status, transportStatus: status.state === 'accepted-untrusted' ? 'observed' : 'not-observed',
        hostVersionEvidence: 'CLAIMED', nativeDocumentInspection: 'NOT PERFORMED', nativeProof: 'NOT AVAILABLE', ...DISCOVERY_DISABLED })
        : res.status(404).json({ error: 'NATIVE_DISCOVERY_SESSION_NOT_FOUND', ...DISCOVERY_DISABLED });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(503).json({ error: 'NATIVE_DISCOVERY_STATUS_UNAVAILABLE', reason: 'discovery-queue-or-store-unavailable', ...DISCOVERY_DISABLED });
    }
  }));

  const channelIssueAttempts = new Map<string, { startedAt: number; count: number }>();
  app.post('/api/native-channel/pilot-activation', wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const disabled = { nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false };
    if (!isStandardLoopbackApiRequest(req)) return res.status(403).json({ error: 'LOCAL_CHANNEL_OWNER_ORIGIN_REQUIRED', ...disabled });
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...disabled });
    const allowedKeys = ['jobId', 'expectedHostVersion', 'expectedUxpVersion', 'confirmReadOnly'];
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length !== allowedKeys.length ||
        Object.keys(req.body).some((key) => !allowedKeys.includes(key)) || typeof req.body.jobId !== 'string' ||
        typeof req.body.expectedHostVersion !== 'string' || typeof req.body.expectedUxpVersion !== 'string' || req.body.confirmReadOnly !== true) {
      return res.status(400).json({ error: 'EXPLICIT_ONE_READ_ONLY_PILOT_CONFIRMATION_REQUIRED', ...disabled });
    }
    const now = (options.now ?? Date.now)();
    const attempt = channelIssueAttempts.get(identity.actorId);
    if (!attempt || now - attempt.startedAt >= 60_000) channelIssueAttempts.set(identity.actorId, { startedAt: now, count: 1 });
    else if (attempt.count >= 5) return res.status(429).json({ error: 'CHANNEL_PAIRING_RATE_LIMITED', ...disabled });
    else attempt.count += 1;
    try {
      assertWritable();
      const ticket = await nativeChannel.issue(req.body.jobId, req.body.expectedHostVersion, req.body.expectedUxpVersion);
      return res.status(201).json({
        ticket,
        classification: 'owner-issued-one-read-only-pilot-activation',
        identityClaim: 'configured-local-secret-possession-only',
        activationScopeDigest: ticket.activationScopeDigest,
        nativeInspectionAvailable: false,
        nativeMutationEnabled: false,
        nativeProofAllowed: false,
      });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(409).json({ error: 'NATIVE_CHANNEL_SESSION_REFUSED', ...disabled });
    }
  }));

  app.post('/api/native-channel/sessions/:sessionId/revoke', wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const disabled = { nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false };
    if (!isStandardLoopbackApiRequest(req)) return res.status(403).json({ error: 'LOCAL_CHANNEL_OWNER_ORIGIN_REQUIRED', ...disabled });
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...disabled });
    const jobId = req.body?.jobId;
    try {
      assertWritable();
      const revoked = await nativeChannel.revoke(jobId, req.params.sessionId);
      return revoked ? res.json({ revoked: true, ...disabled }) : res.status(409).json({ error: 'CHANNEL_SESSION_NOT_REVOCABLE', ...disabled });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(409).json({ error: 'CHANNEL_SESSION_NOT_REVOCABLE', ...disabled });
    }
  }));

  app.get('/api/native-channel/sessions/:jobId', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const disabled = { nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false };
    if (!isStandardLoopbackApiRequest(req)) return res.status(403).json({ error: 'LOCAL_CHANNEL_OWNER_ORIGIN_REQUIRED', ...disabled });
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...disabled });
    const status = await nativeChannel.status(req.params.jobId);
    if (!status) return res.status(404).json({ error: 'CHANNEL_SESSION_NOT_FOUND', ...disabled });
    return res.json(status);
  });

  // Synthetic readiness only. The route resolves IDs through current application state,
  // requires a paired same-origin loopback session, and never enables native inspection or mutation.
  app.post('/api/native-readiness', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginLoopbackBrowserRequest(req)) return res.status(403).json({ error: 'LOCAL_READINESS_ORIGIN_REQUIRED', nativeInspectionAvailable: false, nativeMutationEnabled: false });
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', nativeInspectionAvailable: false, nativeMutationEnabled: false });
    let readinessJobResult: Awaited<ReturnType<NativeJobStore['get']>> = null;
    let syntheticPilotEvidence: Record<string, unknown> | undefined;
    const catalog = new TrustedNativeCatalog({
      artifacts: artifactStore,
      jobs: jobStore,
      lookupCurrent: async (projectId) => {
        const snapshot = (options.readinessSnapshotLookup ?? repository.getWorkspaceSnapshot.bind(repository))(projectId);
        return snapshot ? { project: snapshot.project, files: snapshot.files, plans: snapshot.issuePlans } : null;
      },
      dispatch: async (resolution) => {
        if (identity.expiresAt <= new Date((options.now ?? Date.now)()).toISOString()) throw new Error('Paired local session expired before dispatch');
        await inspectIdmlBuffer(resolution.sourceBytes, { fileId: resolution.fileId, fileName: 'trusted-source.idml' });
        const derivativeDigest = crypto.createHash('sha256').update(canonicalJson({ purpose: 'native-readiness-derivative-v1', requestDigest: resolution.requestDigest })).digest('hex');
        const derivativeKey = `readiness-derivative:${derivativeDigest}`;
        let derivativeJob = await jobStore.findIdempotent(resolution.projectId, derivativeKey);
        if (!derivativeJob) derivativeJob = await jobStore.create({
          projectId: resolution.projectId, idempotencyKey: derivativeKey, requestDigest: derivativeDigest, mode: 'inspect',
          documentId: resolution.fileId, sourceArtifactId: resolution.sourceArtifactId, sourceSha256: resolution.sourceSha256,
          issuePlanId: resolution.issuePlanId, issuePlanVersion: resolution.issuePlanVersion,
        });
        if (derivativeJob.requestDigest !== derivativeDigest) throw new Error('Derivative job idempotency conflict');
        if (derivativeJob.state === 'queued') {
          derivativeJob = await jobStore.transition(derivativeJob.jobId, 'running');
          const derivative = await artifactStore.putDerivative({ projectId: resolution.projectId, sourceArtifactId: resolution.sourceArtifactId,
            jobId: derivativeJob.jobId, bytes: resolution.sourceBytes, validationStatus: 'structural', cleanupEligible: false });
          derivativeJob = await jobStore.transition(derivativeJob.jobId, 'succeeded', { resultArtifactIds: [derivative.artifactId] });
        }
        if (derivativeJob.state !== 'succeeded' || derivativeJob.resultArtifactIds?.length !== 1) throw new Error('Derivative job is incomplete or uncertain; reconciliation required');
        const derivativeId = derivativeJob.resultArtifactIds[0]!;
        const derivativeMeta = await artifactStore.get(derivativeId);
        if (!derivativeMeta || derivativeMeta.kind !== 'derivative' || derivativeMeta.jobId !== derivativeJob.jobId) throw new Error('Derivative artifact lineage unavailable');

        let readinessJob = await jobStore.findIdempotent(resolution.projectId, req.body.idempotencyKey);
        if (!readinessJob) readinessJob = await jobStore.create({ projectId: resolution.projectId, idempotencyKey: req.body.idempotencyKey,
          requestDigest: resolution.requestDigest, mode: 'inspect', documentId: resolution.fileId, sourceArtifactId: resolution.sourceArtifactId,
          sourceSha256: resolution.sourceSha256, issuePlanId: resolution.issuePlanId, issuePlanVersion: resolution.issuePlanVersion });
        if (readinessJob.requestDigest !== resolution.requestDigest || readinessJob.state !== 'queued') throw new Error('Readiness request is already active or completed; automatic replay is refused');
        readinessJob = await jobStore.transition(readinessJob.jobId, 'running');

        let workerDispatched = false;
        try {
          const latest = await catalog.resolve(req.body);
          if (latest.requestDigest !== resolution.requestDigest) throw new Error('Catalog identity changed before worker handoff');
          const materialized = await materializer.materialize(derivativeId);
          const lockRoot = path.join(dataRoot, 'native-worker');
          await mkdir(lockRoot, { recursive: true, mode: 0o700 });
          const lockRootStat = await lstat(lockRoot);
          if (!lockRootStat.isDirectory() || lockRootStat.isSymbolicLink() || (lockRootStat.mode & 0o077) !== 0) throw new Error('Worker lock directory is unsafe');
          const receipt = await runSyntheticReadinessWorker({ jobId: readinessJob.jobId, scope: {
            projectId: resolution.projectId, documentId: resolution.fileId,
            sourceArtifactId: resolution.sourceArtifactId, sourceSha256: resolution.sourceSha256,
            derivativeArtifactId: derivativeId, issuePlanId: resolution.issuePlanId,
            issuePlanVersion: resolution.issuePlanVersion, catalogRequestDigest: resolution.requestDigest,
          }, materialization: materialized, deadlineMs: 15_000 }, {
            lockPath: path.join(lockRoot, 'worker.lock'),
            now: options.now,
            onLifecycle: async (event) => {
              if (event.requestId !== readinessJob?.jobId) throw new Error('Worker IPC request ID does not match the durable readiness job');
              const phaseByEvent = { locked: 'starting', ready: 'ready', running: 'dispatched', 'cancellation-requested': 'cancellation-requested', 'termination-acknowledged': 'termination-acknowledged', 'response-received': 'response-received', exited: 'worker-exited', 'unknown-outcome': 'unknown-outcome' } as const;
              if (event.state === 'refused') return;
              const phase = phaseByEvent[event.state];
              if (readinessJob?.workerSession?.phase === phase) return;
              if (!readinessJob) throw new Error('Readiness job disappeared before lifecycle persistence');
              const updated = await jobStore.recordWorkerLifecycle(readinessJob.jobId, {
                workerKind: 'synthetic-readiness', sessionId: event.sessionId, ...(event.childPid ? { childPid: event.childPid } : {}),
                requestDigest: event.requestDigest, nonceDigest: event.nonceDigest, phase, deadlineAt: event.deadlineAt,
                updatedAt: event.occurredAt, hostContacted: false, ...(event.terminationAcknowledged !== undefined ? { terminationAcknowledged: event.terminationAcknowledged } : {}),
                ...(event.exitCode !== undefined && event.exitCode !== null ? { exitCode: event.exitCode } : {}), ...(event.exitSignal ? { exitSignal: event.exitSignal } : {}), ...(event.responseDigest ? { responseDigest: event.responseDigest } : {}),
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
          const derivativeMeta = await artifactStore.get(derivativeId);
          if (!sourceMeta || !derivativeMeta || !readinessJob.workerSession || readinessJob.workerSession.phase !== 'worker-exited') {
            throw new Error('Synthetic pilot evidence is incomplete; reconciliation required');
          }
          syntheticPilotEvidence = {
            classification: 'synthetic-structural-idml-not-native-validated',
            project: { projectId: resolution.projectId },
            source: { fileId: resolution.fileId, artifactId: sourceMeta.artifactId, sha256: sourceMeta.sha256, sizeBytes: sourceMeta.sizeBytes },
            issuePlan: { planId: resolution.issuePlanId, version: resolution.issuePlanVersion, digest: resolution.issuePlanDigest },
            readinessJobId: readinessJob.jobId,
            derivative: { artifactId: derivativeMeta.artifactId, sha256: derivativeMeta.sha256, sizeBytes: derivativeMeta.sizeBytes },
            materialization: { materializationId: materialized.materializationId, path: materialized.absolutePath, sha256: materialized.sha256,
              sizeBytes: materialized.sizeBytes, device: materialized.device, inode: materialized.inode, linkCount: materialized.linkCount },
            worker: { phase: readinessJob.workerSession.phase, hostContacted: readinessJob.workerSession.hostContacted,
              exitCode: readinessJob.workerSession.exitCode, responseDigest: readinessJob.workerSession.responseDigest },
          };
          return { job: readinessJob, receipt };
        } catch (error) {
          const session = await jobStore.get(readinessJob.jobId);
          if (workerDispatched && session?.state === 'running') {
            let uncertain = session.workerSession;
            if (uncertain && uncertain.phase !== 'unknown-outcome') uncertain = await jobStore.recordWorkerLifecycle(readinessJob.jobId, {
              ...uncertain, phase: 'unknown-outcome', updatedAt: new Date((options.now ?? Date.now)()).toISOString(), hostContacted: false,
            }).then((job) => job.workerSession);
            await jobStore.transition(readinessJob.jobId, 'unknown-outcome');
            if (uncertain) await jobStore.recordWorkerLifecycle(readinessJob.jobId, {
              ...uncertain, phase: 'reconciliation-required', updatedAt: new Date((options.now ?? Date.now)()).toISOString(), hostContacted: false,
            });
            await jobStore.transition(readinessJob.jobId, 'reconciliation-required');
          } else if (session?.state === 'running') await jobStore.transition(readinessJob.jobId, 'failed', { failureCode: 'worker-not-dispatched' });
          throw error;
        }
      },
    });
    try {
      assertWritable();
      const result = await catalog.dispatch(req.body);
      return res.status(result.status === 'existing-job' ? 200 : 201).json({ ...result,
        ...(readinessJobResult ? { job: readinessJobResult } : {}), ...(syntheticPilotEvidence ? { syntheticPilotEvidence } : {}),
        nativeInspectionAvailable: false, nativeMutationEnabled: false });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(409).json({ error: 'NATIVE_READINESS_REFUSED', nativeInspectionAvailable: false, nativeMutationEnabled: false });
    }
  });
}
