import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import { activationScopeDigest, targetScopeDigest } from '../packages/native-bridge/src/host-channel-protocol.ts';

const root = process.cwd();
const manifest = JSON.parse(readFileSync(join(root, 'tools/native-inspector/channel-candidate/manifest.json'), 'utf8')) as Record<string, any>;
const html = readFileSync(join(root, 'tools/native-inspector/channel-candidate/index.html'), 'utf8');
const source = readFileSync(join(root, 'tools/native-inspector/channel-candidate/main.js'), 'utf8');

function setup(documents: unknown[] | Record<string, unknown> | null | undefined, host = { name: 'InDesign', version: '21.0.0' }, versions = { uxp: '8.0.0' }, documentsGetter?: () => unknown) {
  const elements: Record<string, any> = {};
  for (const id of ['ticket', 'send', 'status']) elements[id] = { value: '', textContent: '', disabled: false, handlers: {}, addEventListener(event: string, handler: Function) { this.handlers[event] = handler; } };
  let panels: Record<string, any> = {};
  const calls: unknown[] = [];
  const collection = Array.isArray(documents)
    ? { get length() { return documents.length; }, item(index: number) { return documents[index]; } }
    : documents;
  const app = { get documents() { return documentsGetter ? documentsGetter() : collection; } };
  const sandbox = {
    document: { getElementById(id: string) { return elements[id]; } },
    require(specifier: string) {
      if (specifier === 'indesign') return { app };
      if (specifier === 'uxp') return { entrypoints: { setup(config: any) { panels = config.panels; } }, host, versions };
      throw new Error(`Unapproved module: ${specifier}`);
    },
    fetch: (...args: unknown[]) => { calls.push(args); return Promise.resolve({ ok: true, status: 200, json: async () => ({ accepted: true }) }); },
    Promise, JSON, String, Number, Object, Array, RegExp, Error, Date, Math,
  };
  runInNewContext(source, sandbox, { timeout: 1000 });
  return { elements, panels, calls };
}

function ticket() {
  const now = Date.now();
  const target = { projectId: 'p1', fileId: 'f1', sourceArtifactId: 'a1', sourceSha256: 'a'.repeat(64), derivativeArtifactId: 'd1', derivativeSha256: 'b'.repeat(64), jobId: 'j1', issuePlanId: 'ip1', issuePlanVersion: 2, issuePlanDigest: 'c'.repeat(64), materializationId: 'm1', expectedPath: '/derivative.idml' };
  const ticket = {
    protocolVersion: 'folio-native-host-channel-v1', sessionId: '1'.repeat(32), requestId: '11111111-1111-4111-8111-111111111111', nonce: '2'.repeat(64),
    targetScopeDigest: targetScopeDigest(target), pluginSha256: 'd'.repeat(64), capabilities: ['read-document-identity', 'read-document-state'],
    expectedHostVersion: '21.0.0', expectedUxpVersion: '8.0.0',
    issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 30_000).toISOString(), credential: 'A'.repeat(43), target,
  };
  return { ...ticket, activationScopeDigest: activationScopeDigest(ticket) };
}

