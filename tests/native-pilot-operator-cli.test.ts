import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { activateSyntheticPilot } from '../tools/native-inspector/activate-synthetic-pilot.ts';
import { readLocalApiToken } from '../tools/native-inspector/local-api-token.ts';
import { prepareSyntheticPilot } from '../tools/native-inspector/prepare-synthetic-pilot.ts';
import { activationScopeDigest, HOST_CHANNEL_CAPABILITIES, targetScopeDigest } from '../packages/native-bridge/src/host-channel-protocol.ts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const SECRET = 'test-local-pairing-secret-that-is-not-printed';
const BASE_URL = 'http://127.0.0.1:3000';
const LOCAL_API_TOKEN = 'c'.repeat(64);

async function workspace() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-pilot-cli-'));
  const pilotRoot = path.join(root, '.local', 'artifacts', 'g1-live-pilot');
  const dataRoot = path.join(root, 'data');
  await mkdirPrivate(pilotRoot);
  await mkdirPrivate(dataRoot);
  await writeFile(path.join(dataRoot, 'local-api-token'), `${LOCAL_API_TOKEN}\n`, { mode: 0o600, flag: 'wx' });
  return { root, pilotRoot, dataRoot };
}

function assertTokenHeader(init?: RequestInit) {
  assert.equal(new Headers(init?.headers).get('X-FolioWeave-Local-Token'), LOCAL_API_TOKEN);
}

test('CLI token reader accepts only a private active token file and does not disclose unsafe contents', async (t) => {
  const { root, dataRoot } = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(await readLocalApiToken(dataRoot), LOCAL_API_TOKEN);
  const tokenPath = path.join(dataRoot, 'local-api-token');
  await rm(tokenPath);
  const unsafeToken = 'd'.repeat(64);
  await writeFile(tokenPath, `${unsafeToken}\n`, { mode: 0o644, flag: 'wx' });
  await chmod(tokenPath, 0o644);
  await assert.rejects(readLocalApiToken(dataRoot), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /unavailable or unsafe/);
    assert.equal(error.message.includes(unsafeToken), false);
    return true;
  });
  await rm(tokenPath);
  const realTokenPath = path.join(dataRoot, 'real-local-api-token');
  await writeFile(realTokenPath, `${LOCAL_API_TOKEN}\n`, { mode: 0o600, flag: 'wx' });
  await symlink(realTokenPath, tokenPath);
  await assert.rejects(readLocalApiToken(dataRoot), /unavailable or unsafe/);
});

test('CLI token reader follows the server data-root environment without a new command-line token path', async (t) => {
  const { root, dataRoot } = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.FOLIOWEAVE_DATA_DIR;
  process.env.FOLIOWEAVE_DATA_DIR = dataRoot;
  try {
    assert.equal(await readLocalApiToken(), LOCAL_API_TOKEN);
  } finally {
    if (previous === undefined) delete process.env.FOLIOWEAVE_DATA_DIR;
    else process.env.FOLIOWEAVE_DATA_DIR = previous;
  }
});

test('pilot preparation fails closed before any request when the documented token file is absent or unsafe', async (t) => {
  const { root, pilotRoot, dataRoot } = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const tokenPath = path.join(dataRoot, 'local-api-token');
  const targetPath = path.join(dataRoot, 'token-target');
  const cases: Array<{ name: string; setup: () => Promise<void> }> = [
    { name: 'absent token', setup: async () => undefined },
    { name: 'group/world-readable token', setup: async () => { await writeFile(tokenPath, `${LOCAL_API_TOKEN}\n`, { mode: 0o644, flag: 'wx' }); await chmod(tokenPath, 0o644); } },
    { name: 'symlink token', setup: async () => { await writeFile(targetPath, `${LOCAL_API_TOKEN}\n`, { mode: 0o600, flag: 'wx' }); await symlink(targetPath, tokenPath); } },
    { name: 'malformed token content', setup: async () => { await writeFile(tokenPath, 'not-a-valid-token\n', { mode: 0o600, flag: 'wx' }); } },
  ];
  for (const item of cases) {
    await rm(tokenPath, { force: true });
    await rm(targetPath, { force: true });
    await item.setup();
    let calls = 0;
    const fetchImpl: typeof fetch = async () => { calls += 1; return new Response(); };
    await assert.rejects(
      () => prepareSyntheticPilot({
        baseUrl: BASE_URL,
        pairingSecret: SECRET,
        outputDir: path.join(pilotRoot, `invalid-token-${item.name.replace(/[^a-z0-9-]/gi, '-')}`),
        workspaceRoot: root,
        dataRoot,
        fetchImpl,
      }),
      /active local API token is unavailable or unsafe/,
      item.name,
    );
    assert.equal(calls, 0, `${item.name} must fail before the first API request`);
  }
});

