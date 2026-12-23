import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { discoverUnitTestFiles } from '../scripts/run-unit-tests.ts';

const repositoryRoot = process.cwd();
const committed = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
  cwd: repositoryRoot,
  encoding: 'utf8',
}).split('\0').filter(Boolean);
const expected = committed
  .filter((path) => !/(?:^|\/)(?:node_modules|dist|build|coverage|\.cache|cache|generated|fixtures|helpers|e2e|playwright)(?:\/|$)/i.test(path))
  .filter((path) => /^tests\/[^/]+\.test\.ts$/.test(path)
    || /^packages\/[^/]+\/src\/.+\.test\.ts$/.test(path))
  .sort((left, right) => left < right ? -1 : left > right ? 1 : 0);

test('default test discovery includes the complete intended tracked inventory in stable order', () => {
  const discovered = discoverUnitTestFiles(repositoryRoot);
  assert.deepEqual(discovered, expected);
  assert.equal(discovered.length, 101);
  assert.ok(discovered.includes('packages/design-dna/src/correctness-regression.test.ts'));
  assert.equal(discovered.filter((path) => /^tests\/[^/]+\.test\.ts$/.test(path)).length, 100);
});

test('discovery excludes support, fixtures, generated, cache, and Playwright files while admitting future package source tests', () => {
  const temporaryRoot = mkdtempSync(join(tmpdir(), 'folioweave-discovery-'));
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
    for (const path of paths) {
      const absolute = join(temporaryRoot, path);
      mkdirSync(join(absolute, '..'), { recursive: true });
      writeFileSync(absolute, '');
    }
    execFileSync('git', ['init', '-q'], { cwd: temporaryRoot });
    execFileSync('git', ['add', '-f', '--', ...paths], { cwd: temporaryRoot });
    assert.deepEqual(discoverUnitTestFiles(temporaryRoot), [
      'packages/demo/src/new-regression.test.ts',
      'tests/keep.test.ts',
    ]);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});