test('manifest is InDesign only with exactly one fixed loopback network permission', () => {
  assert.equal(manifest.manifestVersion, 5);
  assert.deepEqual(manifest.host, { app: 'ID', minVersion: '18.5.0' });
  assert.equal(manifest.main, 'index.html');
  assert.deepEqual(manifest.entrypoints, [{ type: 'panel', id: 'nativeHostChannelPanel', label: { default: 'Native Host Channel' } }]);
  assert.match(source, /entrypoints\.setup\s*\(\s*\{\s*panels\s*:/);
  assert.match(source, /nativeHostChannelPanel\s*:\s*\{\s*create\s*\(rootNode\)/);
  assert.match(html, /<script src="main\.js"><\/script>/);
  assert.deepEqual(manifest.requiredPermissions?.network?.domains, ['http://127.0.0.1:3000']);
  assert.deepEqual(Object.keys(manifest.requiredPermissions).sort(), ['network']);
});

test('panel requires an explicit action and bounds pasted ticket input', () => {
  assert.match(html, /<textarea[^>]+maxlength="16384"/);
  assert.match(html, /type="button"/);
  assert.match(html, /id="send"/);
  assert.match(source, /addEventListener\('click'/);
});

test('no request is made on load; one valid click sends one fixed authenticated POST and claims an untrusted report', async () => {
  const context = setup([{ id: 27, fullName: '/derivative.idml', filePath: '/derivative.idml', saved: true, modified: false }]);
  assert.equal(context.calls.length, 0);
  context.panels.nativeHostChannelPanel.create({ getElementById(id: string) { return context.elements[id]; } });
  assert.equal(context.calls.length, 0);
  context.elements.ticket.value = JSON.stringify(ticket());
  context.elements.send.handlers.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.calls.length, 1);
  const [url, options] = context.calls[0] as [string, any];
  assert.equal(url, 'http://127.0.0.1:3000/api/native-channel/report');
  assert.equal(options.method, 'POST');
  assert.equal(options.headers.Authorization, `Bearer ${ticket().credential}`);
  assert.equal(options.headers['Content-Type'], 'application/json');
  const body = JSON.parse(options.body);
  assert.equal(body.classification, 'authenticated-transport-session-report-untrusted');
  assert.equal(body.protocolVersion, 'folio-native-host-channel-v1');
  assert.equal(body.sessionId, ticket().sessionId);
  assert.equal(body.requestId, ticket().requestId);
  assert.equal(body.nonce, ticket().nonce);
  assert.equal(body.activationScopeDigest, ticket().activationScopeDigest);
  assert.deepEqual(body.capabilities, ticket().capabilities);
  assert.deepEqual(body.target, ticket().target);
  assert.deepEqual(body.docs, [{ id: '27', fullName: '/derivative.idml', filePath: '/derivative.idml', saved: true, modified: false }]);
  assert.equal('editorialContent' in body, false);
});

test('invalid ticket and second click never cause extra requests', async () => {
  const context = setup([{ id: 27, fullName: '/derivative.idml', filePath: '/derivative.idml', saved: true, modified: false }]);
  context.panels.nativeHostChannelPanel.create({ getElementById(id: string) { return context.elements[id]; } });
  context.elements.ticket.value = '{"protocolVersion":"wrong"}';
  context.elements.send.handlers.click();
  context.elements.ticket.value = JSON.stringify(ticket());
  context.elements.send.handlers.click();
  context.elements.send.handlers.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.calls.length, 1);
});

test('ambiguous or nonmatching host file values never leave the panel', async () => {
  const fileLike = { name: 'derivative.idml', isFile: true, toString() { return '/derivative.idml'; } };
  const cases: Array<{ name: string; document: Record<string, unknown> }> = [
    { name: 'IDML imported as Untitled', document: { id: 27, fullName: 'Untitled-1', filePath: 'Untitled-1', saved: false, modified: false } },
    { name: 'unsaved document', document: { id: 27, fullName: '/derivative.idml', filePath: '/derivative.idml', saved: false, modified: false } },
    { name: 'modified document', document: { id: 27, fullName: '/derivative.idml', filePath: '/derivative.idml', saved: true, modified: true } },
    { name: 'null fullName and filePath', document: { id: 27, fullName: null, filePath: null, saved: true, modified: false } },
    { name: 'UXP File objects with plausible string coercion', document: { id: 27, fullName: fileLike, filePath: fileLike, saved: true, modified: false } },
    { name: 'Promise-based file properties', document: { id: 27, fullName: Promise.resolve('/derivative.idml'), filePath: Promise.resolve('/derivative.idml'), saved: true, modified: false } },
    { name: 'File objects without a usable native path', document: { id: 27, fullName: { name: 'derivative.idml', isFile: true }, filePath: { name: 'derivative.idml', isFile: true }, saved: true, modified: false } },
    { name: 'same basename at a different path', document: { id: 27, fullName: '/elsewhere/derivative.idml', filePath: '/elsewhere/derivative.idml', saved: true, modified: false } },
    { name: 'path with trailing separator', document: { id: 27, fullName: '/derivative.idml/', filePath: '/derivative.idml/', saved: true, modified: false } },
    { name: 'path with dot-segment alias', document: { id: 27, fullName: '/tmp/../derivative.idml', filePath: '/tmp/../derivative.idml', saved: true, modified: false } },
    { name: 'one exact path and one different path', document: { id: 27, fullName: '/derivative.idml', filePath: '/elsewhere/derivative.idml', saved: true, modified: false } },
  ];

  for (const item of cases) {
    const context = setup([item.document]);
    context.panels.nativeHostChannelPanel.create({ getElementById(id: string) { return context.elements[id]; } });
    context.elements.ticket.value = JSON.stringify(ticket());
    context.elements.send.handlers.click();
    context.elements.send.handlers.click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(context.calls.length, 0, `${item.name} must not dispatch a report`);
    assert.equal(context.elements.status.textContent, 'Open document identity and saved state could not be verified; no report was sent.');
  }
});

test('IDML import state remains unmeasured: Untitled, unsaved, modified, and throwing properties fail closed', async () => {
  const base = { id: 27, fullName: '/derivative.idml', filePath: '/derivative.idml', saved: true, modified: false };
  const cases: Array<{ name: string; document: object }> = [
    { name: 'IDML import renamed to Untitled', document: { ...base, fullName: 'Untitled-1', filePath: 'Untitled-1', saved: false } },
    { name: 'IDML import retains filename but reports unsaved', document: { ...base, saved: false } },
    { name: 'IDML import retains path but reports modified', document: { ...base, modified: true } },
    { name: 'fullName getter throws', document: Object.defineProperty({ ...base }, 'fullName', { get() { throw new Error('unavailable'); } }) },
    { name: 'filePath getter throws', document: Object.defineProperty({ ...base }, 'filePath', { get() { throw new Error('unavailable'); } }) },
    { name: 'saved getter throws', document: Object.defineProperty({ ...base }, 'saved', { get() { throw new Error('unavailable'); } }) },
    { name: 'modified getter throws', document: Object.defineProperty({ ...base }, 'modified', { get() { throw new Error('unavailable'); } }) },
  ];
  for (const item of cases) {
    const context = setup([item.document]);
    context.panels.nativeHostChannelPanel.create({ getElementById(id: string) { return context.elements[id]; } });
    context.elements.ticket.value = JSON.stringify(ticket());
    context.elements.send.handlers.click();
    context.elements.send.handlers.click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(context.calls.length, 0, `${item.name} must not dispatch`);
    assert.equal(context.elements.status.textContent, 'Open document identity and saved state could not be verified; no report was sent.');
  }
});

test('host document properties are read once and a successful IDML-shaped claim stays untrusted', async () => {
  const reads: Record<string, number> = { id: 0, fullName: 0, filePath: 0, saved: 0, modified: 0 };
  const observed = <K extends keyof typeof reads>(key: K, value: unknown): PropertyDescriptor => ({
    get() { reads[key] += 1; return value; },
    enumerable: true,
  });
  const document = Object.defineProperties({}, {
    id: observed('id', 27),
    fullName: observed('fullName', '/derivative.idml'),
    filePath: observed('filePath', '/derivative.idml'),
    saved: observed('saved', true),
    modified: observed('modified', false),
  });
  const context = setup([document]);
  context.panels.nativeHostChannelPanel.create({ getElementById(id: string) { return context.elements[id]; } });
  context.elements.ticket.value = JSON.stringify(ticket());
  context.elements.send.handlers.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reads, { id: 1, fullName: 1, filePath: 1, saved: 1, modified: 1 });
  assert.equal(context.calls.length, 1);
  const report = JSON.parse((context.calls[0] as [string, any])[1].body);
  assert.equal(report.classification, 'authenticated-transport-session-report-untrusted');
  assert.deepEqual(report.docs, [{ id: '27', fullName: '/derivative.idml', filePath: '/derivative.idml', saved: true, modified: false }]);
  assert.equal(report.nativeIdentityVerified, undefined);
  assert.equal(report.nativeProofAllowed, undefined);
});

test('multiple or unexpected open documents are rejected without selecting a frontmost document', async () => {
  const context = setup([
    { id: 27, fullName: '/derivative.idml', filePath: '/derivative.idml', saved: true, modified: false },
    { id: 28, fullName: '/unexpected.indd', filePath: '/unexpected.indd', saved: true, modified: false },
  ]);
  context.panels.nativeHostChannelPanel.create({ getElementById(id: string) { return context.elements[id]; } });
  context.elements.ticket.value = JSON.stringify(ticket());
  context.elements.send.handlers.click();
  context.elements.send.handlers.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.calls.length, 0);
  assert.equal(context.elements.status.textContent, 'Open document identity and saved state could not be verified; no report was sent.');
  assert.doesNotMatch(source, /activeDocument|frontmost/i);
});

