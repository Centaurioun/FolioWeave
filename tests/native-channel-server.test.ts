import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import test from 'node:test';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createAppServer } from '../server.ts';
import { PilotStaticUXPReportSchema } from '../packages/native-bridge/src/pilot-protocol.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';

const SECRET = 'g1-host-channel-test-secret-0123456789';
const tokensByBaseUrl = new Map<string, string>();
async function listen(app: Express) {
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  tokensByBaseUrl.set(baseUrl, String(app.locals.localApiToken));
  return { server, baseUrl, tokenHeader: { 'X-FolioWeave-Local-Token': String(app.locals.localApiToken) } };
}
async function stop(server: Server) { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }

async function fixture(options: { now?: () => number; fault?: (point: string) => void } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'folioweave-host-channel-'));
  const dataRoot = path.join(directory, 'data');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  const artifacts = new LocalArtifactStore(path.join(directory, 'artifacts'));
  await artifacts.load();
  const jobs = new NativeJobStore(path.join(directory, 'jobs'), { ...(options.now ? { now: options.now } : {}), ...(options.fault ? { fault: options.fault } : {}) });
  const project = await repository.createProject({ name: 'G1 host channel synthetic', publicationTitle: 'Synthetic only' });
  const bytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const file = await repository.ingestBuffer(project.projectId, 'channel-synthetic.idml', bytes, false);
  const source = await artifacts.putSource({ projectId: project.projectId, bytes, validationStatus: 'structural' });
  const plan = repository.getWorkspaceSnapshot(project.projectId)!.issuePlans[0]!;
  const app = await createAppServer({
    artifactStore: artifacts,
    jobStore: jobs,
    pairingSecret: SECRET,
    materializationWorkspace: path.join(directory, 'materialized'),
    dataRoot,
    projectRepository: repository,
    now: options.now,
  });
  const target = await listen(app);
  return { directory, artifacts, jobs, project, file: file.file, source, plan, ...target };
}

