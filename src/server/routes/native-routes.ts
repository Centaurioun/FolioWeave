import crypto from 'node:crypto';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import express from 'express';
import { UxpRuntimeVersionSchema } from '../../../packages/native-bridge/src/index.ts';
import { MAX_CHANNEL_REPORT_BYTES } from '../native-channel-service.ts';
import { isProjectWriterAuthorityError, withProjectWriterOperation } from '../writer-authority.ts';
import type { NativeReadinessService } from '../services/native-readiness-service.ts';
import {
  getCookie,
  type ServerRuntimeContext,
} from '../services/server-context.ts';

const discoveryDisabled = {
  nativeInspectionAvailable: false,
  nativeMutationEnabled: false,
  nativeProofAllowed: false,
} as const;

const operatorCapabilities = {
  nativeInspectionAvailable: false,
  nativeMutationEnabled: false,
  nativeProofAllowed: false,
} as const;

/**
 * Registers raw-body native channel & discovery routes that MUST run before express.json().
 */
export function registerPreJsonNativeRoutes(app: express.Express, ctx: ServerRuntimeContext): void {
  const {
    readOnly,
    assertWritable,
    repository,
    nativeChannel,
    nativeDiscovery,
    localPairing,
    discoveryEndpointOrigin,
    isStandardLoopbackApiRequest,
    isDiscoveryRequest,
    isDiscoveryStatusReadRequest,
  } = ctx;

  app.post('/api/native-channel/report', express.raw({ type: 'application/json', limit: MAX_CHANNEL_REPORT_BYTES }), async (req, res) => {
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
  });

  app.get('/api/native-discovery/operator-status', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryStatusReadRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...operatorCapabilities });
    const candidateRoot = path.resolve(process.cwd(), 'tools/native-inspector/discovery-candidate');
    const reviewedHashes = {
      manifest: 'a7114aa1aa64229e214883555d9b110370d4666527524728f63730371852abf7',
      index: '6bca57f677183bf40dfef52b0b9cdf96b156c3847af4862ef0ec706b5129e19a',
      mainJs: '8991a59a9938845d32bf7fdf304207e40030aa5a9aac586d0a813f21d6409f54',
    };
    let candidateInventoryMatches = false;
    try {
      const [manifest, index, mainJs] = await Promise.all(['manifest.json', 'index.html', 'main.js'].map((file) => readFile(path.join(candidateRoot, file))));
      const current = {
        manifest: crypto.createHash('sha256').update(manifest).digest('hex'),
        index: crypto.createHash('sha256').update(index).digest('hex'),
        mainJs: crypto.createHash('sha256').update(mainJs).digest('hex'),
      };
      candidateInventoryMatches = Object.keys(reviewedHashes).every(
        (key) => current[key as keyof typeof current] === reviewedHashes[key as keyof typeof reviewedHashes],
      );
    } catch {
      candidateInventoryMatches = false;
    }
    return res.json({
      serverReady: true,
      discoveryEnabled: nativeDiscovery.enabled,
      activationReady: await nativeDiscovery.activationReady(),
      endpoint: `${discoveryEndpointOrigin}/api/native-discovery/report`,
      expectedHostVersion: '21.6.0',
      expectedUxpVersion: 'uxp-9.3.0-local',
      candidateId: 'com.folioweave.native-host-discovery-candidate',
      reviewedCandidateRevision: '2e311e722dece1fb4006279a03986bb22c1c4772',
      candidateSha256: reviewedHashes,
      candidateInventoryMatches,
      hostValuesAreExpectedClaims: true,
      nativeCapabilities: operatorCapabilities,
      ...operatorCapabilities,
    });
  });

  app.get('/api/native-discovery/sessions', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryStatusReadRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...operatorCapabilities });
    if (!localPairing.authenticate(getCookie(req, 'folio_local_session'))) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...operatorCapabilities });
    try {
      return res.json({ sessions: await nativeDiscovery.list(), ...operatorCapabilities });
    } catch {
      return res.status(503).json({ error: 'NATIVE_DISCOVERY_STATUS_UNAVAILABLE', reason: 'discovery-queue-or-store-unavailable', ...operatorCapabilities });
    }
  });

  app.options('/api/native-discovery/report', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(405).json({ error: 'NATIVE_DISCOVERY_PREFLIGHT_NOT_SUPPORTED', ...discoveryDisabled });
  });

  app.post('/api/native-discovery/report', (req, res, next) => {
    express.raw({ type: 'application/json', limit: 8 * 1024 })(req, res, (error) => {
      if (!error) return next();
      if (!isDiscoveryRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_HOST_ORIGIN_REQUIRED', ...discoveryDisabled });
      const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('authorization') ?? '')?.[1];
      const code = typeof error === 'object' && error !== null ? (error as { type?: unknown }).type : undefined;
      const uncertain = code === 'request.aborted' || code === 'request.size.invalid';
      const handleReject = async () => {
        assertWritable();
        await nativeDiscovery.rejectInput(bearer, uncertain, req.ip || 'loopback');
        if (!res.headersSent && !res.destroyed) {
          res.status(code === 'entity.too.large' ? 413 : 400).json({
            error: 'NATIVE_DISCOVERY_REPORT_REFUSED',
            reason: uncertain ? 'discovery-outcome-uncertain' : 'discovery-report-invalid',
            ...discoveryDisabled,
          });
        }
      };
      const operation = readOnly ? handleReject() : withProjectWriterOperation(repository, handleReject);
      void operation.catch((rejectError: unknown) => {
        if (res.headersSent || res.destroyed) return;
        if (isProjectWriterAuthorityError(rejectError)) {
          res.status(503).json({ error: rejectError.message });
          return;
        }
        res.status(code === 'entity.too.large' ? 413 : 400).json({
          error: 'NATIVE_DISCOVERY_REPORT_REFUSED',
          reason: uncertain ? 'discovery-outcome-uncertain' : 'discovery-report-invalid',
          ...discoveryDisabled,
        });
      });
    });
  }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_HOST_ORIGIN_REQUIRED', ...discoveryDisabled });
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('authorization') ?? '')?.[1];
    if (!req.is('application/json')) {
      assertWritable();
      await nativeDiscovery.rejectInput(bearer, false, req.ip || 'loopback');
      return res.status(415).json({ error: 'NATIVE_DISCOVERY_JSON_REQUIRED', ...discoveryDisabled });
    }
    const raw = Buffer.isBuffer(req.body) ? req.body as Buffer : Buffer.alloc(0);
    assertWritable();
    const result = await nativeDiscovery.accept(bearer, raw, req.ip || 'loopback');
    return result.status === 'accepted-untrusted'
      ? res.status(200).json({
          ...result,
          transportObserved: true,
          hostVersionEvidence: 'CLAIMED',
          nativeDocumentInspection: 'NOT PERFORMED',
          nativeProof: 'NOT AVAILABLE',
        })
      : res.status(409).json({ error: 'NATIVE_DISCOVERY_REPORT_REFUSED', reason: result.reason, ...discoveryDisabled });
  });
}

