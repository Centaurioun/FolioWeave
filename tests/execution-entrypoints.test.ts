import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import express from 'express';
import { createAppServer } from '../server.ts';
import { LocalPairing } from '../src/server/local-pairing.ts';
import { registerExecutionAuthorityRoutes } from '../src/server/execution-authority-routes.ts';
import { captureRawBodyText } from '../src/server/strict-json-preflight.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import { ExecutionCoordinator } from '../src/server/execution-coordinator.ts';
import { provisionExecutionAuthority } from '../tools/native-inspector/provision-execution-authority.ts';
import { callExecutionAuthority, ExecutionAuthorityClientError } from '../src/lib/execution-authority-client.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';

function temporaryRoot(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fw-entrypoints-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const tokensByBase = new Map<string, string>();

async function serve(t: test.TestContext, app: express.Express) {
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  if (typeof app.locals.localApiToken === 'string') {
    tokensByBase.set(base, app.locals.localApiToken);
    t.after(() => tokensByBase.delete(base));
  }
  return base;
}

function tokenHeaders(base: string): Record<string, string> {
  const token = tokensByBase.get(base);
  return token ? { 'X-FolioWeave-Local-Token': token } : {};
}

function post(base: string, route: string, body: unknown, cookie?: string) {
  return fetch(`${base}/api/operations/execution-authority/${route}`, {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...tokenHeaders(base), ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });
}

test('supported application reports unprovisioned authority only to an authenticated operator', async t => {
  const root = temporaryRoot(t);
  const secret = 'synthetic-entrypoint-pairing-secret-32';
  const authorityRoot = join(root, 'not-provisioned');
  const dataRoot = join(root, 'data');
  const projectRepository = await createLeasedTestProjectRepository(dataRoot);
  await projectRepository.ensureInitialized();
  const app = await createAppServer({ dataRoot, projectRepository, executionAuthorityRoot: authorityRoot, pairingSecret: secret });
  const base = await serve(t, app);
  assert.equal((await post(base, 'status', { runId: 'synthetic-run' })).status, 401);
  const pairing = await fetch(`${base}/api/local-identity/pair`, {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...tokenHeaders(base) }, body: JSON.stringify({ pairingSecret: secret }),
  });
  assert.equal(pairing.status, 200);
  const cookie = pairing.headers.get('set-cookie')!.split(';', 1)[0]!;
  const response = await post(base, 'status', { runId: 'synthetic-run' }, cookie);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json() as { error: string; action: string };
  assert.equal(body.error, 'execution_authority_not_provisioned');
  assert.match(body.action, /provision-execution-authority\.ts/);
  assert.equal(existsSync(authorityRoot), false);
  const legacy = await fetch(`${base}/api/operations/admit`, {
    method: 'POST', headers: { Origin: base, Cookie: cookie, 'Content-Type': 'application/json', ...tokenHeaders(base) },
    body: JSON.stringify({ nativePublish: true }),
  });
  assert.equal(legacy.status, 409);
  assert.equal((await legacy.json() as { error: string }).error, 'EXECUTION_AUTHORITY_REQUIRED');
  const project = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...tokenHeaders(base) },
    body: JSON.stringify({ name: 'Synthetic entrypoint', publicationTitle: 'Synthetic review' }),
  });
  assert.equal(project.status, 201);
  const { project: { projectId } } = await project.json() as { project: { projectId: string } };
  for (const fixtureKey of ['minimal-valid.idml', 'plain-article.docx']) {
    const imported = await fetch(`${base}/api/projects/${projectId}/fixtures`, {
      method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...tokenHeaders(base) }, body: JSON.stringify({ fixtureKey }),
    });
    assert.equal(imported.status, 201, await imported.clone().text());
  }
  assert.equal(existsSync(authorityRoot), false);
});

test('legacy command refuses before loading key files or opening caller paths', t => {
  const root = temporaryRoot(t);
  const command = 'tools/native-inspector/run-native-publishing-engine.ts';
  const env = { ...process.env, FOLIOWEAVE_APPROVAL_HMAC_KEY: '',
    FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE: join(root, 'missing-key') };
  const run = (args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', command, ...args], { env, encoding: 'utf8' });
  const help = run(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /authenticated.*execution-authority/);
  const refused = run(['--approval', join(root, 'missing-approval'), '--data-root', join(root, 'missing-store')]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /EXECUTION_AUTHORITY_REQUIRED/);
  assert.doesNotMatch(refused.stderr, /ENOENT|missing-key|missing-approval|missing-store/);
  assert.equal(existsSync(join(root, 'missing-store')), false);
});

test('same-origin coordinator client surfaces provisioning diagnostics without retrying', async t => {
  const calls = t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(url, '/api/operations/execution-authority/execute');
    assert.equal(init?.credentials, 'same-origin');
    assert.equal(init?.cache, 'no-store');
    assert.deepEqual(JSON.parse(String(init?.body)), { runId: 'run', admissionId: 'admission' });
    return new Response(JSON.stringify({ error: 'execution_authority_not_provisioned', action: 'Provision offline.' }), { status: 503 });
  });
  await assert.rejects(callExecutionAuthority('execute', { runId: 'run', admissionId: 'admission' }),
    (error: unknown) => error instanceof ExecutionAuthorityClientError && error.status === 503 && error.action === 'Provision offline.');
  assert.equal(calls.mock.callCount(), 1);
});

