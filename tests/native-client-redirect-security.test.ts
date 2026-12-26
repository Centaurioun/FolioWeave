import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { activateSyntheticPilot } from '../tools/native-inspector/activate-synthetic-pilot.ts';
import { postCoordinatorRequest, validateCoordinatorOrigin } from '../tools/native-inspector/execution-coordinator-client.ts';
import { prepareSyntheticPilot } from '../tools/native-inspector/prepare-synthetic-pilot.ts';
import { activationScopeDigest, HOST_CHANNEL_CAPABILITIES, targetScopeDigest, type HostChannelTicket } from '../packages/native-bridge/src/host-channel-protocol.ts';

const BASE_URL = 'http://127.0.0.1:3000';
const SECRET = 'synthetic-pairing-secret-for-redirect-tests';
const TOKEN = 'f'.repeat(64);
const REDIRECT_STATUSES = [301, 302, 303, 307, 308] as const;

function json(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return { status, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(value) };
}

async function listen(handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => void) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

async function close(server: Server) {
  server.close();
  await once(server, 'close');
}

test('real fetch client rejects redirects for project, fixture, snapshot, pairing and readiness requests', async (t) => {
  const observedDestinations: Array<{ host: string; path: string; headers: import('node:http').IncomingHttpHeaders; body: string }> = [];
  const destination = await listen((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      observedDestinations.push({ host: request.headers.host ?? '', path: request.url ?? '', headers: request.headers, body });
      response.writeHead(200, { 'content-type': 'application/json' }); response.end('{}');
    });
  });
  t.after(() => close(destination.server));

  const endpoints = [
    '/api/projects',
    '/api/projects/proj-synthetic-01/fixtures',
    '/api/projects/proj-synthetic-01',
    '/api/local-identity/pair',
    '/api/native-readiness',
  ] as const;
  for (const [index, endpoint] of endpoints.entries()) {
    for (const status of REDIRECT_STATUSES) {
      for (const crossOrigin of [false, true]) {
        const { root, pilotRoot, dataRoot } = await workspace();
        let primaryOrigin = '';
        const primary = await listen((request, response) => {
          const url = request.url ?? '';
          const isTarget = url === endpoint;
          if (isTarget) {
            const location = crossOrigin ? `${destination.origin}/leak-${index}-${status}` : `${primaryOrigin}/leak-${index}-${status}`;
            response.writeHead(status, { Location: location }); response.end(); return;
          }
          const result = url === '/api/projects' ? json({ project: { projectId: 'proj-synthetic-01' } }, 201)
            : url.endsWith('/fixtures') ? json({ file: { fileId: 'file-synthetic-01' }, artifact: { artifactId: 'art_source_01', sha256: 'a'.repeat(64) } }, 201)
            : url === '/api/projects/proj-synthetic-01' ? json({ issuePlans: [{ planId: 'plan-synthetic-01', version: 1 }] })
            : url === '/api/local-identity/pair' ? json({ paired: true }, 200, { 'set-cookie': 'folio_local_session=synthetic-cookie; HttpOnly' })
            : json({ job: { jobId: 'job-synthetic-01' }, syntheticPilotEvidence: {} }, 201);
          response.writeHead(result.status, result.headers); response.end(result.body);
        });
        primaryOrigin = primary.origin;
        const fetchImpl: typeof fetch = (input, init) => {
          const inputUrl = new URL(String(input));
          assert.equal(inputUrl.origin, BASE_URL, 'client must validate and request only the exact configured destination');
          return fetch(`${primaryOrigin}${inputUrl.pathname}${inputUrl.search}`, init);
        };
        try {
          await assert.rejects(
            () => prepareSyntheticPilot({ baseUrl: BASE_URL, pairingSecret: SECRET, outputDir: path.join(pilotRoot, `redirect-${index}-${status}-${crossOrigin}`), workspaceRoot: root, dataRoot, fetchImpl }),
            (error: unknown) => {
              assert.ok(error instanceof Error);
              assert.equal(error.message.includes(SECRET), false);
              assert.equal(error.message.includes(TOKEN), false);
              assert.match(error.message, /refused|unknown|reconcile|stop|inspect|fetch failed/i);
              return true;
            },
          );
          assert.deepEqual(observedDestinations, [], `${endpoint} ${status} crossOrigin=${crossOrigin}: redirect destination must receive no request`);
        } finally {
          await close(primary.server);
          await rm(root, { recursive: true, force: true });
        }
      }
    }
  }
});