/**
 * Registers JSON-body native discovery, channel, and synthetic readiness routes.
 */
export function registerPostJsonNativeRoutes(
  app: express.Express,
  ctx: ServerRuntimeContext,
  nativeReadiness: NativeReadinessService,
): void {
  const {
    assertWritable,
    nativeDiscovery,
    nativeChannel,
    localPairing,
    options,
    isStandardLoopbackApiRequest,
    isSameOriginLoopbackBrowserRequest,
    isDiscoveryRequest,
    isDiscoveryStatusReadRequest,
  } = ctx;

  app.post('/api/native-discovery/activation', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...discoveryDisabled });
    if (process.env.FOLIOWEAVE_ENABLE_NATIVE_DISCOVERY !== '1' && options.nativeDiscoveryEnabled !== true) {
      return res.status(403).json({ error: 'NATIVE_DISCOVERY_DISABLED', ...discoveryDisabled });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...discoveryDisabled });
    const keys = ['expectedHostVersion', 'expectedUxpVersion', 'confirmZeroDocumentDiscovery'];
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length !== keys.length ||
        Object.keys(req.body).some((key) => !keys.includes(key)) || typeof req.body.expectedHostVersion !== 'string' ||
        typeof req.body.expectedUxpVersion !== 'string' || req.body.confirmZeroDocumentDiscovery !== true) {
      return res.status(400).json({ error: 'EXPLICIT_ZERO_DOCUMENT_DISCOVERY_CONFIRMATION_REQUIRED', ...discoveryDisabled });
    }
    const versionPattern = /^\d+\.\d+(?:\.\d+){0,2}$/;
    if (req.body.expectedHostVersion.length < 1 || req.body.expectedHostVersion.length > 32 ||
        req.body.expectedUxpVersion.length < 1 || req.body.expectedUxpVersion.length > 32 ||
        !versionPattern.test(req.body.expectedHostVersion) || !UxpRuntimeVersionSchema.safeParse(req.body.expectedUxpVersion).success) {
      return res.status(400).json({ error: 'NATIVE_DISCOVERY_VERSION_FORMAT_INVALID', ...discoveryDisabled });
    }
    try {
      assertWritable();
      const ticket = await nativeDiscovery.activate(req.body.expectedHostVersion, req.body.expectedUxpVersion);
      return res.status(201).json({
        ticket,
        classification: 'uxp-transport-discovery-untrusted-v1',
        transportStatus: 'not-observed',
        hostVersionEvidence: 'CLAIMED',
        nativeDocumentInspection: 'NOT PERFORMED',
        nativeProof: 'NOT AVAILABLE',
        ...discoveryDisabled,
      });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      const safeReasons = new Set([
        'discovery-disabled-or-journal-unavailable',
        'discovery-activation-rate-limited',
        'discovery-journal-write-failed',
        'discovery-capacity-reached',
        'discovery-session-unresolved',
        'discovery-journal-unavailable',
        'discovery-activation-lock-unavailable',
      ]);
      const reason = error instanceof Error && safeReasons.has(error.message) ? error.message : 'discovery-activation-failed';
      return res.status(409).json({ error: 'NATIVE_DISCOVERY_ACTIVATION_REFUSED', reason, ...discoveryDisabled });
    }
  });

  app.post('/api/native-discovery/sessions/:sessionId/revoke', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...discoveryDisabled });
    if (!localPairing.authenticate(getCookie(req, 'folio_local_session'))) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...discoveryDisabled });
    try {
      assertWritable();
      const revoked = await nativeDiscovery.revoke(req.params.sessionId);
      return revoked
        ? res.json({ revoked: true, ...discoveryDisabled })
        : res.status(409).json({ error: 'NATIVE_DISCOVERY_SESSION_NOT_REVOCABLE', ...discoveryDisabled });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(503).json({ error: 'NATIVE_DISCOVERY_REVOCATION_UNAVAILABLE', reason: 'discovery-queue-or-store-unavailable', ...discoveryDisabled });
    }
  });

  app.get('/api/native-discovery/sessions/:sessionId', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryStatusReadRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...discoveryDisabled });
    if (!localPairing.authenticate(getCookie(req, 'folio_local_session'))) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...discoveryDisabled });
    try {
      const status = await nativeDiscovery.status(req.params.sessionId);
      return status
        ? res.json({
            session: status,
            transportStatus: status.state === 'accepted-untrusted' ? 'observed' : 'not-observed',
            hostVersionEvidence: 'CLAIMED',
            nativeDocumentInspection: 'NOT PERFORMED',
            nativeProof: 'NOT AVAILABLE',
            ...discoveryDisabled,
          })
        : res.status(404).json({ error: 'NATIVE_DISCOVERY_SESSION_NOT_FOUND', ...discoveryDisabled });
    } catch {
      return res.status(503).json({ error: 'NATIVE_DISCOVERY_STATUS_UNAVAILABLE', reason: 'discovery-queue-or-store-unavailable', ...discoveryDisabled });
    }
  });

  const channelIssueAttempts = new Map<string, { startedAt: number; count: number }>();
  app.post('/api/native-channel/pilot-activation', async (req, res) => {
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
  });

  app.post('/api/native-channel/sessions/:sessionId/revoke', async (req, res) => {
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
  });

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
    if (!isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_READINESS_ORIGIN_REQUIRED', nativeInspectionAvailable: false, nativeMutationEnabled: false });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', nativeInspectionAvailable: false, nativeMutationEnabled: false });
    }
    try {
      const outcome = await nativeReadiness.dispatchReadiness(req.body, identity);
      return res.status(outcome.statusCode).json(outcome.body);
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(409).json({ error: 'NATIVE_READINESS_REFUSED', nativeInspectionAvailable: false, nativeMutationEnabled: false });
    }
  });
}