async function mkdirPrivate(directory: string) {
  const { mkdir } = await import('node:fs/promises');
  await mkdir(directory, { recursive: true, mode: 0o700 });
}

function jsonResponse(value: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json', ...init.headers as Record<string, string> }, ...init });
}

function fixtureEvidence() {
  return {
    classification: 'synthetic-structural-idml-not-native-validated',
    createdAt: new Date().toISOString(),
    project: { projectId: 'proj-synthetic-01' },
    source: { fileId: 'file-synthetic-01', artifactId: 'art_source_01', sha256: 'a'.repeat(64), sizeBytes: 512 },
    issuePlan: { planId: 'plan-synthetic-01', version: 1, digest: 'b'.repeat(64) },
    readinessJobId: 'job-synthetic-01',
    derivative: { artifactId: 'art_00000000-0000-4000-8000-000000000001', sha256: 'a'.repeat(64), sizeBytes: 512 },
    materialization: { materializationId: 'mat-synthetic-01', path: '/tmp/folioweave/one.idml', sizeBytes: 512, device: 1, inode: 2, linkCount: 1 },
    worker: { phase: 'worker-exited', hostContacted: false, exitCode: 0, responseDigest: 'c'.repeat(64) },
  };
}

test('prepare creates only the fixed synthetic IDML through the existing loopback APIs and writes a private evidence manifest', async (t) => {
  const { root, pilotRoot, dataRoot } = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith('/api/projects') && init?.method === 'POST') return jsonResponse({ project: { projectId: 'proj-synthetic-01' } }, { status: 201 });
    if (url.endsWith('/api/projects/proj-synthetic-01/fixtures')) return jsonResponse({ file: { fileId: 'file-synthetic-01', sha256: 'a'.repeat(64) }, artifact: { artifactId: 'art_source_01', sha256: 'a'.repeat(64), sizeBytes: 512 } }, { status: 201 });
    if (url.endsWith('/api/projects/proj-synthetic-01')) return jsonResponse({ issuePlans: [{ planId: 'plan-synthetic-01', version: 1 }] });
    if (url.endsWith('/api/local-identity/pair')) return jsonResponse({ paired: true }, { headers: { 'Set-Cookie': 'folio_local_session=secret-cookie; HttpOnly; SameSite=Strict' } });
    if (url.endsWith('/api/native-readiness')) return jsonResponse({ job: { jobId: 'job-synthetic-01' }, syntheticPilotEvidence: fixtureEvidence() }, { status: 201 });
    throw new Error(`Unexpected endpoint ${url}`);
  };

  const result = await prepareSyntheticPilot({
    baseUrl: BASE_URL,
    pairingSecret: SECRET,
    outputDir: path.join(pilotRoot, 'run-one'),
    workspaceRoot: root,
    dataRoot,
    fetchImpl,
    now: () => Date.parse('2026-10-24T12:00:00.000Z'),
    idempotencyKey: 'pilot-readiness-once',
  });

  assert.equal(calls.length, 5);
  assert.deepEqual(calls.map(({ url }) => new URL(url).pathname), [
    '/api/projects', '/api/projects/proj-synthetic-01/fixtures', '/api/projects/proj-synthetic-01',
    '/api/local-identity/pair', '/api/native-readiness',
  ]);
  assert.ok(calls.every(({ url }) => new URL(url).origin === BASE_URL));
  for (const call of calls) assertTokenHeader(call.init);
  const fixtureRequest = JSON.parse(String(calls[1]?.init?.body));
  assert.deepEqual(fixtureRequest, { fixtureKey: 'minimal-valid.idml' });
  assert.equal(calls.some(({ url }) => url.includes('/api/native-channel/report')), false);
  assert.equal(JSON.stringify(result).includes(SECRET), false);
  assert.equal(JSON.stringify(result).includes('secret-cookie'), false);
  const manifestBytes = await readFile(result.manifestPath);
  const manifest = JSON.parse(manifestBytes.toString('utf8')) as Record<string, any>;
  assert.equal(manifest.classification, 'synthetic-structural-idml-not-native-validated');
  assert.equal(manifest.readinessJobId, 'job-synthetic-01');
  assert.equal(JSON.stringify(manifest).includes(SECRET), false);
  assert.equal(JSON.stringify(manifest).includes('secret-cookie'), false);
  assert.equal((await stat(result.manifestPath)).mode & 0o777, 0o600);
  assert.equal((await stat(result.manifestPath)).nlink, 1);
});

