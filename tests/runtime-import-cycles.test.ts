import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkRuntimeImportCycles } from '../scripts/check-toolchain-hygiene.ts';

function createFixture(t: test.TestContext, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'folioweave-scc-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = join(root, relativePath);
    mkdirSync(join(fullPath, '..'), { recursive: true });
    writeFileSync(fullPath, content, 'utf8');
  }

  return root;
}

test('acyclic server and r01 graph passes runtime-import-cycles check', (t) => {
  const root = createFixture(t, {
    'src/server/leaf.ts': 'export const leaf = 1;\n',
    'src/server/mid.ts': "import { leaf } from './leaf.ts';\nexport const mid = leaf + 1;\n",
    'r01/route.ts': "import { mid } from '../src/server/mid.ts';\nexport const route = mid;\n",
  });

  const issues = checkRuntimeImportCycles(root);
  assert.deepEqual(issues, []);
});

test('type-only cycles and commented imports are excluded from runtime-import-cycles', (t) => {
  const root = createFixture(t, {
    'src/server/a.ts': [
      "import type { BType } from './b.ts';",
      "export type { BType } from './b.ts';",
      "// import { bVal } from './b.ts';",
      "/* import { bVal } from './b.ts'; */",
      'export const tpl = `\nimport { bVal } from "./b.ts";\n`;',
      'export type AType = { b?: BType };',
      'export const aVal = 1;',
    ].join('\n'),
    'src/server/b.ts': [
      "import { type AType } from './a.ts';",
      "export { type AType } from './a.ts';",
      'export type BType = { a?: AType };',
      'export const bVal = 2;',
    ].join('\n'),
  });

  const issues = checkRuntimeImportCycles(root);
  assert.deepEqual(issues, []);
});

test('detects 2-file and 3-file multi-hop runtime import cycles with shortest path', (t) => {
  const root = createFixture(t, {
    'src/server/a.ts': "import { b } from './b.ts';\nexport const a = b;\n",
    'src/server/b.ts': "import { c } from './c.ts';\nexport const b = c;\n",
    'src/server/c.ts': "import { a } from './a.ts';\nexport const c = a;\n",
    'r01/x.ts': "import { y } from './y.ts';\nexport const x = y;\n",
    'r01/y.ts': "export * from './x.ts';\nexport const y = 1;\n",
  });

  const issues = checkRuntimeImportCycles(root);
  assert.equal(issues.length, 2);
  assert.equal(issues[0].invariant, 'runtime-import-cycles');
  assert.match(issues[0].message, /r01\/x\.ts -> r01\/y\.ts -> r01\/x\.ts/);
  assert.equal(issues[1].invariant, 'runtime-import-cycles');
  assert.match(issues[1].message, /src\/server\/a\.ts -> src\/server\/b\.ts -> src\/server\/c\.ts -> src\/server\/a\.ts/);
});

test('detects mixed runtime/type specifiers, default+type imports, and self-loops', (t) => {
  const root = createFixture(t, {
    'src/server/mixed-a.ts': "import { type Foo, bVal } from './mixed-b.ts';\nexport type Bar = Foo;\nexport default bVal;\n",
    'src/server/mixed-b.ts': "import aDefault, { type Bar } from './mixed-a.ts';\nexport type Foo = Bar;\nexport const bVal = aDefault;\n",
    'src/server/self.ts': "import { selfVal } from './self.ts';\nexport const selfVal = 1;\n",
  });

  const issues = checkRuntimeImportCycles(root);
  assert.equal(issues.length, 2);
  assert.match(issues[0].message, /src\/server\/mixed-a\.ts -> src\/server\/mixed-b\.ts -> src\/server\/mixed-a\.ts/);
  assert.match(issues[1].message, /src\/server\/self\.ts -> src\/server\/self\.ts/);
});

test('repository src/server and r01 pass runtime-import-cycles with zero SCCs', () => {
  const issues = checkRuntimeImportCycles(process.cwd());
  assert.deepEqual(issues, []);
});