test('document collection access failures refuse locally without dispatch or retry', async () => {
  const cases: Array<{ name: string; documents: unknown }> = [
    { name: 'missing collection', documents: undefined },
    { name: 'unavailable collection', documents: null },
    { name: 'length getter throws', documents: Object.defineProperty({}, 'length', { get() { throw new Error('unavailable'); } }) },
    { name: 'item retrieval throws', documents: { length: 1, item() { throw new Error('unavailable'); } } },
  ];

  for (const item of cases) {
    const context = setup(item.documents as any);
    context.panels.nativeHostChannelPanel.create({ getElementById(id: string) { return context.elements[id]; } });
    context.elements.ticket.value = JSON.stringify(ticket());
    context.elements.send.handlers.click();
    context.elements.send.handlers.click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(context.calls.length, 0, `${item.name} must not dispatch`);
    assert.equal(context.elements.status.textContent, 'Open document identity and saved state could not be verified; no report was sent.');
    assert.doesNotMatch(context.elements.status.textContent, /native-app-verified/);
  }
  const getterContext = setup(undefined, undefined, undefined, () => { throw new Error('unavailable'); });
  getterContext.panels.nativeHostChannelPanel.create({ getElementById(id: string) { return getterContext.elements[id]; } });
  getterContext.elements.ticket.value = JSON.stringify(ticket());
  getterContext.elements.send.handlers.click();
  getterContext.elements.send.handlers.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(getterContext.calls.length, 0, 'throwing app.documents getter must not dispatch');
  assert.equal(getterContext.elements.status.textContent, 'Open document identity and saved state could not be verified; no report was sent.');
});

