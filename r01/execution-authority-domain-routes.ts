import { MeasuredOverflow } from '../packages/native-bridge/src/controlled-fit.ts';
import path from 'node:path';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import { registerExecutionAuthorityRoutes } from '../src/server/execution-authority-routes.ts';
import { createCoordinatedRecoveryReceipts } from '../src/server/coordinated-recovery-verifier.ts';
import { getCookie, type ServerRouteContext } from './server-context.ts';
import {
  editorNativeScope,
  editorNativeSelection,
  executionProjection,
  resolveExecutionDescriptor,
} from './neon106/execution-authority-scope.ts';
import {
  registerNativeProofAndDeliveryRoutes,
  registerNativeReadinessRoute,
  registerTailAndRetouchRoutes,
} from './neon106/execution-authority-proof-routes.ts';
import { executeAuthorityRun } from './neon106/execution-authority-execute.ts';

function registerLocalIdentityRoutes(ctx: ServerRouteContext): void {
  const { readOnlyApiRouter, readWriteApiRouter, localPairing, options, isSameOriginLoopbackBrowserRequest, isDiscoveryStatusReadRequest } = ctx;

  // Local pairing authenticates possession of a configured workstation secret, not an OS account.
  readOnlyApiRouter.get('/api/local-identity/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryStatusReadRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_PAIRING_ORIGIN_REQUIRED' });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    return res.json({
      pairingConfigured: localPairing.enabled,
      paired: Boolean(identity),
      expiresAt: identity?.expiresAt ?? null,
    });
  });

  readWriteApiRouter.post('/api/local-identity/pair', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_PAIRING_ORIGIN_REQUIRED' });
    }
    if (!localPairing.enabled) {
      return res.status(503).json({ error: 'LOCAL_PAIRING_NOT_CONFIGURED', nativeMutationEnabled: false });
    }
    const candidateSecret = req.body?.pairingSecret;
    if (typeof candidateSecret !== 'string') {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REJECTED' });
    }
    const paired = localPairing.pair(candidateSecret);
    if (!paired) return res.status(401).json({ error: 'LOCAL_PAIRING_REJECTED' });
    const maxAge = Math.max(1, Math.floor((Date.parse(paired.identity.expiresAt) - (options.now ?? Date.now)()) / 1000));
    res.setHeader(
      'Set-Cookie',
      `folio_local_session=${encodeURIComponent(paired.sessionToken)}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=${maxAge}`,
    );
    return res.json({ paired: true, actorId: paired.identity.actorId, expiresAt: paired.identity.expiresAt });
  });

  readWriteApiRouter.post('/api/local-identity/unpair', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_PAIRING_ORIGIN_REQUIRED' });
    }
    const sessionToken = getCookie(req, 'folio_local_session');
    if (sessionToken) localPairing.revokeSession(sessionToken);
    res.setHeader('Set-Cookie', 'folio_local_session=; HttpOnly; SameSite=Strict; Path=/api; Max-Age=0');
    return res.json({ paired: false });
  });
}

export function registerExecutionAuthorityDomainRoutes(ctx: ServerRouteContext): void {
  const {
    readWriteApiRouter,
    localPairing,
    executionAuthorityRoot,
    approvalHmacKey,
    writerFenceToken,
    options,
    assertWritable,
    wrapWriterRoute,
    isSameOriginLoopbackBrowserRequest,
  } = ctx;

  registerLocalIdentityRoutes(ctx);
  registerTailAndRetouchRoutes(ctx);
  registerNativeReadinessRoute(ctx);

  const productionFailures = new Map<string, string | MeasuredOverflow>();
  registerNativeProofAndDeliveryRoutes(ctx, productionFailures);

  registerExecutionAuthorityRoutes(readWriteApiRouter, {
    authenticate: (req) =>
      isSameOriginLoopbackBrowserRequest(req)
        ? localPairing.authenticate(getCookie(req, 'folio_local_session'))?.actorId ?? null
        : null,
    wrapRoute: wrapWriterRoute,
    assertWritable,
    resolveScope: async (value) => {
      const selection = editorNativeSelection.safeParse(value);
      return selection.success
        ? editorNativeScope(ctx, selection.data)
        : executionProjection(executionAuthorityRoot, await resolveExecutionDescriptor(ctx, value));
    },
    openAuthority: () => {
      const receipts = approvalHmacKey
        ? createCoordinatedRecoveryReceipts({
            directory: path.join(executionAuthorityRoot, 'recovery-receipts'),
            key: Buffer.from(approvalHmacKey, 'utf8'),
            ...(options.now ? { now: options.now } : {}),
          })
        : undefined;
      return openExecutionAuthority({
        dataRoot: executionAuthorityRoot,
        ...(receipts ? { recoveryVerifier: receipts.verifier, preIntentVerifier: receipts.preIntentVerifier } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(writerFenceToken ? { fenceToken: writerFenceToken } : {}),
      });
    },
    execute: (authority, input) => executeAuthorityRun(ctx, authority, input, productionFailures),
    ...(options.now ? { now: options.now } : {}),
  });
}
