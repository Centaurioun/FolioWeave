import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { discoverUnitTestFiles, runTestProcess } from '../scripts/run-unit-tests.ts';

const repositoryRoot = process.cwd();
const baseline = '843dcdb4798126bd9f04c006ac994943386138be';
const baselineRootTests = execFileSync('git', ['ls-tree', '-r', '--name-only', baseline], {
  cwd: repositoryRoot,
  encoding: 'utf8',
}).split('\n').filter((path) => /^tests\/[^/]+\.test\.ts$/.test(path));
const packageRegression = 'packages/design-dna/src/correctness-regression.test.ts';
const discoveryRegression = 'tests/test-discovery-regression.test.ts';
const sortPaths = (paths: string[]) => paths.sort((left, right) => left < right ? -1 : left > right ? 1 : 0);

function createSyntheticRepository(files: string[], addOrder = files): string {
  const root = mkdtempSync(join(tmpdir(), 'folioweave-discovery-'));
  for (const path of files) {
    const absolute = join(root, path);
    mkdirSync(join(absolute, '..'), { recursive: true });
    writeFileSync(absolute, '');
  }
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '-f', '--', ...addOrder], { cwd: root });
  return root;
}

test('default test discovery includes the complete intended tracked inventory in stable order', () => {
  const discovered = discoverUnitTestFiles(repositoryRoot);
  assert.equal(baselineRootTests.length, 99);
  assert.deepEqual(discovered, sortPaths([...baselineRootTests, packageRegression, discoveryRegression]));
  assert.ok(discovered.includes(packageRegression));
  assert.ok(discovered.includes(discoveryRegression));
});

test('discovery excludes support, fixtures, generated, cache, and Playwright files while admitting future package source tests', () => {
  let temporaryRoot: string | undefined;
  try {
    const paths = [
      'tests/keep.test.ts',
      'tests/e2e/not-unit.test.ts',
      'tests/helpers/support.test.ts',
      'tests/fixtures/sample.test.ts',
      'packages/demo/src/new-regression.test.ts',
      'packages/demo/src/e2e/browser.test.ts',
      'packages/demo/src/support.ts',
      'packages/demo/test/not-source.test.ts',
      'packages/demo/dist/generated.test.ts',
      'node_modules/demo/cache.test.ts',
      'tests/e2e/browser.spec.ts',
    ];
    temporaryRoot = createSyntheticRepository(paths);
    assert.deepEqual(discoverUnitTestFiles(temporaryRoot), [
      'packages/demo/src/new-regression.test.ts',
      'tests/keep.test.ts',
    ]);
  } finally {
    if (temporaryRoot) rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('equivalent repositories discover the same order regardless of index-add order', () => {
  const files = ['tests/zeta.test.ts', 'tests/alpha.test.ts', 'tests/middle.test.ts'];
  const first = createSyntheticRepository(files, files);
  const second = createSyntheticRepository(files, [...files].reverse());
  try {
    assert.deepEqual(discoverUnitTestFiles(first), ['tests/alpha.test.ts', 'tests/middle.test.ts', 'tests/zeta.test.ts']);
    assert.deepEqual(discoverUnitTestFiles(second), discoverUnitTestFiles(first));
  } finally {
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});

test('tracked test files deleted from the worktree are not passed to the runner', () => {
  const root = createSyntheticRepository(['tests/present.test.ts', 'tests/deleted.test.ts']);
  try {
    rmSync(join(root, 'tests/deleted.test.ts'));
    assert.deepEqual(discoverUnitTestFiles(root), ['tests/present.test.ts']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the runner reports a failing child test process as a failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'folioweave-runner-'));
  try {
    assert.equal(runTestProcess(process.execPath, ['-e', 'process.exit(23)'], root), 23);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