test('prepare rejects non-loopback destinations and missing secret before making a request', async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => { calls += 1; return new Response(); };
  const { root, pilotRoot, dataRoot } = await workspace();
  try {
    await assert.rejects(() => prepareSyntheticPilot({ baseUrl: 'http://localhost:3000', pairingSecret: SECRET, outputDir: path.join(pilotRoot, 'bad-host'), workspaceRoot: root, fetchImpl }), /127\.0\.0\.1/);
    await assert.rejects(() => prepareSyntheticPilot({ baseUrl: BASE_URL, pairingSecret: '', outputDir: path.join(pilotRoot, 'no-secret'), workspaceRoot: root, fetchImpl }), /FOLIOWEAVE_LOCAL_PAIRING_SECRET/);
    assert.equal(calls, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('prepare does not retry an uncertain readiness request', async (t) => {
  const { root, pilotRoot, dataRoot } = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/api/projects')) return jsonResponse({ project: { projectId: 'proj-synthetic-01' } });
    if (url.endsWith('/fixtures')) return jsonResponse({ file: { fileId: 'file-synthetic-01', sha256: 'a'.repeat(64) }, artifact: { artifactId: 'art_source_01', sha256: 'a'.repeat(64), sizeBytes: 512 } });
    if (url.endsWith('proj-synthetic-01')) return jsonResponse({ issuePlans: [{ planId: 'plan-synthetic-01', version: 1 }] });
    if (url.endsWith('/api/local-identity/pair')) return jsonResponse({ paired: true }, { headers: { 'Set-Cookie': 'folio_local_session=cookie; HttpOnly' } });
    if (url.endsWith('/api/native-readiness')) throw new Error('simulated disconnect');
    throw new Error(`Unexpected endpoint ${url}`);
  };
  await assert.rejects(() => prepareSyntheticPilot({ baseUrl: BASE_URL, pairingSecret: SECRET, outputDir: path.join(pilotRoot, 'uncertain'), workspaceRoot: root, dataRoot, fetchImpl }), /unknown|reconciliation/i);
  assert.equal(calls.filter((url) => url.endsWith('/api/native-readiness')).length, 1);
});

test('activation requires typed authorization, scoped evidence and keeps the ticket only in a private one-use file', async (t) => {
  const { root, pilotRoot, dataRoot } = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const evidencePath = path.join(pilotRoot, 'evidence.json');
  await writeFile(evidencePath, JSON.stringify(fixtureEvidence()), { mode: 0o600, flag: 'wx' });
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const target = {
    projectId: 'proj-synthetic-01', fileId: 'file-synthetic-01', sourceArtifactId: 'art_source_01', sourceSha256: 'a'.repeat(64),
    derivativeArtifactId: 'art_00000000-0000-4000-8000-000000000001', derivativeSha256: 'a'.repeat(64), jobId: 'job-synthetic-01',
    issuePlanId: 'plan-synthetic-01', issuePlanVersion: 1, issuePlanDigest: 'b'.repeat(64), materializationId: 'mat-synthetic-01', expectedPath: '/tmp/folioweave/one.idml',
  };
  const pluginSha256 = createHash('sha256').update(readFileSync(path.join(process.cwd(), 'tools', 'native-inspector', 'channel-candidate', 'main.js'))).digest('hex');
  const issuedAt = new Date().toISOString();
  const ticket = {
    protocolVersion: 'folio-native-host-channel-v1', sessionId: '0123456789abcdef0123456789abcdef', requestId: '11111111-1111-4111-8111-111111111111',
    nonce: '2'.repeat(64), credential: 'A'.repeat(43), issuedAt, expiresAt: new Date(Date.now() + 45_000).toISOString(),
    targetScopeDigest: targetScopeDigest(target), expectedHostVersion: '21.6.0.57', expectedUxpVersion: '8.0.0', pluginSha256,
    capabilities: HOST_CHANNEL_CAPABILITIES, target,
    activationScopeDigest: '',
  };
  ticket.activationScopeDigest = activationScopeDigest(ticket);
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith('/api/local-identity/pair')) return jsonResponse({ paired: true }, { headers: { 'Set-Cookie': 'folio_local_session=activation-cookie; HttpOnly' } });
    if (url.endsWith('/api/native-channel/pilot-activation')) return jsonResponse({ ticket, expiresAt: ticket.expiresAt }, { status: 201 });
    throw new Error(`Unexpected endpoint ${url}`);
  };
  const result = await activateSyntheticPilot({
    baseUrl: BASE_URL,
    evidencePath,
    ticketPath: path.join(pilotRoot, 'run-one', 'one-use-ticket.json'),
    expectedHostVersion: '21.6.0.57',
    expectedUxpVersion: '8.0.0',
    confirmation: 'I_AUTHORIZE_ONE_READ_ONLY_REPORT',
    pairingSecret: SECRET,
    workspaceRoot: root,
    dataRoot,
    fetchImpl,
  });
  assert.equal(calls.length, 2);
  for (const call of calls) assertTokenHeader(call.init);
  const activation = JSON.parse(String(calls[1]?.init?.body));
  assert.deepEqual(activation, { jobId: 'job-synthetic-01', expectedHostVersion: '21.6.0.57', expectedUxpVersion: '8.0.0', confirmReadOnly: true });
  assert.match(String(calls[1]?.init?.headers && (calls[1]?.init?.headers as Record<string, string>).Cookie), /activation-cookie/);
  assert.equal(JSON.stringify(result).includes('ONE_USE_TICKET_SECRET'), false);
  assert.equal(JSON.stringify(result).includes(SECRET), false);
  assert.equal((await stat(result.ticketPath)).mode & 0o777, 0o600);
  assert.equal(await readFile(result.ticketPath, 'utf8'), `${JSON.stringify(ticket, null, 2)}\n`);
});

