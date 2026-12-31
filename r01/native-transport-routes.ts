import express from 'express';
import { MAX_CHANNEL_REPORT_BYTES } from '../src/server/native-channel-service.ts';
import { isProjectWriterAuthorityError } from '../src/server/writer-authority.ts';
import { DISCOVERY_DISABLED, getCookie, type ServerRouteContext } from './server-context.ts';
import {
  extractBearerToken,
  handleDiscoveryRawBodyMiddleware,
  isValidPilotActivationBody,
  REVIEWED_CANDIDATE_HASHES,
  SAFE_ACTIVATION_FAILURE_REASONS,
  validateDiscoveryActivationInput,
  verifyDiscoveryCandidateInventory,
} from './neon106/native-transport-helpers.ts';
import { runNativeReadinessDispatch } from './neon106/native-readiness-dispatch.ts';

export function registerPreJsonNativeTransportRoutes(ctx: ServerRouteContext): void {
  const {
    registerRoute,
    nativeChannel,
    nativeDiscovery,
    localPairing,
    discoveryEndpointOrigin,
    assertWritable,
    wrapWriterRoute,
    isStandardLoopbackApiRequest,
    isDiscoveryRequest,
    isDiscoveryStatusReadRequest,
  } = ctx;

  registerRoute(
    'post',
    '/api/native-channel/report',
    { readOnly: false },
    express.raw({ type: 'application/json', limit: MAX_CHANNEL_REPORT_BYTES }),
    wrapWriterRoute(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const disabled = {
        nativeInspectionAvailable: false,
        nativeMutationEnabled: false,
        nativeProofAllowed: false,
        nativeCommandDispatches: 0 as const,
      };
      if (!isStandardLoopbackApiRequest(req)) {
        return res.status(403).json({ error: 'LOCAL_CHANNEL_HOST_ORIGIN_REQUIRED', ...disabled });
      }
      if (!req.is('application/json')) {
        return res.status(415).json({ error: 'NATIVE_CHANNEL_JSON_REQUIRED', ...disabled });
      }
      const bearer = extractBearerToken(req.get('authorization'));
      const rawBody = Buffer.isBuffer(req.body) ? (req.body as Buffer) : Buffer.alloc(0);
      try {
        assertWritable();
        const result = await nativeChannel.accept(bearer, rawBody);
        if (result.status === 'accepted-untrusted') return res.status(200).json({ ...result, ...disabled });
        return res.status(409).json({ error: 'NATIVE_CHANNEL_REPORT_REFUSED', reason: result.reason, ...disabled });
      } catch (error) {
        if (isProjectWriterAuthorityError(error)) throw error;
        return res.status(409).json({ error: 'NATIVE_CHANNEL_REPORT_REFUSED', reason: 'channel-session-unavailable', ...disabled });
      }
    }),
  );

  const operatorCapabilities = {
    nativeInspectionAvailable: false,
    nativeMutationEnabled: false,
    nativeProofAllowed: false,
  } as const;

  registerRoute('get', '/api/native-discovery/operator-status', { readOnly: true }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryStatusReadRequest(req)) {
      return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...operatorCapabilities });
    }
    const candidateInventoryMatches = await verifyDiscoveryCandidateInventory();
    return res.json({
      serverReady: true,
      discoveryEnabled: nativeDiscovery.enabled,
      activationReady: await nativeDiscovery.activationReady(),
      endpoint: `${discoveryEndpointOrigin}/api/native-discovery/report`,
      expectedHostVersion: '21.6.0',
      expectedUxpVersion: 'uxp-9.3.0-local',
      candidateId: 'com.folioweave.native-host-discovery-candidate',
      reviewedCandidateRevision: '2e311e722dece1fb4006279a03986bb22c1c4772',
      candidateSha256: REVIEWED_CANDIDATE_HASHES,
      candidateInventoryMatches,
      hostValuesAreExpectedClaims: true,
      nativeCapabilities: operatorCapabilities,
      ...operatorCapabilities,
    });
  });

  registerRoute('get', '/api/native-discovery/sessions', { readOnly: true }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryStatusReadRequest(req)) {
      return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...operatorCapabilities });
    }
    if (!localPairing.authenticate(getCookie(req, 'folio_local_session'))) {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...operatorCapabilities });
    }
    try {
      return res.json({ sessions: await nativeDiscovery.list(), ...operatorCapabilities });
    } catch {
      return res.status(503).json({
        error: 'NATIVE_DISCOVERY_STATUS_UNAVAILABLE',
        reason: 'discovery-queue-or-store-unavailable',
        ...operatorCapabilities,
      });
    }
  });

  registerRoute('options', '/api/native-discovery/report', { readOnly: false }, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(405).json({ error: 'NATIVE_DISCOVERY_PREFLIGHT_NOT_SUPPORTED', ...DISCOVERY_DISABLED });
  });

  registerRoute(
    'post',
    '/api/native-discovery/report',
    { readOnly: false },
    handleDiscoveryRawBodyMiddleware(ctx),
    wrapWriterRoute(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      if (!isDiscoveryRequest(req)) {
        return res.status(403).json({ error: 'NATIVE_DISCOVERY_HOST_ORIGIN_REQUIRED', ...DISCOVERY_DISABLED });
      }
      const bearer = extractBearerToken(req.get('authorization'));
      if (!req.is('application/json')) {
        assertWritable();
        await nativeDiscovery.rejectInput(bearer, false, req.ip || 'loopback');
        return res.status(415).json({ error: 'NATIVE_DISCOVERY_JSON_REQUIRED', ...DISCOVERY_DISABLED });
      }
      const raw = Buffer.isBuffer(req.body) ? (req.body as Buffer) : Buffer.alloc(0);
      assertWritable();
      const result = await nativeDiscovery.accept(bearer, raw, req.ip || 'loopback');
      if (result.status === 'accepted-untrusted') {
        return res.status(200).json({
          ...result,
          transportObserved: true,
          hostVersionEvidence: 'CLAIMED',
          nativeDocumentInspection: 'NOT PERFORMED',
          nativeProof: 'NOT AVAILABLE',
        });
      }
      return res.status(409).json({ error: 'NATIVE_DISCOVERY_REPORT_REFUSED', reason: result.reason, ...DISCOVERY_DISABLED });
    }),
  );
}

