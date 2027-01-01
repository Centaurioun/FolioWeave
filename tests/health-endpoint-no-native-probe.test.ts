import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  hasCachedLiveBridgeProbe,
  recordLiveBridgeStatus,
} from '../packages/native-bridge/src/live-bridge-status.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { createApplicationBackup, restoreApplicationBackup } from '../src/server/local-backup.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import { createAppServer, listenLocalOnly } from '../server.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';

interface HealthResponseBody {
  status: string;
  restoreQuarantine: boolean;
  nativeMutationEnabled: boolean;
  nativeBridge: {
    probed: boolean;
    connected: boolean;
    probedAt: string | null;
    selectedAppName: string | null;
  };
  renderers: Array<{ id: string; connected: boolean }>;
}

test('GET /api/health?probeNative=1 ignores active probing in unauthenticated manual mode and leaves probe cache untouched', async (t) => {
  const dataRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-health-unauth-')));
  const repository = await createLeasedTestProjectRepository(dataRoot);
  const app = await createAppServer({
    dataRoot,
    projectRepository: repository,
    automaticLocal: false,
  });
  const httpServer = createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

  t.after(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await releaseLeasedTestProjectRepository(repository);
    await rm(dataRoot, { recursive: true, force: true });
  });

  assert.equal(hasCachedLiveBridgeProbe(app), false);

  const res = await fetch(`${baseUrl}/api/health?probeNative=1`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as HealthResponseBody;
  assert.equal(body.status, 'ok');
  assert.equal(body.nativeMutationEnabled, false);
  assert.equal(body.nativeBridge.probed, false);
  assert.equal(body.nativeBridge.probedAt, null);
  assert.equal(body.renderers[1]?.connected, false);
  assert.equal(
    hasCachedLiveBridgeProbe(app),
    false,
    'unauthenticated GET /api/health?probeNative=1 must not populate probeCacheByContext',
  );
});

test('GET /api/health?probeNative=1 stays passive for authenticated requests and preserves existing cached probe snapshots', async (t) => {
  const dataRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-health-auth-')));
  const repository = await createLeasedTestProjectRepository(dataRoot);
  const app = await createAppServer({
    dataRoot,
    projectRepository: repository,
    automaticLocal: true,
  });
  const httpServer = createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  const host = new URL(baseUrl).host;
  const token = String(app.locals.localApiToken);

  t.after(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await releaseLeasedTestProjectRepository(repository);
    await rm(dataRoot, { recursive: true, force: true });
  });

  assert.equal(hasCachedLiveBridgeProbe(app), false);

  const authRes = await fetch(`${baseUrl}/api/health?probeNative=1`, {
    headers: {
      Host: host,
      Origin: baseUrl,
      'X-FolioWeave-Local-Token': token,
    },
  });
  assert.equal(authRes.status, 200);
  const authBody = (await authRes.json()) as HealthResponseBody;
  assert.equal(authBody.nativeBridge.probed, false);
  assert.equal(authBody.nativeBridge.probedAt, null);
  assert.equal(
    hasCachedLiveBridgeProbe(app),
    false,
    'authenticated GET /api/health?probeNative=1 must not populate probeCacheByContext',
  );

  // Pre-seed a cached snapshot and ensure GET /api/health?probeNative=1 returns it without overwriting it
  const seededProbedAt = '2026-01-02T03:04:05.000Z';
  recordLiveBridgeStatus(app, {
    probed: true,
    connected: true,
    busy: false,
    selectedAppName: 'Adobe InDesign 2027',
    bundleVersion: '22.0.1.10',
    installations: [],
    hostName: 'Adobe InDesign 2027',
    hostVersion: '22.0.1.10',
    openDocumentCount: 0,
    modalState: false,
    probedAt: seededProbedAt,
    reason: 'Cached snapshot',
  });

  const cachedRes = await fetch(`${baseUrl}/api/health?probeNative=1`, {
    headers: {
      Host: host,
      Origin: baseUrl,
      'X-FolioWeave-Local-Token': token,
    },
  });
  assert.equal(cachedRes.status, 200);
  const cachedBody = (await cachedRes.json()) as HealthResponseBody;
  assert.equal(cachedBody.nativeBridge.probed, true);
  assert.equal(cachedBody.nativeBridge.probedAt, seededProbedAt);
  assert.equal(cachedBody.nativeBridge.selectedAppName, 'Adobe InDesign 2027');
  assert.equal(cachedBody.nativeMutationEnabled, true);
});

