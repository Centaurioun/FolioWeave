import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import test from 'node:test';
import { createAppServer } from '../server.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';

const SECRET = 'stage-zero-discovery-local-pairing-secret-123456';
const tokensByOrigin = new Map<string, string>();
async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const a = server.address(); assert.ok(a && typeof a !== 'string');
  const base = `http://127.0.0.1:${a.port}`;
  tokensByOrigin.set(base, String(app.locals.localApiToken));
  return { server, base };
}
async function request(url: string, method: string, headers: Record<string,string> = {}, body?: string) {
  const u = new URL(url);
  const token = u.pathname === '/api/native-discovery/report' ? undefined : tokensByOrigin.get(u.origin);
  return new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = httpRequest({ hostname: u.hostname, port: Number(u.port), path: u.pathname, method, headers: { ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}), ...(token ? { 'X-FolioWeave-Local-Token': token } : {}), ...headers } }, (res) => {
      const chunks: Buffer[] = []; res.on('data', (chunk: Buffer) => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    }); req.on('error', reject); if (body) req.write(body); req.end();
  });
}
async function fixture(t: import('node:test').TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-discovery-http-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const dataRoot = path.join(dir, 'data');
  const projectRepository = await createLeasedTestProjectRepository(dataRoot);
  const app = await createAppServer({ dataRoot, projectRepository, pairingSecret: SECRET, nativeDiscoveryEnabled: true });
  const f = await listen(app); t.after(() => { tokensByOrigin.delete(f.base); return new Promise<void>((resolve) => f.server.close(() => resolve())); }); return f;
}
async function ownerCookie(f: Awaited<ReturnType<typeof fixture>>) {
  const pair = await fetch(`${f.base}/api/local-identity/pair`, { method: 'POST', headers: { Origin: f.base, 'Content-Type': 'application/json', 'X-FolioWeave-Local-Token': tokensByOrigin.get(f.base) ?? '' }, body: JSON.stringify({ pairingSecret: SECRET }) });
  assert.equal(pair.status, 200); const cookie = pair.headers.get('set-cookie')!.split(';')[0]!;
  return cookie;
}
async function ownerTicket(f: Awaited<ReturnType<typeof fixture>>, cookie?: string) {
  const sessionCookie = cookie ?? await ownerCookie(f);
  const activation = await request(`${f.base}/api/native-discovery/activation`, 'POST', { Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000', 'Sec-Fetch-Site': 'same-origin', Cookie: sessionCookie, 'Content-Type': 'application/json' }, JSON.stringify({ expectedHostVersion: '21.0.0', expectedUxpVersion: '8.0.0', confirmZeroDocumentDiscovery: true }));
  assert.equal(activation.status, 201, activation.body); return (JSON.parse(activation.body) as { ticket: Record<string, any> }).ticket;
}
function report(ticket: Record<string, any>) { return JSON.stringify({ protocolVersion: ticket.protocolVersion, capability: ticket.capability,
  classification: 'uxp-transport-discovery-untrusted-v1', sessionId: ticket.sessionId, requestId: ticket.requestId, capturedAt: ticket.issuedAt,
  host: { name: 'InDesign', version: '21.0.0' }, uxpRuntimeVersion: '8.0.0', openDocumentCount: 0, transportOutcome: 'request-sent',
  evidenceLimits: ['Host and runtime values are untrusted claims.', 'Native document inspection was not performed.', 'Native proof is not available.'] }); }
test('fixed endpoint accepts one synthetic zero-document claim without CORS or proof promotion', async (t) => {
  const f = await fixture(t); const ticket = await ownerTicket(f); const endpoint = `${f.base}/api/native-discovery/report`;
  const first = await request(endpoint, 'POST', { Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', Authorization: `Bearer ${ticket.credential}` }, report(ticket));
  assert.equal(first.status, 200, first.body); assert.equal(first.headers['access-control-allow-origin'], undefined);
  const result = JSON.parse(first.body); assert.equal(result.transportObserved, true); assert.equal(result.nativeInspectionAvailable, false); assert.equal(result.nativeMutationEnabled, false); assert.equal(result.nativeProofAllowed, false);
  const replay = await request(endpoint, 'POST', { Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', Authorization: `Bearer ${ticket.credential}` }, report(ticket)); assert.equal(replay.status, 409);
});
test('wrong, missing and null Origin, Host and fetch-site fail closed; OPTIONS does not negotiate CORS', async (t) => {
  const f = await fixture(t); const endpoint = `${f.base}/api/native-discovery/report`;
  const rejectedOriginHeaders: Record<string, string>[] = [
    { Host: '127.0.0.1:3000', Origin: 'null' }, { Host: '127.0.0.1:3000' },
    { Host: 'localhost:3000', Origin: 'http://127.0.0.1:3000' },
    { Host: '127.0.0.1:3000', Origin: 'http://evil.example' },
    { Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000' },
    { Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000', 'Sec-Fetch-Site': 'cross-site' },
  ];
  for (const headers of rejectedOriginHeaders) {
    const response = await request(endpoint, 'POST', { ...headers, 'Content-Type': 'application/json', Authorization: `Bearer ${'a'.repeat(43)}` }, '{}'); assert.equal(response.status, 403);
  }
  const preflight = await request(endpoint, 'OPTIONS', { Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000', 'Access-Control-Request-Method': 'POST' });
  assert.equal(preflight.status, 405); assert.equal(preflight.headers['access-control-allow-origin'], undefined);
});
test('duplicate JSON keys, extra proof fields, one-document claims and mismatched runtime cannot succeed', async (t) => {
  const f = await fixture(t); const endpoint = `${f.base}/api/native-discovery/report`;
  for (const raw of ['{"x":1,"x":2}']) {
    const ticket = await ownerTicket(f); const response = await request(endpoint, 'POST', { Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', Authorization: `Bearer ${ticket.credential}` }, raw); assert.equal(response.status, 409);
  }
  for (const change of [(r: any) => ({ ...r, openDocumentCount: 1 }), (r: any) => ({ ...r, uxpRuntimeVersion: '9.0.0' }), (r: any) => ({ ...r, nativeProofAllowed: true })]) {
    const ticket = await ownerTicket(f); const value = change(JSON.parse(report(ticket)));
    const response = await request(endpoint, 'POST', { Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', Authorization: `Bearer ${ticket.credential}` }, JSON.stringify(value)); assert.equal(response.status, 409);
  }
});
test('oversized and wrong-content-type attempts burn the authenticated one-use credential', async (t) => {
  const f = await fixture(t); const endpoint = `${f.base}/api/native-discovery/report`;
  for (const mode of ['oversized', 'content-type'] as const) {
    const ticket = await ownerTicket(f);
    const headers = { Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000', 'Sec-Fetch-Site': 'same-origin', Authorization: `Bearer ${ticket.credential}` };
    const attempted = mode === 'oversized'
      ? await request(endpoint, 'POST', { ...headers, 'Content-Type': 'application/json' }, ' '.repeat(9000))
      : await request(endpoint, 'POST', headers, '{}');
    assert.equal(attempted.status, mode === 'oversized' ? 413 : 415);
    const replay = await request(endpoint, 'POST', { ...headers, 'Content-Type': 'application/json' }, report(ticket));
    assert.equal(replay.status, 409, `replay succeeded after ${mode} refusal`);
  }
});

test('owner status requires exact same-origin fetch metadata and exposes only bounded lifecycle state', async (t) => {
  const f = await fixture(t); const cookie = await ownerCookie(f); const ticket = await ownerTicket(f, cookie);
  const endpoint = `${f.base}/api/native-discovery/sessions/${ticket.sessionId}`;
  const base = { Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000', Cookie: cookie };
  assert.equal((await request(endpoint, 'GET', base)).status, 403, 'missing Fetch Metadata must refuse');
  assert.equal((await request(endpoint, 'GET', { ...base, 'Sec-Fetch-Site': 'cross-site' })).status, 403, 'cross-site Fetch Metadata must refuse');
  const response = await request(endpoint, 'GET', { ...base, 'Sec-Fetch-Site': 'same-origin' });
  assert.equal(response.status, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.session.state, 'active');
  assert.equal(body.nativeInspectionAvailable, false);
  assert.equal(body.nativeMutationEnabled, false);
  assert.equal(body.nativeProofAllowed, false);
  assert.equal(response.body.includes(ticket.credential), false);
  const browserGetWithoutOrigin = await request(endpoint, 'GET', {
    Host: '127.0.0.1:3000', 'Sec-Fetch-Site': 'same-origin', Cookie: cookie,
  });
  assert.equal(browserGetWithoutOrigin.status, 200, 'authenticated same-origin status GET may omit Origin');
  assert.equal((await request(endpoint, 'GET', { Host: '127.0.0.1:3000', 'Sec-Fetch-Site': 'same-origin' })).status, 401,
    'Origin-less status GET still requires pairing authentication');
  assert.equal((await request(endpoint, 'GET', { ...base, Origin: 'http://evil.example', 'Sec-Fetch-Site': 'same-origin', Cookie: cookie })).status, 403,
    'unexpected Origin remains refused');
});

test('operator readiness, pairing status, and session recovery are owner-safe and non-secret', async (t) => {
  const f = await fixture(t); const cookie = await ownerCookie(f);
  const headers = { Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000', 'Sec-Fetch-Site': 'same-origin', Cookie: cookie };
  const readiness = await request(`${f.base}/api/native-discovery/operator-status`, 'GET', headers);
  assert.equal(readiness.status, 200);
  assert.equal(readiness.headers['cache-control'], 'no-store');
  const safe = JSON.parse(readiness.body);
  assert.equal(safe.discoveryEnabled, true);
  assert.equal(safe.activationReady, true);
  assert.equal(safe.candidateInventoryMatches, true);
  assert.equal(safe.endpoint, 'http://127.0.0.1:3000/api/native-discovery/report');
  assert.equal(safe.nativeInspectionAvailable, false);
  assert.equal(safe.nativeMutationEnabled, false);
  assert.equal(safe.nativeProofAllowed, false);
  assert.equal((await request(`${f.base}/api/local-identity/status`, 'GET', headers)).status, 200);
  const ticket = await ownerTicket(f, cookie);
  const sessions = await request(`${f.base}/api/native-discovery/sessions`, 'GET', headers);
  assert.equal(sessions.status, 200);
  assert.equal(sessions.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(sessions.body).sessions.map((s: { sessionId: string; state: string }) => ({sessionId:s.sessionId,state:s.state})), [{sessionId:ticket.sessionId,state:'active'}]);
  assert.equal(sessions.body.includes(ticket.credential), false);
  assert.equal(sessions.body.includes('credentialDigest'), false);
  assert.equal((await request(`${f.base}/api/native-discovery/sessions`, 'GET', { ...headers, Cookie: '' })).status, 401);
  assert.equal((await request(`${f.base}/api/native-discovery/sessions`, 'GET', { ...headers, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
});

test('operator console discovery endpoints prevent an unresolved second activation', async (t) => {
  const f = await fixture(t); const cookie = await ownerCookie(f);
  const headers = { Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000', 'Sec-Fetch-Site': 'same-origin', Cookie: cookie, 'Content-Type': 'application/json' };
  const body = JSON.stringify({ expectedHostVersion: '21.6.0', expectedUxpVersion: 'uxp-9.3.0-local', confirmZeroDocumentDiscovery: true });
  const first = await request(`${f.base}/api/native-discovery/activation`, 'POST', headers, body);
  const second = await request(`${f.base}/api/native-discovery/activation`, 'POST', headers, body);
  assert.equal(first.status, 201);
  assert.equal(second.status, 409);
  assert.equal(JSON.parse(second.body).reason, 'discovery-session-unresolved');
  assert.equal(second.body.includes(JSON.parse(first.body).ticket.credential), false);
});

test('all API parser and origin failure responses are explicitly non-cacheable', async (t) => {
  const f = await fixture(t);
  const marker = 'SYNTHETIC_SECRET_MARKER_NOT_FOR_LOGS';
  const malformed = await request(`${f.base}/api/local-identity/pair`, 'POST', {
    Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json',
  }, `{"pairingSecret":"${marker}",`);
  assert.equal(malformed.headers['cache-control'], 'no-store');
  assert.equal(malformed.body.includes(marker), false);
  const wrongOrigin = await request(`${f.base}/api/native-discovery/sessions`, 'GET', {
    Host: '127.0.0.1:3000', Origin: 'http://evil.example', 'Sec-Fetch-Site': 'same-origin',
  });
  assert.equal(wrongOrigin.status, 403);
  assert.equal(wrongOrigin.headers['cache-control'], 'no-store');
});

test('activation rejects malformed host/runtime versions without echoing submitted values', async (t) => {
  const f = await fixture(t); const cookie = await ownerCookie(f);
  const originlessActivation = await request(`${f.base}/api/native-discovery/activation`, 'POST', {
    Host: '127.0.0.1:3000', 'Sec-Fetch-Site': 'same-origin', Cookie: cookie, 'Content-Type': 'application/json',
  }, JSON.stringify({ expectedHostVersion: '21.0.0', expectedUxpVersion: '9.3.0', confirmZeroDocumentDiscovery: true }));
  assert.equal(originlessActivation.status, 403, 'activation POST must retain the mandatory exact Origin');
  const response = await request(`${f.base}/api/native-discovery/activation`, 'POST', {
    Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000', 'Sec-Fetch-Site': 'same-origin', Cookie: cookie, 'Content-Type': 'application/json',
  }, JSON.stringify({ expectedHostVersion: 'not-a-version private-token', expectedUxpVersion: '8.0.0', confirmZeroDocumentDiscovery: true }));
  assert.equal(response.status, 400);
  assert.equal(JSON.parse(response.body).error, 'NATIVE_DISCOVERY_VERSION_FORMAT_INVALID');
  assert.equal(response.body.includes('private-token'), false);
  const rawVersionResponse = await request(`${f.base}/api/native-discovery/activation`, 'POST', {
    Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000', 'Sec-Fetch-Site': 'same-origin', Cookie: cookie, 'Content-Type': 'application/json',
  }, JSON.stringify({ expectedHostVersion: '21.6.0', expectedUxpVersion: 'uxp-9.3.0-local', confirmZeroDocumentDiscovery: true }));
  assert.equal(rawVersionResponse.status, 201, rawVersionResponse.body);
  assert.equal(JSON.parse(rawVersionResponse.body).ticket.expectedUxpVersion, 'uxp-9.3.0-local');
});

test('activation refuses unpaired and wrong Host, Origin, or Fetch Metadata requests', async (t) => {
  const f = await fixture(t);
  const endpoint = `${f.base}/api/native-discovery/activation`;
  const body = JSON.stringify({ expectedHostVersion: '21.6.0', expectedUxpVersion: 'uxp-9.3.0-local', confirmZeroDocumentDiscovery: true });
  const common = { 'Content-Type': 'application/json' };
  const unpaired = await request(endpoint, 'POST', { ...common, Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000', 'Sec-Fetch-Site': 'same-origin' }, body);
  assert.equal(unpaired.status, 401);
  assert.equal(unpaired.headers['cache-control'], 'no-store');
  const cookie = await ownerCookie(f);
  for (const headers of [
    { Host: 'localhost:3000', Origin: 'http://127.0.0.1:3000', 'Sec-Fetch-Site': 'same-origin' },
    { Host: '127.0.0.1:3000', Origin: 'http://evil.example', 'Sec-Fetch-Site': 'same-origin' },
    { Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000', 'Sec-Fetch-Site': 'cross-site' },
  ]) {
    const refused = await request(endpoint, 'POST', { ...common, ...headers, Cookie: cookie }, body);
    assert.equal(refused.status, 403);
    assert.equal(refused.headers['cache-control'], 'no-store');
  }
});

test('GET discovery session routes return expired state without modifying journal.json', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-discovery-http-expired-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dataRoot = path.join(dir, 'data');
  let now = Date.now();
  const projectRepository = await createLeasedTestProjectRepository(dataRoot);
  const app = await createAppServer({
    dataRoot,
    projectRepository,
    pairingSecret: SECRET,
    nativeDiscoveryEnabled: true,
    now: () => now,
  });
  const f = await listen(app);
  t.after(() => {
    tokensByOrigin.delete(f.base);
    return new Promise<void>((resolve) => f.server.close(() => resolve()));
  });

  const cookie = await ownerCookie(f);
  const ticket = await ownerTicket(f, cookie);
  const journalPath = path.join(dataRoot, 'native-discovery-v1', 'journal.json');
  const beforeBytes = await readFile(journalPath, 'utf8');
  const beforeStat = await stat(journalPath);

  // Advance clock past 60s ticket TTL while staying inside the 60s post-expiry retention window.
  now += 60_001;

  const headers = { Host: '127.0.0.1:3000', Origin: 'http://127.0.0.1:3000', 'Sec-Fetch-Site': 'same-origin', Cookie: cookie };
  const listResponse = await request(`${f.base}/api/native-discovery/sessions`, 'GET', headers);
  assert.equal(listResponse.status, 200, listResponse.body);
  const listed = JSON.parse(listResponse.body) as { sessions: Array<{ sessionId: string; state: string }> };
  assert.deepEqual(listed.sessions.map((s) => ({ sessionId: s.sessionId, state: s.state })), [
    { sessionId: ticket.sessionId, state: 'expired' },
  ]);

  const statusResponse = await request(`${f.base}/api/native-discovery/sessions/${ticket.sessionId}`, 'GET', headers);
  assert.equal(statusResponse.status, 200, statusResponse.body);
  assert.equal(JSON.parse(statusResponse.body).session.state, 'expired');

  const afterBytes = await readFile(journalPath, 'utf8');
  const afterStat = await stat(journalPath);
  assert.equal(afterBytes, beforeBytes, 'GET discovery endpoints must not mutate journal.json');
  assert.equal(afterStat.ino, beforeStat.ino, 'GET discovery endpoints must not replace journal.json inode');
});