test('activation refuses missing confirmation, mismatched job evidence and unsafe paths before pairing', async () => {
  const { root, pilotRoot, dataRoot } = await workspace();
  const evidencePath = path.join(pilotRoot, 'evidence.json');
  await writeFile(evidencePath, JSON.stringify(fixtureEvidence()), { mode: 0o600, flag: 'wx' });
  let calls = 0;
  const fetchImpl: typeof fetch = async () => { calls += 1; return new Response(); };
  try {
    await assert.rejects(() => activateSyntheticPilot({ baseUrl: BASE_URL, evidencePath, ticketPath: path.join(pilotRoot, 'ticket.json'), expectedHostVersion: '21.6.0.57', expectedUxpVersion: '8.0.0', confirmation: '', pairingSecret: SECRET, workspaceRoot: root, fetchImpl }), /confirmation/i);
    await assert.rejects(() => activateSyntheticPilot({ baseUrl: BASE_URL, evidencePath, ticketPath: path.join(os.tmpdir(), 'unsafe-ticket.json'), expectedHostVersion: '21.6.0.57', expectedUxpVersion: '8.0.0', confirmation: 'I_AUTHORIZE_ONE_READ_ONLY_REPORT', pairingSecret: SECRET, workspaceRoot: root, fetchImpl }), /\.local\/artifacts\/g1-live-pilot/i);
    assert.equal(calls, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('activation rejects a ticket with a different host scope and does not write it', async (t) => {
  const { root, pilotRoot, dataRoot } = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const evidencePath = path.join(pilotRoot, 'evidence.json');
  await writeFile(evidencePath, JSON.stringify(fixtureEvidence()), { mode: 0o600, flag: 'wx' });
  const target = {
    projectId: 'proj-synthetic-01', fileId: 'file-synthetic-01', sourceArtifactId: 'art_source_01', sourceSha256: 'a'.repeat(64),
    derivativeArtifactId: 'art_00000000-0000-4000-8000-000000000001', derivativeSha256: 'a'.repeat(64), jobId: 'job-synthetic-01',
    issuePlanId: 'plan-synthetic-01', issuePlanVersion: 1, issuePlanDigest: 'b'.repeat(64), materializationId: 'mat-synthetic-01', expectedPath: '/tmp/folioweave/one.idml',
  };
  const pluginSha256 = createHash('sha256').update(readFileSync(path.join(process.cwd(), 'tools', 'native-inspector', 'channel-candidate', 'main.js'))).digest('hex');
  const ticket = {
    protocolVersion: 'folio-native-host-channel-v1', sessionId: '0123456789abcdef0123456789abcdef', requestId: '11111111-1111-4111-8111-111111111111',
    nonce: '2'.repeat(64), credential: 'A'.repeat(43), issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 45_000).toISOString(),
    targetScopeDigest: targetScopeDigest(target), expectedHostVersion: '21.5.0', expectedUxpVersion: '8.0.0', pluginSha256,
    capabilities: HOST_CHANNEL_CAPABILITIES, target, activationScopeDigest: '',
  };
  ticket.activationScopeDigest = activationScopeDigest(ticket);
  const fetchImpl: typeof fetch = async (input) => String(input).endsWith('/api/local-identity/pair')
    ? jsonResponse({ paired: true }, { headers: { 'Set-Cookie': 'folio_local_session=cookie; HttpOnly' } })
    : jsonResponse({ ticket });
  const ticketPath = path.join(pilotRoot, 'run-three', 'ticket.json');
  await assert.rejects(() => activateSyntheticPilot({ baseUrl: BASE_URL, evidencePath, ticketPath, expectedHostVersion: '21.6.0.57', expectedUxpVersion: '8.0.0', confirmation: 'I_AUTHORIZE_ONE_READ_ONLY_REPORT', pairingSecret: SECRET, workspaceRoot: root, dataRoot, fetchImpl }), /activation scope|exact.*scope/i);
  await assert.rejects(() => stat(ticketPath));
});

test('activation never retries after an uncertain activation response', async (t) => {
  const { root, pilotRoot, dataRoot } = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const evidencePath = path.join(pilotRoot, 'evidence.json');
  await writeFile(evidencePath, JSON.stringify(fixtureEvidence()), { mode: 0o600, flag: 'wx' });
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/api/local-identity/pair')) return jsonResponse({ paired: true }, { headers: { 'Set-Cookie': 'folio_local_session=cookie; HttpOnly' } });
    if (url.endsWith('/api/native-channel/pilot-activation')) throw new Error('simulated activation disconnect');
    throw new Error(`Unexpected endpoint ${url}`);
  };
  await assert.rejects(() => activateSyntheticPilot({ baseUrl: BASE_URL, evidencePath, ticketPath: path.join(pilotRoot, 'run-two', 'ticket.json'), expectedHostVersion: '21.6.0.57', expectedUxpVersion: '8.0.0', confirmation: 'I_AUTHORIZE_ONE_READ_ONLY_REPORT', pairingSecret: SECRET, workspaceRoot: root, dataRoot, fetchImpl }), /unknown|reconcil/i);
  assert.equal(calls.filter((url) => url.endsWith('/api/native-channel/pilot-activation')).length, 1);
});
