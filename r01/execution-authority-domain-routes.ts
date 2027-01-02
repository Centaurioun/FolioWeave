import { MeasuredOverflow } from '../packages/native-bridge/src/controlled-fit.ts';
import {
  hasCachedLiveBridgeProbe,
  isNativeBridgeTransportError,
  probeLiveNativeBridge,
  recordLiveBridgeExecutionResult,
} from '../packages/native-bridge/src/live-bridge-status.ts';
import { resolveDefaultInDesignAppName } from '../packages/native-bridge/src/indesign-discovery.ts';
import path from 'node:path';
import { inspectAuthorityStorage } from '../src/server/execution-authority-files.ts';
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
  const { app, localPairing, options, isSameOriginLoopbackBrowserRequest, isDiscoveryStatusReadRequest } = ctx;

  // Local pairing authenticates possession of a configured workstation secret, not an OS account.
  app.get('/api/local-identity/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryStatusReadRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_PAIRING_ORIGIN_REQUIRED' });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    return res.json({
      pairingConfigured: localPairing.enabled,
      paired: Boolean(identity),
      expiresAt: identity?.expiresAt ?? null,
      automaticLocal: Boolean(ctx.app.locals.automaticLocal),
    });
  });

  app.post('/api/local-identity/pair', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_PAIRING_ORIGIN_REQUIRED' });
    }
    if (ctx.app.locals.automaticLocal === true) {
      const existing = localPairing.authenticate(getCookie(req, 'folio_local_session'));
      if (existing) {
        return res.json({ paired: true, actorId: existing.actorId, expiresAt: existing.expiresAt, automaticLocal: true });
      }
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

  app.post('/api/local-identity/unpair', (req, res) => {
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
    app,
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

  registerExecutionAuthorityRoutes(app, {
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
      if (ctx.restoreQuarantine) {
        throw new Error('EXECUTION_AUTHORITY_NOT_INITIALIZED');
      }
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
    execute: async (authority, input) => {
      const automaticLocal = Boolean(ctx.app.locals.automaticLocal);
      const authSnapshot = {
        automaticLocal,
        localPairingEnabled: localPairing.enabled,
        sessionAuthenticated: true,
        executionAuthorityProvisioned: inspectAuthorityStorage(executionAuthorityRoot) === 'present',
        approvalKeyConfigured: Boolean(approvalHmacKey),
      };
      if (!hasCachedLiveBridgeProbe(app)) {
        await probeLiveNativeBridge(app, authSnapshot, { allowLaunch: false, timeoutMs: 4000 }).catch(() => undefined);
      }
      try {
        const result = await executeAuthorityRun(ctx, authority, input, productionFailures);
        recordLiveBridgeExecutionResult(app, {
          ok: true,
          appName: resolveDefaultInDesignAppName(),
        });
        return result;
      } catch (error) {
        if (isNativeBridgeTransportError(error)) {
          const rawCode = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined;
          const sanitizedReason =
            typeof rawCode === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(rawCode)
              ? rawCode
              : 'NATIVE_BRIDGE_TRANSPORT_FAILED';
          recordLiveBridgeExecutionResult(app, {
            ok: false,
            reason: sanitizedReason,
          });
        }
        throw error;
      }
    },
    ...(options.now ? { now: options.now } : {}),
  });
}