test('provisioned authenticated routes complete a synthetic coordinated lifecycle without a request runner', async t => {
  const root = temporaryRoot(t);
  provisionExecutionAuthority(['--data-root', root, '--confirm-initialize-execution-authority']);
  const pairing = new LocalPairing('synthetic-route-pairing-secret-32');
  const paired = pairing.pair('synthetic-route-pairing-secret-32')!;
  const cookie = `folio_local_session=${encodeURIComponent(paired.sessionToken)}`;
  let calls = 0;
  const app = express();
  app.use(express.json({ verify: captureRawBodyText }));
  registerExecutionAuthorityRoutes(app, {
    authenticate: req => pairing.authenticate(req.get('cookie')?.split('=', 2)[1] ?? '')?.actorId ?? null,
    resolveScope: async input => {
      assert.deepEqual(input, { fixture: 'synthetic' });
      return { productionRunId: 'synthetic-entrypoint-run', fixture: 'synthetic' };
    },
    openAuthority: () => openExecutionAuthority({ dataRoot: root }),
    execute: (authority, input) => new ExecutionCoordinator(authority, execution => {
      calls++;
      const admission = authority.getAdmission(execution.runId, execution.actorId, execution.admissionId);
      const binding = { jobId: admission.jobId, hostLockId: 'synthetic-lock', runDir: '/tmp/fw-synthetic-entrypoint' };
      execution.prepareHostLock(binding);
      execution.commitDispatchIntent(binding);
      return 'succeeded';
    }).execute(input),
  });
  const base = await serve(t, app);
  const send = (route: string, body: unknown) => post(base, route, body, cookie);
  const created = await send('create-run', { scopeRequest: { fixture: 'synthetic' } });
  assert.equal(created.status, 200);
  const { runId } = await created.json() as { runId: string };
  const approved = await send('issue-approval', { runId, expiresInSeconds: 60 });
  assert.equal(approved.status, 200);
  const { approvalId } = await approved.json() as { approvalId: string };
  const request = { runId, approvalId, idempotencyKey: 'synthetic-entrypoint-key' };
  const admitted = await send('admit', request);
  assert.equal(admitted.status, 200);
  const admission = await admitted.json() as { admissionId: string };
  assert.deepEqual(await (await send('admit', request)).json(), admission);
  const execution = { runId, admissionId: admission.admissionId };
  assert.equal((await send('execute', { ...execution, runner: 'caller-controlled' })).status, 400);
  assert.equal(calls, 0);
  const result = await send('execute', execution);
  assert.equal(result.status, 200, await result.clone().text());
  assert.equal((await result.json() as { outcome: string }).outcome, 'succeeded');
  assert.equal(calls, 1);
  assert.equal((await send('execute', execution)).status, 409);
  assert.equal(calls, 1);
  const status = await send('status', { runId });
  assert.equal((await status.json() as { state: string }).state, 'succeeded');
});

test('authority storage diagnostics are non-mutating and distinguish absence from broken provisioning',async t=>{
  const {inspectAuthorityStorage}=await import('../src/server/execution-authority-files.ts');
  const {mkdirSync,chmodSync,renameSync,symlinkSync,readdirSync}=await import('node:fs');
  const dir=temporaryRoot(t);
  const root=join(dir,'authority');
  assert.equal(inspectAuthorityStorage(root),'absent');
  assert.equal(existsSync(root),false);
  mkdirSync(root,{mode:0o700});
  assert.equal(inspectAuthorityStorage(root),'unsafe-or-incomplete');
  assert.deepEqual(readdirSync(root),[]);
  provisionExecutionAuthority(['--data-root',root,'--confirm-initialize-execution-authority']);
  const original=readdirSync(root);
  assert.equal(inspectAuthorityStorage(root),'present');
  assert.deepEqual(readdirSync(root),original);
  const receipts=join(root,'recovery-receipts');
  chmodSync(receipts,0o755);
  assert.equal(inspectAuthorityStorage(root),'unsafe-or-incomplete');
  chmodSync(receipts,0o700);
  renameSync(receipts,join(root,'other'));
  symlinkSync(join(root,'other'),receipts);
  assert.equal(inspectAuthorityStorage(root),'unsafe-or-incomplete');
  const bad=join(dir,'dangling');
  symlinkSync(join(dir,'missing'),bad);
  assert.equal(inspectAuthorityStorage(bad),'unsafe-or-incomplete');
});
