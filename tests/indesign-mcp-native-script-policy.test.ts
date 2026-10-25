import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { addZeroDocumentGuard, verifyNativeScriptHash } from '../tools/indesign-mcp/native-script-policy.mjs';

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
