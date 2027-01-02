import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { hasCachedLiveBridgeProbe } from '../packages/native-bridge/src/live-bridge-status.ts';
import { APPLICATION_RESTORE_STATE } from '../src/server/r03/backup-contracts.ts';
import { LOCAL_API_TOKEN_HEADER } from '../src/server/local-api-token.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createAppServer, type AppServerOptions } from '../server.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';

async function startHealthTestServer(
  t: test.TestContext,
  options: Omit<AppServerOptions, 'dataRoot' | 'projectRepository'> & {
    restoreQuarantineMarker?: boolean;
  } = {},
) {
  const dataRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-health-probe-sec-')));
  const readOnly = options.readOnly === true;

  if (options.restoreQuarantineMarker) {
    await writeFile(
      path.join(dataRoot, APPLICATION_RESTORE_STATE),
      JSON.stringify({
        schemaVersion: 1,
        format: 'folioweave-restore-state-v1',
        authorizationResetRequired: true,
        approvalStoreId: '11111111-1111-4111-8111-111111111111',
      }),
      { mode: 0o600 },
    );
  }

  let repository: ProjectRepository;
  if (readOnly) {
    const initRepo = await createLeasedTestProjectRepository(dataRoot);
    await initRepo.ensureInitialized();
    await releaseLeasedTestProjectRepository(initRepo);
    repository = new ProjectRepository(path.join(dataRoot, 'projects-v1'), undefined, { accessMode: 'read-only' });
  } else {
    repository = await createLeasedTestProjectRepository(dataRoot);
  }

  const { restoreQuarantineMarker: _ignored, ...serverOptions } = options;
  const app = await createAppServer({
    dataRoot,
    projectRepository: repository,
    ...serverOptions,
  });

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  const token = String(app.locals.localApiToken);

  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (!readOnly) {
      await releaseLeasedTestProjectRepository(repository).catch(() => undefined);
    }
    await rm(dataRoot, { recursive: true, force: true });
  });

  return { app, origin, token };
}

test('plain GET /api/health succeeds unauthenticated in write, read-only, and restore-quarantine modes without probing', async (t) => {
  const writeServer = await startHealthTestServer(t, { automaticLocal: true });
  const writeRes = await fetch(`${writeServer.origin}/api/health`);
  assert.equal(writeRes.status, 200);
  const writeBody = await writeRes.json() as { status: string; nativeBridge: { probed: boolean } };
  assert.equal(writeBody.status, 'ok');
  assert.equal(writeBody.nativeBridge.probed, false);
  assert.equal(hasCachedLiveBridgeProbe(writeServer.app), false);

  const readOnlyServer = await startHealthTestServer(t, { readOnly: true });
  const roRes = await fetch(`${readOnlyServer.origin}/api/health`);
  assert.equal(roRes.status, 200);
  const roBody = await roRes.json() as { status: string; nativeBridge: { probed: boolean } };
  assert.equal(roBody.status, 'ok');
  assert.equal(roBody.nativeBridge.probed, false);
  assert.equal(hasCachedLiveBridgeProbe(readOnlyServer.app), false);

  const quarantineServer = await startHealthTestServer(t, { readOnly: true, restoreQuarantineMarker: true });
  assert.equal(quarantineServer.app.locals.restoreQuarantine, true);
  const qRes = await fetch(`${quarantineServer.origin}/api/health`);
  assert.equal(qRes.status, 200);
  const qBody = await qRes.json() as { status: string; restoreQuarantine: boolean; nativeBridge: { probed: boolean } };
  assert.equal(qBody.status, 'ok');
  assert.equal(qBody.restoreQuarantine, true);
  assert.equal(qBody.nativeBridge.probed, false);
  assert.equal(hasCachedLiveBridgeProbe(quarantineServer.app), false);
});