test('GET /api/health?probeNative=1 stays passive in read-only and restore-quarantine modes while POST probe stays blocked', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-health-ro-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  // Plain read-only mode
  const plainDataRoot = path.join(root, 'plain-ro');
  await mkdir(plainDataRoot, { mode: 0o700 });
  const initRepo = await createLeasedTestProjectRepository(plainDataRoot);
  await initRepo.ensureInitialized();
  await releaseLeasedTestProjectRepository(initRepo);

  const plainRoRepo = new ProjectRepository(path.join(plainDataRoot, 'projects-v1'), undefined, { accessMode: 'read-only' });
  const plainRoToken = 'r'.repeat(43);
  const plainRoApp = await createAppServer({
    dataRoot: plainDataRoot,
    projectRepository: plainRoRepo,
    readOnly: true,
    localApiToken: plainRoToken,
  });
  const plainRoServer = listenLocalOnly(plainRoApp, 0);
  await new Promise<void>((resolve) => plainRoServer.once('listening', resolve));
  const plainRoBase = `http://127.0.0.1:${(plainRoServer.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>((resolve) => plainRoServer.close(() => resolve())));

  assert.equal(hasCachedLiveBridgeProbe(plainRoApp), false);
  const plainRoRes = await fetch(`${plainRoBase}/api/health?probeNative=1`);
  assert.equal(plainRoRes.status, 200);
  const plainRoBody = (await plainRoRes.json()) as HealthResponseBody;
  assert.equal(plainRoBody.nativeMutationEnabled, false);
  assert.equal(plainRoBody.nativeBridge.probed, false);
  assert.equal(plainRoBody.nativeBridge.probedAt, null);
  assert.equal(hasCachedLiveBridgeProbe(plainRoApp), false);

  const plainRoPostProbe = await fetch(`${plainRoBase}/api/operations/native-bridge/probe`, {
    method: 'POST',
    headers: {
      Host: new URL(plainRoBase).host,
      Origin: plainRoBase,
      'Sec-Fetch-Site': 'same-origin',
      'X-FolioWeave-Local-Token': plainRoToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ allowLaunch: false }),
  });
  assert.equal(plainRoPostProbe.status, 403);
  assert.equal(hasCachedLiveBridgeProbe(plainRoApp), false);

  // Restore-quarantine read-only mode
  const srcRoot = path.join(root, 'src-data');
  await mkdir(srcRoot, { mode: 0o700 });
  const srcRepo = await createLeasedTestProjectRepository(srcRoot);
  await srcRepo.ensureInitialized();
  await releaseLeasedTestProjectRepository(srcRepo);
  const artifacts = new LocalArtifactStore(path.join(srcRoot, 'artifacts-v1'));
  await artifacts.load();
  const jobs = new NativeJobStore(path.join(srcRoot, 'native-jobs-v1'));
  await jobs.load();

  const bundleDir = path.join(root, 'bundle');
  await createApplicationBackup(srcRoot, bundleDir);
  const restoredRoot = path.join(root, 'restored-data');
  await restoreApplicationBackup(bundleDir, restoredRoot);

  const quarantineRepo = new ProjectRepository(path.join(restoredRoot, 'projects-v1'), undefined, { accessMode: 'read-only' });
  const quarantineToken = 'q'.repeat(43);
  const quarantineApp = await createAppServer({
    dataRoot: restoredRoot,
    projectRepository: quarantineRepo,
    readOnly: true,
    localApiToken: quarantineToken,
  });
  assert.equal(quarantineApp.locals.restoreQuarantine, true);
  const quarantineServer = listenLocalOnly(quarantineApp, 0);
  await new Promise<void>((resolve) => quarantineServer.once('listening', resolve));
  const quarantineBase = `http://127.0.0.1:${(quarantineServer.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>((resolve) => quarantineServer.close(() => resolve())));

  assert.equal(hasCachedLiveBridgeProbe(quarantineApp), false);
  const quarantineRes = await fetch(`${quarantineBase}/api/health?probeNative=1`, {
    headers: { 'X-FolioWeave-Local-Token': quarantineToken },
  });
  assert.equal(quarantineRes.status, 200);
  const quarantineBody = (await quarantineRes.json()) as HealthResponseBody;
  assert.equal(quarantineBody.restoreQuarantine, true);
  assert.equal(quarantineBody.nativeMutationEnabled, false);
  assert.equal(quarantineBody.nativeBridge.probed, false);
  assert.equal(quarantineBody.nativeBridge.probedAt, null);
  assert.equal(hasCachedLiveBridgeProbe(quarantineApp), false);
});

test('POST /api/operations/native-bridge/probe remains the privileged active probing entrypoint', async (t) => {
  const dataRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-probe-post-')));
  const repository = await createLeasedTestProjectRepository(dataRoot);
  const app = await createAppServer({
    dataRoot,
    projectRepository: repository,
    automaticLocal: true,
  });
  const httpServer = createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  const host = new URL(baseUrl).host;
  const token = String(app.locals.localApiToken);

  t.after(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await releaseLeasedTestProjectRepository(repository);
    await rm(dataRoot, { recursive: true, force: true });
  });

  // Missing capability token is rejected by server security middleware
  const noTokenRes = await fetch(`${baseUrl}/api/operations/native-bridge/probe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ allowLaunch: false }),
  });
  assert.equal(noTokenRes.status, 403);
  assert.equal(hasCachedLiveBridgeProbe(app), false);

  // Cross-origin request is rejected even with token
  const badOriginRes = await fetch(`${baseUrl}/api/operations/native-bridge/probe`, {
    method: 'POST',
    headers: {
      Host: host,
      Origin: 'http://evil.example',
      'X-FolioWeave-Local-Token': token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ allowLaunch: false }),
  });
  assert.equal(badOriginRes.status, 403);
  assert.equal(hasCachedLiveBridgeProbe(app), false);

  // Authorized same-origin loopback request executes active probe and populates cache
  const okRes = await fetch(`${baseUrl}/api/operations/native-bridge/probe`, {
    method: 'POST',
    headers: {
      Host: host,
      Origin: baseUrl,
      'Sec-Fetch-Site': 'same-origin',
      'X-FolioWeave-Local-Token': token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ allowLaunch: false }),
  });
  assert.equal(okRes.status, 200);
  const okBody = (await okRes.json()) as { ok: boolean; probe: { probed: boolean; probedAt: string | null } };
  assert.equal(okBody.ok, true);
  assert.equal(okBody.probe.probed, true);
  assert.ok(typeof okBody.probe.probedAt === 'string' && okBody.probe.probedAt.length > 0);
  assert.equal(hasCachedLiveBridgeProbe(app), true);
});