test('real fetch client preserves authorized loopback request headers and bodies with redirect rejection enabled', async (t) => {
  const requests: Array<{ path: string; headers: import('node:http').IncomingHttpHeaders; body: string }> = [];
  const server = await listen((request, response) => {
    let body = ''; request.setEncoding('utf8'); request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      requests.push({ path: request.url ?? '', headers: request.headers, body });
      const result = request.url === '/api/projects' ? json({ project: { projectId: 'proj-synthetic-01' } }, 201)
        : request.url?.endsWith('/fixtures') ? json({ file: { fileId: 'file-synthetic-01' }, artifact: { artifactId: 'art_source_01', sha256: 'a'.repeat(64) } }, 201)
        : request.url === '/api/projects/proj-synthetic-01' ? json({ issuePlans: [{ planId: 'plan-synthetic-01', version: 1 }] })
        : request.url === '/api/local-identity/pair' ? json({ paired: true }, 200, { 'set-cookie': 'folio_local_session=synthetic-cookie; HttpOnly' })
        : json({ job: { jobId: 'job-synthetic-01' }, syntheticPilotEvidence: evidence() }, 201);
      response.writeHead(result.status, result.headers); response.end(result.body);
    });
  });
  t.after(() => close(server.server));
  const { root, pilotRoot, dataRoot } = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const fetchImpl: typeof fetch = (input, init) => {
    const url = new URL(String(input)); assert.equal(url.origin, BASE_URL);
    return fetch(`${server.origin}${url.pathname}${url.search}`, init);
  };
  const result = await prepareSyntheticPilot({ baseUrl: BASE_URL, pairingSecret: SECRET, outputDir: path.join(pilotRoot, 'authorized'), workspaceRoot: root, dataRoot, fetchImpl });
  assert.equal(result.readinessJobId, 'job-synthetic-01');
  assert.deepEqual(requests.map((request) => request.path), [
    '/api/projects', '/api/projects/proj-synthetic-01/fixtures', '/api/projects/proj-synthetic-01', '/api/local-identity/pair', '/api/native-readiness',
  ]);
  for (const request of requests) {
    assert.equal(request.headers.origin, BASE_URL);
    assert.equal(request.headers['x-folioweave-local-token'], TOKEN);
  }
  assert.equal(JSON.parse(requests[3]!.body).pairingSecret, SECRET);
  assert.equal(requests[4]!.headers.cookie, 'folio_local_session=synthetic-cookie');
  assert.equal(JSON.parse(requests[4]!.body).idempotencyKey.startsWith('pilot-readiness-'), true);
});

test('real activation client rejects same-origin and cross-origin redirects without forwarding session material', async (t) => {
  const observed: Array<{ headers: import('node:http').IncomingHttpHeaders; body: string }> = [];
  const destination = await listen((request, response) => {
    let body = ''; request.setEncoding('utf8'); request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => { observed.push({ headers: request.headers, body }); response.writeHead(200); response.end('{}'); });
  });
  t.after(() => close(destination.server));
  for (const status of REDIRECT_STATUSES) for (const crossOrigin of [false, true]) {
    const { root, pilotRoot, dataRoot } = await workspace();
    const evidencePath = path.join(pilotRoot, 'evidence.json');
    await writeFile(evidencePath, JSON.stringify(evidence()), { mode: 0o600, flag: 'wx' });
    let primaryOrigin = '';
    const primary = await listen((request, response) => {
      if (request.url === '/api/local-identity/pair') {
        response.writeHead(200, { 'set-cookie': 'folio_local_session=synthetic-session; HttpOnly' }); response.end('{"paired":true}'); return;
      }
      const location = crossOrigin ? `${destination.origin}/activation-leak-${status}` : `${primaryOrigin}/activation-leak-${status}`;
      response.writeHead(status, { Location: location }); response.end();
    });
    primaryOrigin = primary.origin;
    const fetchImpl: typeof fetch = (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, BASE_URL);
      return fetch(`${primaryOrigin}${url.pathname}${url.search}`, init);
    };
    try {
      await assert.rejects(() => activateSyntheticPilot({
        baseUrl: BASE_URL, evidencePath, ticketPath: path.join(pilotRoot, 'ticket', `ticket-${status}-${crossOrigin}.json`),
        expectedHostVersion: '21.6.0.57', expectedUxpVersion: '8.0.0', confirmation: 'I_AUTHORIZE_ONE_READ_ONLY_REPORT',
        pairingSecret: SECRET, workspaceRoot: root, dataRoot, fetchImpl,
      }), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message.includes(SECRET), false);
        assert.equal(error.message.includes(TOKEN), false);
        assert.equal(error.message.includes('synthetic-session'), false);
        assert.match(error.message, /unknown|reconcil|refused/i);
        return true;
      });
      assert.deepEqual(observed, [], `activation ${status} crossOrigin=${crossOrigin}: destination must receive no request`);
    } finally { await close(primary.server); await rm(root, { recursive: true, force: true }); }
  }
});

