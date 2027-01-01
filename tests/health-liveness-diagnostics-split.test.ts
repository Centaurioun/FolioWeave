import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import test from 'node:test';
import { createAppServer } from '../server.ts';
import { hasCachedLiveBridgeProbe } from '../packages/native-bridge/src/live-bridge-status.ts';
import { LOCAL_API_TOKEN_COOKIE, LOCAL_API_TOKEN_HEADER } from '../src/server/local-api-token.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';

async function startHealthTestServer(
  t: test.TestContext,
  options: { automaticLocal?: boolean; readOnly?: boolean } = {},
) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-health-split-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  const app = await createAppServer({
    dataRoot,
    projectRepository: repository,
    automaticLocal: options.automaticLocal ?? true,
    readOnly: options.readOnly ?? false,
  });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return {
    app,
    baseUrl: `http://127.0.0.1:${port}`,
    token: String(app.locals.localApiToken),
  };
}

const SENSITIVE_DIAGNOSTIC_KEYS = [
  'nativeBridge',
  'jobRecoveryDiagnostics',
  'approvalClaimDiagnostics',
  'renderers',
  'aiProvider',
  'executionAuthorityProvisioned',
  'approvalKeyConfigured',
  'nativeMutationEnabled',
  'securityNotice',
  'localPairingEnabled',
  'automaticLocal',
] as const;

test('unauthenticated GET /api/health returns minimal liveness only and omits diagnostics', async (t) => {
  const { app, baseUrl } = await startHealthTestServer(t, { automaticLocal: true });

  const res = await fetch(`${baseUrl}/api/health`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json() as Record<string, unknown>;

  assert.deepEqual(body, {
    status: 'ok',
    deploymentScope: 'loopback-single-user-dev-only',
    restoreQuarantine: false,
    localMode: 'auto',
  });
  for (const key of SENSITIVE_DIAGNOSTIC_KEYS) {
    assert.equal(key in body, false, `unauthenticated liveness must omit ${key}`);
  }
  assert.equal(hasCachedLiveBridgeProbe(app), false);
});

test('unauthenticated GET /api/health?probeNative=1 ignores probeNative, returns minimal liveness, and never caches a probe', async (t) => {
  const { app, baseUrl } = await startHealthTestServer(t, { automaticLocal: true });

  const res = await fetch(`${baseUrl}/api/health?probeNative=1`);
  assert.equal(res.status, 200);
  const body = await res.json() as Record<string, unknown>;

  assert.deepEqual(body, {
    status: 'ok',
    deploymentScope: 'loopback-single-user-dev-only',
    restoreQuarantine: false,
    localMode: 'auto',
  });
  assert.equal('nativeBridge' in body, false);
  assert.equal(hasCachedLiveBridgeProbe(app), false);
});

test('authenticated GET /api/health returns full passive diagnostics and ignores probeNative=1', async (t) => {
  const { app, baseUrl, token } = await startHealthTestServer(t, { automaticLocal: true });

  const res = await fetch(`${baseUrl}/api/health?probeNative=1`, {
    headers: { [LOCAL_API_TOKEN_HEADER]: token },
  });
  assert.equal(res.status, 200);
  const body = await res.json() as Record<string, unknown>;

  assert.equal(body.status, 'ok');
  assert.equal(body.deploymentScope, 'loopback-single-user-dev-only');
  assert.equal(body.restoreQuarantine, false);
  assert.equal(body.localMode, 'auto');
  assert.equal(body.automaticLocal, true);
  assert.equal(body.executionAuthorityProvisioned, true);
  assert.equal(body.approvalKeyConfigured, true);
  assert.equal(body.nativeMutationEnabled, false);
  assert.ok(Array.isArray(body.jobRecoveryDiagnostics));
  assert.ok(Array.isArray(body.approvalClaimDiagnostics));
  assert.ok(Array.isArray(body.renderers));
  assert.equal((body.renderers as unknown[]).length, 2);
  assert.equal(typeof body.aiProvider, 'object');
  assert.equal(typeof body.nativeBridge, 'object');
  assert.equal((body.nativeBridge as { probed: boolean }).probed, false);
  assert.equal(hasCachedLiveBridgeProbe(app), false);
});

test('GET /api/health rejects invalid token header and does not elevate via download cookie alone', async (t) => {
  const { app, baseUrl, token } = await startHealthTestServer(t, { automaticLocal: false });

  // Invalid X-FolioWeave-Local-Token header must still be rejected with 403
  const invalidRes = await fetch(`${baseUrl}/api/health`, {
    headers: { [LOCAL_API_TOKEN_HEADER]: 'invalid-token-value' },
  });
  assert.equal(invalidRes.status, 403);
  assert.equal((await invalidRes.json() as { error: string }).error, 'LOCAL_API_TOKEN_REQUIRED');

  // Cookie alone without X-FolioWeave-Local-Token header must stay minimal liveness
  const cookieOnlyRes = await fetch(`${baseUrl}/api/health?probeNative=1`, {
    headers: { Cookie: `${LOCAL_API_TOKEN_COOKIE}=${encodeURIComponent(token)}` },
  });
  assert.equal(cookieOnlyRes.status, 200);
  const cookieBody = await cookieOnlyRes.json() as Record<string, unknown>;
  assert.deepEqual(cookieBody, {
    status: 'ok',
    deploymentScope: 'loopback-single-user-dev-only',
    restoreQuarantine: false,
    localMode: 'manual',
  });
  assert.equal(hasCachedLiveBridgeProbe(app), false);
});
