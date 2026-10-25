import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import test from 'node:test';

const dir = path.resolve('tools/native-inspector/discovery-candidate');
async function runCandidate(options: { count?: number; throwCount?: boolean; fetchFailure?: boolean } = {}) {
  const source = await readFile(path.join(dir, 'main.js'), 'utf8');
  const nodes: Record<string, any> = { ticket: { value: JSON.stringify({ protocolVersion: 'folio-native-host-discovery-v1', capability: 'discover-host-runtime',
    sessionId: '12345678-1234-4234-8234-123456789abc', requestId: '22345678-1234-4234-8234-123456789abc', credential: 'a'.repeat(43),
    issuedAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 50000).toISOString(), expectedHostVersion: '21.0.0', expectedUxpVersion: 'uxp-9.3.0-local' }) },
    discover: { disabled: false, addEventListener(_event: string, callback: () => Promise<void>) { this.click = callback; } }, status: { textContent: '' } };
  let click: (() => Promise<void>) | undefined; let fetches = 0; let sent: any; let documentPropertiesRead = 0;
  nodes.discover.addEventListener = (_event: string, callback: () => Promise<void>) => { click = callback; };
  const documents = Object.defineProperty({}, 'length', { get() { if (options.throwCount) throw new Error('getter failure'); return options.count ?? 0; } });
  const app = Object.defineProperty({ documents }, 'activeDocument', { get() { documentPropertiesRead += 1; throw new Error('must not read'); } });
  const context = { require(name: string) { if (name === 'indesign') return { app }; if (name === 'uxp') return { entrypoints: { setup(value: any) { value.panels.hostDiscoveryPanel.create({ querySelector(selector: string) { return nodes[selector.slice(1)]; } }); } }, host: { name: 'InDesign', version: '21.0.0' }, versions: { uxp: 'uxp-9.3.0-local' } }; throw new Error('unexpected module'); },
    fetch: async (_url: string, init: any) => { fetches += 1; sent = JSON.parse(init.body); if (options.fetchFailure) throw new Error('simulated disconnect'); return { ok: true }; }, Date, JSON, Number, String, Object, Array, Math };
  vm.runInNewContext(source, context, { timeout: 1000 });
  assert.ok(click); await click!(); return { fetches, sent, status: nodes.status.textContent, documentPropertiesRead, click: click! };
}
test('candidate sends one zero-document report and never reads document properties', async () => {
  const result = await runCandidate(); assert.equal(result.fetches, 1); assert.equal(result.sent.openDocumentCount, 0);
  assert.equal(result.sent.uxpRuntimeVersion, 'uxp-9.3.0-local', 'raw UXP value is preserved without normalization');
  assert.equal('docs' in result.sent, false); assert.equal('documentName' in result.sent, false); assert.equal(result.documentPropertiesRead, 0);
  await result.click(); assert.equal(result.fetches, 1);
});
test('candidate refuses nonzero count and count getter failure before fetch', async () => {
  assert.equal((await runCandidate({ count: 1 })).fetches, 0);
  assert.equal((await runCandidate({ count: 2 })).fetches, 0);
  const failure = await runCandidate({ throwCount: true }); assert.equal(failure.fetches, 0); assert.match(failure.status, /could not be confirmed/i);
});
test('candidate does not retry after an uncertain network outcome', async () => {
  const result = await runCandidate({ fetchFailure: true }); assert.equal(result.fetches, 1); assert.match(result.status, /outcome unknown/i);
  await result.click(); assert.equal(result.fetches, 1);
});
test('manifest pins the sole network permission to numeric loopback port 3000', async () => {
  const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.requiredPermissions.network.domains, ['http://127.0.0.1:3000']);
});

test('reviewed operator-console inventory matches the complete discovery candidate bytes', async () => {
  const expected = {
    'manifest.json': 'a7114aa1aa64229e214883555d9b110370d4666527524728f63730371852abf7',
    'index.html': '6bca57f677183bf40dfef52b0b9cdf96b156c3847af4862ef0ec706b5129e19a',
    'main.js': '8991a59a9938845d32bf7fdf304207e40030aa5a9aac586d0a813f21d6409f54',
  };
  for (const [file, hash] of Object.entries(expected)) {
    const bytes = await readFile(path.join(dir, file));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hash, `${file} changed from reviewed operator inventory`);
  }
});
