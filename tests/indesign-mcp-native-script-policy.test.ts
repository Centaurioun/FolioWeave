import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { addZeroDocumentGuard, extractUpstreamReadOnlyScript, verifyNativeScriptHash } from '../tools/indesign-mcp/native-script-policy.mjs';
import { UPSTREAM_READ_ONLY_SCRIPT_SHA256S } from '../tools/indesign-mcp/guard.mjs';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

test('native boundary accepts only the exact pinned read-only MCP script and guards zero documents in the same host call', () => {
  const approved = 'JSON.stringify(app.documents.length);';
  const expectedSha256 = digest(approved);
  assert.equal(verifyNativeScriptHash(approved, expectedSha256), true);
  assert.equal(addZeroDocumentGuard(approved), `if (app.documents.length !== 0) throw new Error("FolioWeave zero-document guard refused native dispatch");\n${approved}`);
});

test('native boundary rejects altered scripts and absent allowlist hashes before runner dispatch', () => {
  assert.throws(() => verifyNativeScriptHash('app.documents.add();', digest('app.documents.length;')), /unapproved native script/);
  assert.throws(() => verifyNativeScriptHash('app.documents.length;', ''), /unapproved native script/);
});

test('native boundary accepts only a member of the exact reviewed read-only script hash set', () => {
  const fontList = 'JSON.stringify(app.fonts.length);';
  const approved = [digest('JSON.stringify(app.documents.length);'), digest(fontList)];
  assert.equal(verifyNativeScriptHash(fontList, approved), true);
  assert.throws(() => verifyNativeScriptHash('app.documents.add();', approved), /unapproved native script/);
});

test('native boundary contains only the two source-pinned read-only script hashes', () => {
  assert.equal(UPSTREAM_READ_ONLY_SCRIPT_SHA256S.length, 2);
  assert.equal(UPSTREAM_READ_ONLY_SCRIPT_SHA256S.every(hash => /^[a-f0-9]{64}$/.test(hash)), true);
});

test('read-only script extraction fails closed when a pinned handler method shape drifts', () => {
  const source = 'async listFonts(_args, _extra) { const code = `JSON.stringify(app.fonts);`; const response = await this.executor.execute(code); return response; }';
  assert.equal(extractUpstreamReadOnlyScript(source, 'listFonts'), 'JSON.stringify(app.fonts);');
  assert.throws(() => extractUpstreamReadOnlyScript(source.replace('listFonts', 'listFaces'), 'listFonts'), /pinned handler shape mismatch/);
  assert.throws(() => extractUpstreamReadOnlyScript(source, 'constructor'), /unapproved handler method/);
});