test('GET /api/health?probeNative=1 fails closed without capability token, same-origin browser headers, or pairing in manual mode', async (t) => {
  const pairingSecret = 'health-probe-manual-pairing-secret-0123456789';
  const srv = await startHealthTestServer(t, {
    localMode: 'manual',
    pairingSecret,
  });

  // 1. Missing X-FolioWeave-Local-Token -> 401 LOCAL_API_TOKEN_REQUIRED
  for (const probePath of ['/api/health?probeNative=1', '/api/health/?probeNative=1', '/api/health?probeNative=0']) {
    const noTokenRes = await fetch(`${srv.origin}${probePath}`);
    assert.equal(noTokenRes.status, 401, `${probePath} without token must return 401`);
    assert.deepEqual(await noTokenRes.json(), { error: 'LOCAL_API_TOKEN_REQUIRED' });
    assert.equal(hasCachedLiveBridgeProbe(srv.app), false);
  }

  // 2. Invalid X-FolioWeave-Local-Token -> 401 LOCAL_API_TOKEN_REQUIRED
  const badTokenRes = await fetch(`${srv.origin}/api/health?probeNative=1`, {
    headers: {
      Origin: srv.origin,
      'Sec-Fetch-Site': 'same-origin',
      [LOCAL_API_TOKEN_HEADER]: 'invalid-token-value-with-sufficient-length-0000',
    },
  });
  assert.equal(badTokenRes.status, 401);
  assert.deepEqual(await badTokenRes.json(), { error: 'LOCAL_API_TOKEN_REQUIRED' });
  assert.equal(hasCachedLiveBridgeProbe(srv.app), false);

  // 3. Cross-origin request with valid token -> 403 SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED
  const crossOriginRes = await fetch(`${srv.origin}/api/health?probeNative=1`, {
    headers: {
      Origin: 'https://attacker.example',
      [LOCAL_API_TOKEN_HEADER]: srv.token,
    },
  });
  assert.equal(crossOriginRes.status, 403);
  assert.deepEqual(await crossOriginRes.json(), { error: 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED' });
  assert.equal(hasCachedLiveBridgeProbe(srv.app), false);

  // 4. Valid token without browser Origin header -> 403 LOCAL_NATIVE_BRIDGE_ORIGIN_REQUIRED
  const missingOriginRes = await fetch(`${srv.origin}/api/health?probeNative=1`, {
    headers: {
      [LOCAL_API_TOKEN_HEADER]: srv.token,
    },
  });
  assert.equal(missingOriginRes.status, 403);
  assert.deepEqual(await missingOriginRes.json(), { error: 'LOCAL_NATIVE_BRIDGE_ORIGIN_REQUIRED' });
  assert.equal(hasCachedLiveBridgeProbe(srv.app), false);

  // 5. Valid token + same-origin browser headers, but unpaired manual session -> 401 LOCAL_PAIRING_REQUIRED
  const unpairedRes = await fetch(`${srv.origin}/api/health?probeNative=1`, {
    headers: {
      Origin: srv.origin,
      'Sec-Fetch-Site': 'same-origin',
      [LOCAL_API_TOKEN_HEADER]: srv.token,
    },
  });
  assert.equal(unpairedRes.status, 401);
  assert.deepEqual(await unpairedRes.json(), { error: 'LOCAL_PAIRING_REQUIRED' });
  assert.equal(hasCachedLiveBridgeProbe(srv.app), false);

  // 6. Pair manual session, then authorized same-origin probe succeeds and populates probe cache
  const pairRes = await fetch(`${srv.origin}/api/local-identity/pair`, {
    method: 'POST',
    headers: {
      Origin: srv.origin,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
      [LOCAL_API_TOKEN_HEADER]: srv.token,
    },
    body: JSON.stringify({ pairingSecret }),
  });
  assert.equal(pairRes.status, 200);
  const sessionCookie = pairRes.headers.get('set-cookie')?.split(';', 1)[0];
  assert.ok(sessionCookie?.startsWith('folio_local_session='));

  const authorizedRes = await fetch(`${srv.origin}/api/health?probeNative=1`, {
    headers: {
      Origin: srv.origin,
      'Sec-Fetch-Site': 'same-origin',
      Cookie: sessionCookie!,
      [LOCAL_API_TOKEN_HEADER]: srv.token,
    },
  });
  assert.equal(authorizedRes.status, 200);
  const authorizedBody = await authorizedRes.json() as { status: string; nativeBridge: { probed: boolean } };
  assert.equal(authorizedBody.status, 'ok');
  assert.equal(authorizedBody.nativeBridge.probed, true);
  assert.equal(hasCachedLiveBridgeProbe(srv.app), true);
});

test('GET /api/health?probeNative=1 fails closed in read-only and restore-quarantine modes without probing', async (t) => {
  for (const restoreQuarantineMarker of [false, true]) {
    const srv = await startHealthTestServer(t, { readOnly: true, restoreQuarantineMarker });

    const unauthRes = await fetch(`${srv.origin}/api/health?probeNative=1`);
    assert.equal(unauthRes.status, 401);
    assert.deepEqual(await unauthRes.json(), { error: 'LOCAL_API_TOKEN_REQUIRED' });
    assert.equal(hasCachedLiveBridgeProbe(srv.app), false);

    const authRes = await fetch(`${srv.origin}/api/health?probeNative=1`, {
      headers: {
        Origin: srv.origin,
        'Sec-Fetch-Site': 'same-origin',
        [LOCAL_API_TOKEN_HEADER]: srv.token,
      },
    });
    assert.equal(authRes.status, 403);
    assert.deepEqual(await authRes.json(), { error: 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED' });
    assert.equal(hasCachedLiveBridgeProbe(srv.app), false);
  }
});

test('GET /api/health?probeNative=1 succeeds in automaticLocal write mode only with valid token and same-origin headers', async (t) => {
  const srv = await startHealthTestServer(t, { automaticLocal: true });

  const unauthRes = await fetch(`${srv.origin}/api/health?probeNative=1`);
  assert.equal(unauthRes.status, 401);
  assert.deepEqual(await unauthRes.json(), { error: 'LOCAL_API_TOKEN_REQUIRED' });
  assert.equal(hasCachedLiveBridgeProbe(srv.app), false);

  const noOriginRes = await fetch(`${srv.origin}/api/health?probeNative=1`, {
    headers: { [LOCAL_API_TOKEN_HEADER]: srv.token },
  });
  assert.equal(noOriginRes.status, 403);
  assert.deepEqual(await noOriginRes.json(), { error: 'LOCAL_NATIVE_BRIDGE_ORIGIN_REQUIRED' });
  assert.equal(hasCachedLiveBridgeProbe(srv.app), false);

  const okRes = await fetch(`${srv.origin}/api/health?probeNative=1`, {
    headers: {
      Origin: srv.origin,
      'Sec-Fetch-Site': 'same-origin',
      [LOCAL_API_TOKEN_HEADER]: srv.token,
    },
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json() as { status: string; nativeBridge: { probed: boolean } };
  assert.equal(okBody.status, 'ok');
  assert.equal(okBody.nativeBridge.probed, true);
  assert.equal(hasCachedLiveBridgeProbe(srv.app), true);
});