test('document ID must be an actual safe nonnegative integer', async () => {
  const cases: Array<{ name: string; id: unknown }> = [
    { name: 'object ID', id: { value: 27 } },
    { name: 'Promise ID', id: Promise.resolve(27) },
    { name: 'unsafe integer ID', id: Number.MAX_SAFE_INTEGER + 1 },
    { name: 'fractional ID', id: 27.5 },
    { name: 'negative ID', id: -1 },
    { name: 'nonfinite ID', id: Infinity },
    { name: 'NaN ID', id: NaN },
  ];
  for (const item of cases) {
    const context = setup([{ id: item.id, fullName: '/derivative.idml', filePath: '/derivative.idml', saved: true, modified: false }]);
    context.panels.nativeHostChannelPanel.create({ getElementById(id: string) { return context.elements[id]; } });
    context.elements.ticket.value = JSON.stringify(ticket());
    context.elements.send.handlers.click();
    context.elements.send.handlers.click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(context.calls.length, 0, `${item.name} must not dispatch`);
    assert.equal(context.elements.status.textContent, 'Open document identity and saved state could not be verified; no report was sent.');
    assert.doesNotMatch(context.elements.status.textContent, /native-app-verified/);
  }
  const getterDocument = Object.defineProperties({}, {
    id: { get() { throw new Error('unavailable'); } },
    fullName: { value: '/derivative.idml' },
    filePath: { value: '/derivative.idml' },
    saved: { value: true },
    modified: { value: false },
  });
  const getterContext = setup([getterDocument]);
  getterContext.panels.nativeHostChannelPanel.create({ getElementById(id: string) { return getterContext.elements[id]; } });
  getterContext.elements.ticket.value = JSON.stringify(ticket());
  getterContext.elements.send.handlers.click();
  getterContext.elements.send.handlers.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(getterContext.calls.length, 0);
  assert.equal(getterContext.elements.status.textContent, 'Open document identity and saved state could not be verified; no report was sent.');
  assert.doesNotMatch(getterContext.elements.status.textContent, /native-app-verified/);
});

test('valid numeric document ID with exact path and state remains reportable', async () => {
  const context = setup([{ id: 0, fullName: '/derivative.idml', filePath: '/derivative.idml', saved: true, modified: false }]);
  context.panels.nativeHostChannelPanel.create({ getElementById(id: string) { return context.elements[id]; } });
  context.elements.ticket.value = JSON.stringify(ticket());
  context.elements.send.handlers.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.calls.length, 1);
  const body = JSON.parse((context.calls[0] as [string, any])[1].body);
  assert.deepEqual(body.docs, [{ id: '0', fullName: '/derivative.idml', filePath: '/derivative.idml', saved: true, modified: false }]);
  assert.equal(body.classification, 'authenticated-transport-session-report-untrusted');
});

test('source contains no arbitrary host commands, file access, retry logic, or non-loopback network destination', () => {
  assert.doesNotMatch(source, /\.open\s*\(|\.close\s*\(|\.save\s*\(|\.export\s*\(|eval\s*\(|Function\s*\(/i);
  assert.doesNotMatch(source, /localFileSystem|\.fs\b|XMLHttpRequest|WebSocket|setTimeout|setInterval/i);
  assert.match(source, /http:\/\/127\.0\.0\.1:3000\/api\/native-channel\/report/);
  assert.match(source, /authenticated-transport-session-report-untrusted/);
});