test('real activation client rejects redirects from its own pairing request for every redirect status', async (t) => {
  const observed: Array<{ path: string; headers: import('node:http').IncomingHttpHeaders; body: string }> = [];
  const destination = await listen((request, response) => {
    let body = ''; request.setEncoding('utf8'); request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => { observed.push({ path: request.url ?? '', headers: request.headers, body }); response.writeHead(200); response.end('{}'); });
  });
  t.after(() => close(destination.server));
  for (const status of REDIRECT_STATUSES) for (const crossOrigin of [false, true]) {
    const { root, pilotRoot, dataRoot } = await workspace();
    const evidencePath = path.join(pilotRoot, 'evidence.json');
    await writeFile(evidencePath, JSON.stringify(evidence()), { mode: 0o600, flag: 'wx' });
    let primaryOrigin = '';
    let activationRequests = 0;
    const primary = await listen((request, response) => {
      if (request.url === '/api/local-identity/pair') {
        const location = crossOrigin ? `${destination.origin}/pair-leak-${status}` : `${primaryOrigin}/pair-leak-${status}`;
        response.writeHead(status, { Location: location }); response.end(); return;
      }
      if (request.url === '/api/native-channel/pilot-activation') activationRequests += 1;
      response.writeHead(500); response.end('{}');
    });
    primaryOrigin = primary.origin;
    const fetchImpl: typeof fetch = (input, init) => {
      const url = new URL(String(input)); assert.equal(url.origin, BASE_URL);
      return fetch(`${primaryOrigin}${url.pathname}${url.search}`, init);
    };
    try {
      await assert.rejects(() => activateSyntheticPilot({
        baseUrl: BASE_URL, evidencePath, ticketPath: path.join(pilotRoot, 'ticket', `pair-${status}-${crossOrigin}.json`),
        expectedHostVersion: '21.6.0.57', expectedUxpVersion: '8.0.0', confirmation: 'I_AUTHORIZE_ONE_READ_ONLY_REPORT',
        pairingSecret: SECRET, workspaceRoot: root, dataRoot, fetchImpl,
      }), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message.includes(SECRET), false);
        assert.equal(error.message.includes(TOKEN), false);
        assert.match(error.message, /pairing was refused|fetch failed/i);
        return true;
      });
      assert.equal(activationRequests, 0, `activation must stop after pairing ${status} redirect`);
      assert.deepEqual(observed, [], `pairing ${status} crossOrigin=${crossOrigin}: redirect destination must receive no request`);
    } finally { await close(primary.server); await rm(root, { recursive: true, force: true }); }
  }
});

