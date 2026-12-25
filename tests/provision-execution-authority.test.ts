import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { provisionExecutionAuthority } from '../tools/native-inspector/provision-execution-authority.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';

const confirm = '--confirm-initialize-execution-authority';
function directory(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fw-provision-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('explicit provisioning creates a usable store once and refuses reuse', t => {
  const root = directory(t);
  assert.throws(() => provisionExecutionAuthority(['--data-root', root]));
  assert.deepEqual(readdirSync(root), []);
  provisionExecutionAuthority(['--data-root', root, confirm]);
  const store = openExecutionAuthority({ dataRoot: root });
  store.close();
  const db = join(root, 'execution-authority-v1.sqlite');
  const before = readFileSync(db);
  assert.throws(() => provisionExecutionAuthority(['--data-root', root, confirm]), /empty/);
  assert.deepEqual(readFileSync(db), before);
});

test('rejects relative, symlink, nonprivate and populated roots without changes', t => {
  const root = directory(t);
  assert.throws(() => provisionExecutionAuthority(['--data-root', '.', confirm]));
  const link = join(root, 'link');
  symlinkSync(root, link);
  assert.throws(() => provisionExecutionAuthority(['--data-root', link, confirm]));
  const child = join(root, 'child');
  // A separate existing file also verifies that unrelated contents survive.
  writeFileSync(child, 'preserve');
  assert.throws(() => provisionExecutionAuthority(['--data-root', root, confirm]));
  assert.equal(readFileSync(child, 'utf8'), 'preserve');
  const publicRoot = directory(t);
  chmodSync(publicRoot, 0o755);
  assert.throws(() => provisionExecutionAuthority(['--data-root', publicRoot, confirm]), /private/);
  assert.deepEqual(readdirSync(publicRoot), []);
});