export function registerPostJsonNativeTransportRoutes(ctx: ServerRouteContext): void {
  const {
    registerRoute,
    localPairing,
    nativeChannel,
    nativeDiscovery,
    options,
    assertWritable,
    wrapWriterRoute,
    isStandardLoopbackApiRequest,
    isSameOriginLoopbackBrowserRequest,
    isDiscoveryRequest,
    isDiscoveryStatusReadRequest,
  } = ctx;

  registerRoute('post', '/api/native-discovery/activation', { readOnly: false }, wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryRequest(req)) {
      return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...DISCOVERY_DISABLED });
    }
    if (process.env.FOLIOWEAVE_ENABLE_NATIVE_DISCOVERY !== '1' && options.nativeDiscoveryEnabled !== true) {
      return res.status(403).json({ error: 'NATIVE_DISCOVERY_DISABLED', ...DISCOVERY_DISABLED });
    }
    if (!localPairing.authenticate(getCookie(req, 'folio_local_session'))) {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...DISCOVERY_DISABLED });
    }
    const validated = validateDiscoveryActivationInput(req.body);
    if (validated.error) return res.status(400).json({ error: validated.error, ...DISCOVERY_DISABLED });
    try {
      assertWritable();
      const ticket = await nativeDiscovery.activate(validated.expectedHostVersion!, validated.expectedUxpVersion!);
      return res.status(201).json({
        ticket,
        classification: 'uxp-transport-discovery-untrusted-v1',
        transportStatus: 'not-observed',
        hostVersionEvidence: 'CLAIMED',
        nativeDocumentInspection: 'NOT PERFORMED',
        nativeProof: 'NOT AVAILABLE',
        ...DISCOVERY_DISABLED,
      });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      const reason =
        error instanceof Error && SAFE_ACTIVATION_FAILURE_REASONS.has(error.message)
          ? error.message
          : 'discovery-activation-failed';
      return res.status(409).json({ error: 'NATIVE_DISCOVERY_ACTIVATION_REFUSED', reason, ...DISCOVERY_DISABLED });
    }
  }));

  registerRoute('post', '/api/native-discovery/sessions/:sessionId/revoke', { readOnly: false }, wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryRequest(req)) {
      return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...DISCOVERY_DISABLED });
    }
    if (!localPairing.authenticate(getCookie(req, 'folio_local_session'))) {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...DISCOVERY_DISABLED });
    }
    try {
      assertWritable();
      const revoked = await nativeDiscovery.revoke(req.params.sessionId);
      return revoked
        ? res.json({ revoked: true, ...DISCOVERY_DISABLED })
        : res.status(409).json({ error: 'NATIVE_DISCOVERY_SESSION_NOT_REVOCABLE', ...DISCOVERY_DISABLED });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(503).json({
        error: 'NATIVE_DISCOVERY_REVOCATION_UNAVAILABLE',
        reason: 'discovery-queue-or-store-unavailable',
        ...DISCOVERY_DISABLED,
      });
    }
  }));

  registerRoute('get', '/api/native-discovery/sessions/:sessionId', { readOnly: true }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryStatusReadRequest(req)) {
      return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...DISCOVERY_DISABLED });
    }
    if (!localPairing.authenticate(getCookie(req, 'folio_local_session'))) {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...DISCOVERY_DISABLED });
    }
    try {
      const status = await nativeDiscovery.status(req.params.sessionId);
      if (!status) return res.status(404).json({ error: 'NATIVE_DISCOVERY_SESSION_NOT_FOUND', ...DISCOVERY_DISABLED });
      return res.json({
        session: status,
        transportStatus: status.state === 'accepted-untrusted' ? 'observed' : 'not-observed',
        hostVersionEvidence: 'CLAIMED',
        nativeDocumentInspection: 'NOT PERFORMED',
        nativeProof: 'NOT AVAILABLE',
        ...DISCOVERY_DISABLED,
      });
    } catch {
      return res.status(503).json({
        error: 'NATIVE_DISCOVERY_STATUS_UNAVAILABLE',
        reason: 'discovery-queue-or-store-unavailable',
        ...DISCOVERY_DISABLED,
      });
    }
  });

  const channelIssueAttempts = new Map<string, { startedAt: number; count: number }>();
  const channelDisabled = { nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false };

  registerRoute('post', '/api/native-channel/pilot-activation', { readOnly: false }, wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_CHANNEL_OWNER_ORIGIN_REQUIRED', ...channelDisabled });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...channelDisabled });
    if (!isValidPilotActivationBody(req.body)) {
      return res.status(400).json({ error: 'EXPLICIT_ONE_READ_ONLY_PILOT_CONFIRMATION_REQUIRED', ...channelDisabled });
    }
    const now = (options.now ?? Date.now)();
    const attempt = channelIssueAttempts.get(identity.actorId);
    if (!attempt || now - attempt.startedAt >= 60_000) {
      channelIssueAttempts.set(identity.actorId, { startedAt: now, count: 1 });
    } else if (attempt.count >= 5) {
      return res.status(429).json({ error: 'CHANNEL_PAIRING_RATE_LIMITED', ...channelDisabled });
    } else {
      attempt.count += 1;
    }
    try {
      assertWritable();
      const ticket = await nativeChannel.issue(req.body.jobId, req.body.expectedHostVersion, req.body.expectedUxpVersion);
      return res.status(201).json({
        ticket,
        classification: 'owner-issued-one-read-only-pilot-activation',
        identityClaim: 'configured-local-secret-possession-only',
        activationScopeDigest: ticket.activationScopeDigest,
        ...channelDisabled,
      });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(409).json({ error: 'NATIVE_CHANNEL_SESSION_REFUSED', ...channelDisabled });
    }
  }));

  registerRoute('post', '/api/native-channel/sessions/:sessionId/revoke', { readOnly: false }, wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_CHANNEL_OWNER_ORIGIN_REQUIRED', ...channelDisabled });
    }
    if (!localPairing.authenticate(getCookie(req, 'folio_local_session'))) {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...channelDisabled });
    }
    try {
      assertWritable();
      const revoked = await nativeChannel.revoke(req.body?.jobId, req.params.sessionId);
      return revoked
        ? res.json({ revoked: true, ...channelDisabled })
        : res.status(409).json({ error: 'CHANNEL_SESSION_NOT_REVOCABLE', ...channelDisabled });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(409).json({ error: 'CHANNEL_SESSION_NOT_REVOCABLE', ...channelDisabled });
    }
  }));

  registerRoute('get', '/api/native-channel/sessions/:jobId', { readOnly: true }, async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_CHANNEL_OWNER_ORIGIN_REQUIRED', ...channelDisabled });
    }
    if (!localPairing.authenticate(getCookie(req, 'folio_local_session'))) {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...channelDisabled });
    }
    try {
      const status = await nativeChannel.status(req.params.jobId);
      if (!status) return res.status(404).json({ error: 'CHANNEL_SESSION_NOT_FOUND', ...channelDisabled });
      return res.json(status);
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) return next(error);
      return res.status(404).json({ error: 'CHANNEL_SESSION_NOT_FOUND', ...channelDisabled });
    }
  });

  // Synthetic readiness only. The route resolves IDs through current application state,
  // requires a paired same-origin loopback session, and never enables native inspection or mutation.
  registerRoute('post', '/api/native-readiness', { readOnly: false }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_READINESS_ORIGIN_REQUIRED', nativeInspectionAvailable: false, nativeMutationEnabled: false });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', nativeInspectionAvailable: false, nativeMutationEnabled: false });
    }
    try {
      assertWritable();
      const { result, readinessJobResult, syntheticPilotEvidence } = await runNativeReadinessDispatch({
        server: ctx,
        identity,
        requestBody: req.body,
      });
      return res.status(result.status === 'existing-job' ? 200 : 201).json({
        ...result,
        ...(readinessJobResult ? { job: readinessJobResult } : {}),
        ...(syntheticPilotEvidence ? { syntheticPilotEvidence } : {}),
        nativeInspectionAvailable: false,
        nativeMutationEnabled: false,
      });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(409).json({
        error: 'NATIVE_READINESS_REFUSED',
        nativeInspectionAvailable: false,
        nativeMutationEnabled: false,
      });
    }
  });
}