test('real activation client preserves authorized pairing and activation requests and writes the scoped ticket', async (t) => {
  const requests: Array<{ path: string; headers: import('node:http').IncomingHttpHeaders; body: string }> = [];
  const target = {
    projectId: 'proj-synthetic-01', fileId: 'file-synthetic-01', sourceArtifactId: 'art_source_01', sourceSha256: 'a'.repeat(64),
    derivativeArtifactId: 'art_00000000-0000-4000-8000-000000000001', derivativeSha256: 'a'.repeat(64), jobId: 'job-synthetic-01',
    issuePlanId: 'plan-synthetic-01', issuePlanVersion: 1, issuePlanDigest: 'b'.repeat(64), materializationId: 'mat-synthetic-01', expectedPath: '/tmp/folioweave/one.idml',
  };
  const pluginSha256 = createHash('sha256').update(readFileSync(path.join(process.cwd(), 'tools/native-inspector/channel-candidate/main.js'))).digest('hex');
  const ticket: HostChannelTicket = {
    protocolVersion: 'folio-native-host-channel-v1', sessionId: '0123456789abcdef0123456789abcdef', requestId: '11111111-1111-4111-8111-111111111111',
    nonce: '2'.repeat(64), credential: 'A'.repeat(43), issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 45_000).toISOString(),
    targetScopeDigest: targetScopeDigest(target), expectedHostVersion: '21.6.0.57', expectedUxpVersion: '8.0.0', pluginSha256,
    capabilities: [...HOST_CHANNEL_CAPABILITIES] as HostChannelTicket['capabilities'], target, activationScopeDigest: '',
  };
  ticket.activationScopeDigest = activationScopeDigest(ticket);
  const server = await listen((request, response) => {
    let body = ''; request.setEncoding('utf8'); request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      requests.push({ path: request.url ?? '', headers: request.headers, body });
      const result = request.url === '/api/local-identity/pair'
        ? json({ paired: true }, 200, { 'set-cookie': 'folio_local_session=synthetic-session; HttpOnly; SameSite=Strict' })
        : json({ ticket, expiresAt: ticket.expiresAt }, 201);
      response.writeHead(result.status, result.headers); response.end(result.body);
    });
  });
  t.after(() => close(server.server));
  const { root, pilotRoot, dataRoot } = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const evidencePath = path.join(pilotRoot, 'evidence.json');
  const ticketPath = path.join(pilotRoot, 'successful-activation', 'ticket.json');
  await writeFile(evidencePath, JSON.stringify(evidence()), { mode: 0o600, flag: 'wx' });
  const fetchImpl: typeof fetch = (input, init) => {
    const url = new URL(String(input)); assert.equal(url.origin, BASE_URL);
    return fetch(`${server.origin}${url.pathname}${url.search}`, init);
  };
  const result = await activateSyntheticPilot({
    baseUrl: BASE_URL, evidencePath, ticketPath, expectedHostVersion: '21.6.0.57', expectedUxpVersion: '8.0.0',
    confirmation: 'I_AUTHORIZE_ONE_READ_ONLY_REPORT', pairingSecret: SECRET, workspaceRoot: root, dataRoot, fetchImpl,
  });
  assert.deepEqual(requests.map((request) => request.path), ['/api/local-identity/pair', '/api/native-channel/pilot-activation']);
  for (const request of requests) {
    assert.equal(request.headers.origin, BASE_URL);
    assert.equal(request.headers['x-folioweave-local-token'], TOKEN);
  }
  assert.deepEqual(JSON.parse(requests[0]!.body), { pairingSecret: SECRET });
  assert.equal(requests[0]!.headers.cookie, undefined);
  assert.equal(requests[1]!.headers.cookie, 'folio_local_session=synthetic-session');
  assert.equal(requests[1]!.body.includes(SECRET), false);
  assert.deepEqual(JSON.parse(requests[1]!.body), {
    jobId: 'job-synthetic-01', expectedHostVersion: '21.6.0.57', expectedUxpVersion: '8.0.0', confirmReadOnly: true,
  });
  assert.equal(result.jobId, 'job-synthetic-01');
  assert.equal(result.ticketPath, ticketPath);
  assert.deepEqual(JSON.parse(await (await import('node:fs/promises')).readFile(ticketPath, 'utf8')), ticket);
});

test('direct node:http coordinator remains non-following and restricted to numeric loopback', async (t) => {
  const destinations: string[] = [];
  const destination = await listen((request, response) => { destinations.push(request.url ?? ''); response.writeHead(200); response.end('{}'); });
  t.after(() => close(destination.server));
  const primary = await listen((_request, response) => { response.writeHead(302, { Location: `${destination.origin}/must-not-follow` }); response.end(); });
  t.after(() => close(primary.server));
  const origin = primary.origin;
  const { root, dataRoot } = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(validateCoordinatorOrigin(origin), Number(new URL(origin).port));
  for (const invalid of ['http://localhost:3000', 'http://127.0.0.1:3000/path', 'https://127.0.0.1:3000', 'http://127.0.0.2:3000']) {
    assert.throws(() => validateCoordinatorOrigin(invalid), /127\.0\.0\.1/);
  }
  await assert.rejects(() => postCoordinatorRequest(origin, 'status', `folio_local_session=${'x'.repeat(24)}`, { runId: 'synthetic-run' }, dataRoot), /HTTP 302/);
  assert.deepEqual(destinations, []);
});

function evidence() {
  return {
    classification: 'synthetic-structural-idml-not-native-validated', project: { projectId: 'proj-synthetic-01' },
    source: { fileId: 'file-synthetic-01', artifactId: 'art_source_01', sha256: 'a'.repeat(64), sizeBytes: 512 },
    issuePlan: { planId: 'plan-synthetic-01', version: 1, digest: 'b'.repeat(64) }, readinessJobId: 'job-synthetic-01',
    derivative: { artifactId: 'art_00000000-0000-4000-8000-000000000001', sha256: 'a'.repeat(64), sizeBytes: 512 },
    materialization: { materializationId: 'mat-synthetic-01', path: '/tmp/folioweave/one.idml', linkCount: 1 },
    worker: { phase: 'worker-exited', hostContacted: false, exitCode: 0, responseDigest: 'c'.repeat(64) },
  };
}

async function workspace() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-redirect-test-'));
  const pilotRoot = path.join(root, '.local', 'artifacts', 'g1-live-pilot');
  const dataRoot = path.join(root, 'data');
  await mkdir(pilotRoot, { recursive: true, mode: 0o700 });
  await mkdir(dataRoot, { recursive: true, mode: 0o700 });
  await writeFile(path.join(dataRoot, 'local-api-token'), `${TOKEN}\n`, { mode: 0o600, flag: 'wx' });
  return { root, pilotRoot, dataRoot };
}