async function pairedCookie(baseUrl: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/local-identity/pair`, {
    method: 'POST', headers: { Origin: baseUrl, 'Content-Type': 'application/json', 'X-FolioWeave-Local-Token': tokensByBaseUrl.get(baseUrl) ?? '' }, body: JSON.stringify({ pairingSecret: SECRET }),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie');
  assert.ok(cookie);
  return cookie.split(';')[0]!;
}

function readinessRequest(f: Awaited<ReturnType<typeof fixture>>) {
  return { projectId: f.project.projectId, fileId: f.file.fileId, sourceArtifactId: f.source.artifactId,
    issuePlanId: f.plan.planId, expectedIssuePlanVersion: f.plan.version, idempotencyKey: 'channel-readiness-once' };
}

async function readyAndTicket(f: Awaited<ReturnType<typeof fixture>>, cookie: string, expectedHostVersion = '21.0.0', expectedUxpVersion = '8.0.0') {
  const ready = await fetch(`${f.baseUrl}/api/native-readiness`, {
    method: 'POST', headers: { Origin: f.baseUrl, Cookie: cookie, 'Content-Type': 'application/json', ...f.tokenHeader }, body: JSON.stringify(readinessRequest(f)),
  });
  assert.equal(ready.status, 201);
  const readyBody = await ready.json() as { job: { jobId: string; state: string } };
  assert.equal(readyBody.job.state, 'succeeded');
  const issued = await fetch(`${f.baseUrl}/api/native-channel/pilot-activation`, {
    method: 'POST', headers: { Origin: f.baseUrl, Cookie: cookie, 'Content-Type': 'application/json', ...f.tokenHeader },
    body: JSON.stringify({ jobId: readyBody.job.jobId, expectedHostVersion, expectedUxpVersion, confirmReadOnly: true }),
  });
  assert.equal(issued.status, 201);
  return { jobId: readyBody.job.jobId, ticket: (await issued.json() as { ticket: Record<string, any> }).ticket };
}

function validReport(ticket: Record<string, any>, overrides: Record<string, unknown> = {}) {
  const targetPath = ticket.target.expectedPath;
  return {
    classification: 'authenticated-transport-session-report-untrusted',
    protocolVersion: ticket.protocolVersion,
    sessionId: ticket.sessionId,
    requestId: ticket.requestId,
    nonce: ticket.nonce,
    targetScopeDigest: ticket.targetScopeDigest,
    activationScopeDigest: ticket.activationScopeDigest,
    pluginSha256: ticket.pluginSha256,
    capabilities: ticket.capabilities,
    target: ticket.target,
    capturedAt: new Date().toISOString(),
    host: { name: 'InDesign', version: '21.0.0', uxpVersion: '8.0.0' },
    documentCount: 1,
    docs: [{ id: 'synthetic-host-document-27', fullName: targetPath, filePath: targetPath, saved: true, modified: false }],
    ...overrides,
  };
}

async function sendReport(baseUrl: string, ticket: Record<string, any>, body: string | unknown, extraHeaders: Record<string, string> = {}) {
  return fetch(`${baseUrl}/api/native-channel/report`, {
    method: 'POST',
    headers: { Origin: baseUrl, 'Content-Type': 'application/json', Authorization: `Bearer ${ticket.credential}`, ...extraHeaders },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function sendReportWithHost(baseUrl: string, ticket: Record<string, any>, body: unknown, host: string) {
  const url = new URL(`${baseUrl}/api/native-channel/report`);
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
    const request = httpRequest({ hostname: url.hostname, port: Number(url.port), path: url.pathname, method: 'POST', headers: {
      Host: host, Origin: baseUrl, 'Content-Type': 'application/json', Authorization: `Bearer ${ticket.credential}`, 'Content-Length': payload.length,
    } }, (response) => {
      response.resume();
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers }));
    });
    request.on('error', reject);
    request.end(payload);
  });
}

test('production channel is disabled by default and exposes no host mutation', async (t) => {
  const f = await fixture();
  t.after(async () => { await stop(f.server); await rm(f.directory, { recursive: true, force: true }); });
  const response = await fetch(`${f.baseUrl}/api/native-channel/report`, {
    method: 'POST', headers: { Origin: f.baseUrl, 'Content-Type': 'application/json', Authorization: `Bearer ${'a'.repeat(43)}` }, body: '{}',
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json() as Record<string, unknown>).nativeMutationEnabled, false);
  assert.deepEqual(await f.jobs.list(), []);
});

test('real loopback HTTP synthetic client accepts one exact bound report as untrusted and rejects replay', async (t) => {
  const f = await fixture();
  t.after(async () => { await stop(f.server); await rm(f.directory, { recursive: true, force: true }); });
  const cookie = await pairedCookie(f.baseUrl);
  const { jobId, ticket } = await readyAndTicket(f, cookie);
  const initialJob = await f.jobs.get(jobId);
  assert.ok(initialJob?.hostChannelSession);
  const journalBefore = await readFile(path.join(f.directory, 'jobs', 'jobs.journal'), 'utf8');
  assert.equal(journalBefore.includes(ticket.credential), false, 'the bearer credential must never enter the durable journal');

  const accepted = await sendReport(f.baseUrl, ticket, validReport(ticket));
  assert.equal(accepted.status, 200);
  const result = await accepted.json() as Record<string, unknown>;
  assert.equal(result.classification, 'authenticated-transport-session-report-untrusted');
  assert.equal(result.nativeInspectionAvailable, false);
  assert.equal(result.nativeMutationEnabled, false);
  assert.equal(result.nativeProofAllowed, false);
  assert.equal(result.nativeCommandDispatches, 0);
  const jobAfter = await f.jobs.get(jobId);
  assert.equal(jobAfter?.state, 'succeeded', 'the readiness job remains a synthetic-worker result');
  assert.equal(jobAfter?.hostChannelSession?.phase, 'response-received');
  assert.equal(jobAfter?.hostChannelSession?.credentialDigest, initialJob?.hostChannelSession?.credentialDigest);
  const status = await fetch(`${f.baseUrl}/api/native-channel/sessions/${jobId}`, { headers: { Origin: f.baseUrl, Cookie: cookie, ...f.tokenHeader } });
  assert.equal(status.status, 200);
  const statusBody = await status.json() as { session: Record<string, unknown>; nativeMutationEnabled: boolean };
  assert.equal(statusBody.session.phase, 'response-received');
  assert.equal(statusBody.session.responseDigest, jobAfter?.hostChannelSession?.responseDigest);
  assert.equal('credentialDigest' in statusBody.session, false);
  assert.equal(statusBody.nativeMutationEnabled, false);

  const replay = await sendReport(f.baseUrl, ticket, validReport(ticket));
  assert.equal(replay.status, 409);
  assert.equal((await replay.json() as Record<string, unknown>).nativeProofAllowed, false);
  assert.equal((await f.jobs.get(jobId))?.hostChannelSession?.phase, 'response-received');

  const conflictingReplay = await sendReport(f.baseUrl, ticket, validReport(ticket, {
    docs: [{ ...validReport(ticket).docs[0], id: 'conflicting-document-id' }],
  }));
  assert.equal(conflictingReplay.status, 409, 'a consumed ticket cannot replace its accepted report with a conflicting payload');
  const afterConflictingReplay = await f.jobs.get(jobId);
  assert.equal(afterConflictingReplay?.hostChannelSession?.phase, 'response-received');
  assert.equal(afterConflictingReplay?.hostChannelSession?.responseDigest, jobAfter?.hostChannelSession?.responseDigest);
  assert.equal((await f.jobs.list()).length, 2, 'the route reuses the existing readiness job and does not create a second journal job');
});

test('wrong Host or Origin is refused before consuming the session and no wildcard CORS is emitted', async (t) => {
  const f = await fixture();
  t.after(async () => { await stop(f.server); await rm(f.directory, { recursive: true, force: true }); });
  const { jobId, ticket } = await readyAndTicket(f, await pairedCookie(f.baseUrl));
  const wrongOrigin = await sendReport(f.baseUrl, ticket, validReport(ticket), { Origin: 'http://evil.example:3000' });
  assert.equal(wrongOrigin.status, 403);
  assert.equal(wrongOrigin.headers.get('access-control-allow-origin'), null);
  const wrongHost = await sendReportWithHost(f.baseUrl, ticket, validReport(ticket), 'attacker.example:3000');
  assert.equal(wrongHost.status, 403);
  const accepted = await sendReport(f.baseUrl, ticket, validReport(ticket));
  assert.equal(accepted.status, 200);
  assert.equal((await f.jobs.get(jobId))?.hostChannelSession?.phase, 'response-received');
});

test('untrusted static reports, wrong target/capability and modified host state are refused with zero dispatch', async (t) => {
  const cases: Array<{ label: string; report: (ticket: Record<string, any>) => unknown }> = [
    { label: 'unbound static report', report: (ticket) => PilotStaticUXPReportSchema.parse({ classification: 'host-reported-unbound-untrusted', status: 'reported', host: { name: 'InDesign', version: '21.0.0', uxpVersion: '8.0.0' }, documentCount: 1, documents: [{ id: '27', fullName: ticket.target.expectedPath, filePath: ticket.target.expectedPath, saved: true, modified: false }] }) },
    { label: 'wrong derivative', report: (ticket) => validReport(ticket, { target: { ...ticket.target, derivativeArtifactId: 'art_other' } }) },
    { label: 'wrong capability', report: (ticket) => validReport(ticket, { capabilities: ['read-document-identity'] }) },
    { label: 'IDML import represented as Untitled and unsaved', report: (ticket) => validReport(ticket, { docs: [{ ...validReport(ticket).docs[0], fullName: 'Untitled-1', filePath: 'Untitled-1', saved: false }] }) },
    { label: 'saved false despite matching path', report: (ticket) => validReport(ticket, { docs: [{ ...validReport(ticket).docs[0], saved: false }] }) },
    { label: 'modified document', report: (ticket) => validReport(ticket, { docs: [{ ...validReport(ticket).docs[0], modified: true }] }) },
    { label: 'null fullName and filePath', report: (ticket) => validReport(ticket, { docs: [{ ...validReport(ticket).docs[0], fullName: null, filePath: null }] }) },
    { label: 'UXP File objects do not satisfy path string schema', report: (ticket) => validReport(ticket, { docs: [{ ...validReport(ticket).docs[0], fullName: { name: 'derivative.idml', nativePath: ticket.target.expectedPath }, filePath: { name: 'derivative.idml', nativePath: ticket.target.expectedPath } }] }) },
    { label: 'Promise-based path values do not satisfy path string schema', report: (ticket) => validReport(ticket, { docs: [{ ...validReport(ticket).docs[0], fullName: Promise.resolve(ticket.target.expectedPath), filePath: Promise.resolve(ticket.target.expectedPath) }] }) },
    { label: 'File values lacking native paths do not satisfy path string schema', report: (ticket) => validReport(ticket, { docs: [{ ...validReport(ticket).docs[0], fullName: { name: 'derivative.idml', isFile: true }, filePath: { name: 'derivative.idml', isFile: true } }] }) },
    { label: 'wrong exact path despite duplicate basename', report: (ticket) => validReport(ticket, { docs: [{ ...validReport(ticket).docs[0], filePath: `/elsewhere/${path.basename(ticket.target.expectedPath)}` }] }) },
    { label: 'multiple open documents including an unexpected document', report: (ticket) => validReport(ticket, { documentCount: 2, docs: [validReport(ticket).docs[0], { ...validReport(ticket).docs[0], id: 'unexpected-frontmost-document', fullName: '/elsewhere/unexpected.indd', filePath: '/elsewhere/unexpected.indd' }] }) },
    { label: 'missing host document ID', report: (ticket) => validReport(ticket, { docs: [{ ...validReport(ticket).docs[0], id: null }] }) },
  ];
  for (const item of cases) {
    const f = await fixture();
    try {
      const { jobId, ticket } = await readyAndTicket(f, await pairedCookie(f.baseUrl));
      const response = await sendReport(f.baseUrl, ticket, item.report(ticket));
      assert.equal(response.status, 409, item.label);
      const body = await response.json() as Record<string, unknown>;
      assert.equal(body.nativeCommandDispatches, 0, item.label);
      assert.equal(body.nativeProofAllowed, false, item.label);
      assert.equal((await f.jobs.get(jobId))?.hostChannelSession?.phase, 'refused', item.label);
    } finally { await stop(f.server); await rm(f.directory, { recursive: true, force: true }); }
  }
});

test('a changed non-null host document ID remains an untrusted claim, not source identity', async (t) => {
  const f = await fixture();
  t.after(async () => { await stop(f.server); await rm(f.directory, { recursive: true, force: true }); });
  const { ticket } = await readyAndTicket(f, await pairedCookie(f.baseUrl));
  const response = await sendReport(f.baseUrl, ticket, validReport(ticket, {
    docs: [{ ...validReport(ticket).docs[0], id: 'host-id-not-bound-to-folioweave-file-id' }],
  }));
  assert.equal(response.status, 200, 'the transport accepts a schema-valid host ID only as an untrusted claim');
  const body = await response.json() as Record<string, unknown>;
  assert.equal(body.classification, 'authenticated-transport-session-report-untrusted');
  assert.equal(body.nativeInspectionAvailable, false);
  assert.equal(body.nativeProofAllowed, false);
  assert.equal(body.nativeCommandDispatches, 0);
});

test('duplicate JSON keys and bearer replay are refused and durably burned', async (t) => {
  const f = await fixture();
  t.after(async () => { await stop(f.server); await rm(f.directory, { recursive: true, force: true }); });
  const { jobId, ticket } = await readyAndTicket(f, await pairedCookie(f.baseUrl));
  const raw = JSON.stringify(validReport(ticket)).replace('"sessionId":', '"sessionId":"forged","sessionId":');
  const response = await sendReport(f.baseUrl, ticket, raw);
  assert.equal(response.status, 409);
  assert.equal((await f.jobs.get(jobId))?.hostChannelSession?.phase, 'refused');
  const replay = await sendReport(f.baseUrl, ticket, validReport(ticket));
  assert.equal(replay.status, 409);
});

test('session issuance requires paired same-origin owner and one successful readiness job', async (t) => {
  const f = await fixture();
  t.after(async () => { await stop(f.server); await rm(f.directory, { recursive: true, force: true }); });
  const cookie = await pairedCookie(f.baseUrl);
  const unpaired = await fetch(`${f.baseUrl}/api/native-channel/pilot-activation`, { method: 'POST', headers: { Origin: f.baseUrl, 'Content-Type': 'application/json', ...f.tokenHeader }, body: JSON.stringify({ jobId: 'unknown', expectedHostVersion: '21.0.0', expectedUxpVersion: '8.0.0', confirmReadOnly: true }) });
  assert.equal(unpaired.status, 401);
  const forged = await fetch(`${f.baseUrl}/api/native-channel/pilot-activation`, { method: 'POST', headers: { Origin: 'http://evil.example', Cookie: cookie, 'Content-Type': 'application/json', ...f.tokenHeader }, body: JSON.stringify({ jobId: 'unknown', expectedHostVersion: '21.0.0', expectedUxpVersion: '8.0.0', confirmReadOnly: true }) });
  assert.equal(forged.status, 403);
  const missing = await fetch(`${f.baseUrl}/api/native-channel/pilot-activation`, { method: 'POST', headers: { Origin: f.baseUrl, Cookie: cookie, 'Content-Type': 'application/json', ...f.tokenHeader }, body: JSON.stringify({ jobId: 'unknown', expectedHostVersion: '21.0.0', expectedUxpVersion: '8.0.0', confirmReadOnly: true }) });
  assert.equal(missing.status, 409);
  assert.deepEqual(await f.jobs.list(), []);
});

test('owner activation accepts the exact four-component InDesign build version', async (t) => {
  const f = await fixture();
  t.after(async () => { await stop(f.server); await rm(f.directory, { recursive: true, force: true }); });
  const { ticket } = await readyAndTicket(f, await pairedCookie(f.baseUrl), '21.6.0.57', '8.0.0');
  assert.equal(ticket.expectedHostVersion, '21.6.0.57');
});

test('owner status records passive ticket expiry durably and expired ticket is never accepted', async (t) => {
  let clock = Date.parse('2026-10-24T12:00:00.000Z');
  const f = await fixture({ now: () => clock });
  t.after(async () => { await stop(f.server); await rm(f.directory, { recursive: true, force: true }); });
  const cookie = await pairedCookie(f.baseUrl);
  const { jobId, ticket } = await readyAndTicket(f, cookie);
  assert.equal((await f.jobs.get(jobId))?.hostChannelSession?.phase, 'pairing-active');
  clock = Date.parse(ticket.expiresAt);
  const status = await fetch(`${f.baseUrl}/api/native-channel/sessions/${jobId}`, { headers: { Origin: f.baseUrl, Cookie: cookie, ...f.tokenHeader } });
  assert.equal(status.status, 200);
  const body = await status.json() as { session: { phase: string; durablePhase: string; observedPhase: string; reconciliationRequired: boolean } };
  assert.equal(body.session.phase, 'expired');
  assert.equal(body.session.durablePhase, 'expired');
  assert.equal(body.session.observedPhase, 'expired');
  assert.equal(body.session.reconciliationRequired, false);
  assert.equal((await f.jobs.get(jobId))?.hostChannelSession?.phase, 'expired');
  const report = await sendReport(f.baseUrl, ticket, validReport(ticket));
  assert.equal(report.status, 409);
  assert.equal((await f.jobs.get(jobId))?.hostChannelSession?.phase, 'expired');
  const again = await fetch(`${f.baseUrl}/api/native-channel/sessions/${jobId}`, { headers: { Origin: f.baseUrl, Cookie: cookie, ...f.tokenHeader } });
  assert.equal((await again.json() as { session: { phase: string } }).session.phase, 'expired');
});

test('owner revocation burns an unused one-use ticket', async (t) => {
  const f = await fixture();
  t.after(async () => { await stop(f.server); await rm(f.directory, { recursive: true, force: true }); });
  const cookie = await pairedCookie(f.baseUrl);
  const { jobId, ticket } = await readyAndTicket(f, cookie);
  const revoke = await fetch(`${f.baseUrl}/api/native-channel/sessions/${ticket.sessionId}/revoke`, {
    method: 'POST', headers: { Origin: f.baseUrl, Cookie: cookie, 'Content-Type': 'application/json', ...f.tokenHeader }, body: JSON.stringify({ jobId }),
  });
  assert.equal(revoke.status, 200);
  assert.equal((await f.jobs.get(jobId))?.hostChannelSession?.phase, 'revoked');
  assert.equal((await sendReport(f.baseUrl, ticket, validReport(ticket))).status, 409);
  assert.equal((await f.jobs.get(jobId))?.hostChannelSession?.phase, 'revoked');
});

test('journal failure after credential consumption returns uncertainty and never retries', async (t) => {
  let failWrites = false;
  const f = await fixture({ fault: (point) => { if (failWrites && point === 'journal-write') throw new Error('injected journal failure'); } });
  t.after(async () => { await stop(f.server); await rm(f.directory, { recursive: true, force: true }); });
  const cookie = await pairedCookie(f.baseUrl);
  const { jobId, ticket } = await readyAndTicket(f, cookie);
  failWrites = true;
  const first = await sendReport(f.baseUrl, ticket, validReport(ticket));
  assert.equal(first.status, 409);
  assert.equal((await first.json() as { reason: string }).reason, 'session-outcome-uncertain');
  const status = await fetch(`${f.baseUrl}/api/native-channel/sessions/${jobId}`, { headers: { Origin: f.baseUrl, Cookie: cookie, ...f.tokenHeader } });
  assert.equal(status.status, 200);
  assert.equal((await status.json() as { session: { phase: string; reconciliationRequired: boolean } }).session.reconciliationRequired, true);
  assert.equal((await sendReport(f.baseUrl, ticket, validReport(ticket))).status, 409);
});
