import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  discoverUnitTestFiles,
  filterBrowserTestFiles,
  getProcessIsolationFlag,
  isBrowserTestFile,
  parseConcurrency,
  parseRunnerOptions,
  parseShardSpec,
  runDiscoveredTests,
  runTestProcess,
  selectShardFiles,
  sortUniquePaths,
} from '../scripts/run-unit-tests.ts';

const repositoryRoot = process.cwd();
const packageRegression = 'packages/design-dna/src/correctness-regression.test.ts';
const discoveryRegression = 'tests/test-discovery-regression.test.ts';

function createRepository(files: string[], options: {
  ignored?: string[];
  symlinks?: string[];
  contents?: Record<string, string>;
} = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'folioweave-discovery-'));
  for (const path of files) {
    const absolute = join(root, path);
    mkdirSync(join(absolute, '..'), { recursive: true });
    if (options.symlinks?.includes(path)) symlinkSync('target.txt', absolute);
    else writeFileSync(absolute, options.contents?.[path]
      ?? (path === '.gitignore' ? `${options.ignored?.join('\n') ?? ''}\n` : ''));
  }
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '-f', '--', ...files.filter((path) => !options.ignored?.includes(path))], { cwd: root });
  return root;
}

test('all current root tests plus known package and discovery tests are covered without a frozen inventory', () => {
  const rootTests = readdirSync(join(repositoryRoot, 'tests'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.ts'))
    .map((entry) => `tests/${entry.name}`)
    .sort();
  const discovered = discoverUnitTestFiles(repositoryRoot);
  for (const path of rootTests) assert.ok(discovered.includes(path), `missing root test: ${path}`);
  assert.ok(discovered.includes(packageRegression));
  assert.ok(discovered.includes(discoveryRegression));
});

test('new root and package tests are discovered and run even when the old baseline object is unavailable', () => {
  const root = createRepository([
    'tests/new-root.test.ts',
    'packages/demo/src/new-package.test.ts',
  ], {
    contents: {
      'tests/new-root.test.ts': "import test from 'node:test'; test('new root test executes', () => {});",
      'packages/demo/src/new-package.test.ts': "import test from 'node:test'; test('new package test executes', () => {});",
    },
  });
  try {
    assert.deepEqual(discoverUnitTestFiles(root), [
      'packages/demo/src/new-package.test.ts',
      'tests/new-root.test.ts',
    ]);
    const result = runDiscoveredTests(root, (command, args, cwd) => {
      assert.equal(command, process.execPath);
      return runTestProcessForSyntheticFiles(args, cwd);
    });
    assert.equal(result, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function runTestProcessForSyntheticFiles(args: string[], cwd: string): number {
  const testFiles = args.slice(args.indexOf('--test') + 1);
  const environment = { ...process.env };
  delete environment.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [
    '--experimental-strip-types', '--test', '--test-reporter=tap', ...testFiles,
  ], {
    cwd,
    env: environment,
    encoding: 'utf8',
  });
  return result.status === 0 && /1\.\.2/.test(result.stdout) ? 0 : 1;
}

test('support, fixtures, generated/cache files, and E2E remain excluded', () => {
  const root = createRepository([
    'tests/keep.test.ts',
    'tests/e2e/browser.test.ts',
    'tests/helpers/support.test.ts',
    'tests/fixtures/sample.test.ts',
    'packages/demo/src/new-package.test.ts',
    'packages/demo/src/helpers/parser.test.ts',
    'packages/demo/src/generated/generated.test.ts',
    'packages/demo/dist/generated.test.ts',
    'packages/demo/src/cache/cache.test.ts',
  ]);
  try {
    assert.deepEqual(discoverUnitTestFiles(root), [
      'packages/demo/src/helpers/parser.test.ts',
      'packages/demo/src/new-package.test.ts',
      'tests/keep.test.ts',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('index enumeration order does not affect sorted discovery', () => {
  const files = ['tests/zeta.test.ts', 'tests/alpha.test.ts', 'tests/middle.test.ts'];
  const first = createRepository(files);
  const second = createRepository([...files].reverse());
  try {
    assert.deepEqual(discoverUnitTestFiles(first), ['tests/alpha.test.ts', 'tests/middle.test.ts', 'tests/zeta.test.ts']);
    assert.deepEqual(discoverUnitTestFiles(second), discoverUnitTestFiles(first));
  } finally {
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});

test('unstaged missing tracked tests fail closed while staged deletions are intentional exclusions', () => {
  const unexpected = createRepository(['tests/present.test.ts', 'tests/missing.test.ts']);
  const staged = createRepository(['tests/present.test.ts', 'tests/deleted.test.ts']);
  try {
    rmSync(join(unexpected, 'tests/missing.test.ts'));
    assert.throws(() => discoverUnitTestFiles(unexpected), /tracked test is missing from the worktree.*tests\/missing\.test\.ts/i);

    rmSync(join(staged, 'tests/deleted.test.ts'));
    execFileSync('git', ['add', '-u', '--', 'tests/deleted.test.ts'], { cwd: staged });
    assert.deepEqual(discoverUnitTestFiles(staged), ['tests/present.test.ts']);
  } finally {
    rmSync(unexpected, { recursive: true, force: true });
    rmSync(staged, { recursive: true, force: true });
  }
});

test('ignored intended test candidates and symlink tests fail with explicit diagnostics', () => {
  const ignored = createRepository(['.gitignore', 'tests/ignored.test.ts', 'tests/visible.test.ts'], {
    ignored: ['tests/ignored.test.ts'],
  });
  const linked = createRepository(['tests/linked.test.ts'], { symlinks: ['tests/linked.test.ts'] });
  try {
    assert.throws(() => discoverUnitTestFiles(ignored), /ignored test candidate.*tests\/ignored\.test\.ts/i);
    assert.throws(() => discoverUnitTestFiles(linked), /symlink test is not allowed.*tests\/linked\.test\.ts/i);
  } finally {
    rmSync(ignored, { recursive: true, force: true });
    rmSync(linked, { recursive: true, force: true });
  }
});

test('duplicate paths are reduced to one execution argument', () => {
  assert.deepEqual(sortUniquePaths(['tests/once.test.ts', 'tests/once.test.ts']), ['tests/once.test.ts']);
  const root = createRepository(['tests/once.test.ts']);
  try {
    let count = 0;
    const result = runDiscoveredTests(root, (_command, args) => {
      count = args.filter((arg) => arg === 'tests/once.test.ts').length;
      return 0;
    });
    assert.equal(result, 0);
    assert.equal(count, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('child failure propagates and a non-Git directory fails explicitly', () => {
  const root = createRepository(['tests/fail.test.ts']);
  const nonGit = mkdtempSync(join(tmpdir(), 'folioweave-no-git-'));
  try {
    assert.equal(runTestProcess(process.execPath, ['-e', 'process.exit(23)'], root), 23);
    assert.equal(runDiscoveredTests(root, () => 23), 23);
    assert.throws(() => discoverUnitTestFiles(nonGit), /test discovery requires a Git working tree/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(nonGit, { recursive: true, force: true });
  }
});

test('union of shards 1..N equals exact unsharded discoverUnitTestFiles inventory with zero overlap', () => {
  const discovered = discoverUnitTestFiles(repositoryRoot);
  assert.ok(discovered.length > 0, 'expected non-empty discovered unit test inventory');

  for (const total of [1, 2, 3, 4, 5]) {
    const combined: string[] = [];
    const seen = new Set<string>();
    for (let index = 1; index <= total; index += 1) {
      const shardFiles = selectShardFiles(discovered, { index, total });
      for (const file of shardFiles) {
        assert.equal(seen.has(file), false, `duplicate file "${file}" in shard ${index}/${total}`);
        seen.add(file);
        combined.push(file);
      }
    }
    assert.equal(combined.length, discovered.length, `shard total ${total} count mismatch`);
    assert.deepEqual(sortUniquePaths(combined), discovered, `shard total ${total} union mismatch`);
  }
});

test('shard partitioning uses deterministic round-robin indexing and handles totals larger than file count', () => {
  const files = ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts', 'tests/d.test.ts', 'tests/e.test.ts'];
  assert.deepEqual(selectShardFiles(files, { index: 1, total: 3 }), ['tests/a.test.ts', 'tests/d.test.ts']);
  assert.deepEqual(selectShardFiles(files, { index: 2, total: 3 }), ['tests/b.test.ts', 'tests/e.test.ts']);
  assert.deepEqual(selectShardFiles(files, { index: 3, total: 3 }), ['tests/c.test.ts']);

  const twoFiles = ['tests/a.test.ts', 'tests/b.test.ts'];
  const union: string[] = [];
  for (let index = 1; index <= 4; index += 1) {
    union.push(...selectShardFiles(twoFiles, { index, total: 4 }));
  }
  assert.deepEqual(sortUniquePaths(union), twoFiles);
  assert.deepEqual(selectShardFiles(twoFiles, { index: 3, total: 4 }), []);
});

test('invalid shard and concurrency parameters fail closed in parser and CLI', () => {
  for (const invalidShard of ['', '0/4', '5/4', '1/0', '0/0', '-1/4', '1/-4', '1.5/4', '1/4/2', 'abc', '1/', '/4', ' 1/4 ']) {
    assert.throws(() => parseShardSpec(invalidShard), /invalid shard/i, `expected failure for shard "${invalidShard}"`);
  }
  for (const invalidConcurrency of ['', '0', '-1', '1.5', 'abc', ' 2 ']) {
    assert.throws(() => parseConcurrency(invalidConcurrency), /invalid concurrency/i, `expected failure for concurrency "${invalidConcurrency}"`);
  }

  assert.deepEqual(parseRunnerOptions([], {}), { shard: undefined, concurrency: 1 });
  assert.deepEqual(parseRunnerOptions(['--', '--shard=2/4', '--concurrency=2'], {}), {
    shard: { index: 2, total: 4 },
    concurrency: 2,
  });
  assert.deepEqual(parseRunnerOptions(['--shard', '3/4', '--concurrency', '2'], {}), {
    shard: { index: 3, total: 4 },
    concurrency: 2,
  });
  assert.deepEqual(parseRunnerOptions([], { UNIT_TEST_SHARD: '1/3', UNIT_TEST_CONCURRENCY: '2' }), {
    shard: { index: 1, total: 3 },
    concurrency: 2,
  });
  assert.deepEqual(parseRunnerOptions(['--shard=2/3'], { UNIT_TEST_SHARD: '1/3' }), {
    shard: { index: 2, total: 3 },
    concurrency: 1,
  });

  assert.throws(() => parseRunnerOptions(['--unknown'], {}), /unknown unit test runner argument/i);
  assert.throws(() => parseRunnerOptions(['--shard'], {}), /missing value for --shard/i);
  assert.throws(() => parseRunnerOptions(['--concurrency'], {}), /missing value for --concurrency/i);
  assert.throws(() => parseRunnerOptions(['--shard=1/4', '--shard=2/4'], {}), /duplicate --shard/i);
  assert.throws(() => parseRunnerOptions(['--concurrency=1', '--concurrency=2'], {}), /duplicate --concurrency/i);
  assert.throws(() => parseRunnerOptions(['--shard='], {}), /invalid shard/i);

  const cliInvalid = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/run-unit-tests.ts', '--shard=5/4'],
    { cwd: repositoryRoot, encoding: 'utf8' },
  );
  assert.notEqual(cliInvalid.status, 0);
  assert.match(cliInvalid.stderr, /invalid shard index/i);

  const cliZeroTotal = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/run-unit-tests.ts', '--shard=1/0'],
    { cwd: repositoryRoot, encoding: 'utf8' },
  );
  assert.notEqual(cliZeroTotal.status, 0);
  assert.match(cliZeroTotal.stderr, /invalid shard total/i);
});

test('runDiscoveredTests preserves node --import tsx --test with process isolation and explicit concurrency', () => {
  assert.equal(getProcessIsolationFlag('22.23.3'), '--experimental-test-isolation=process');
  assert.equal(getProcessIsolationFlag('23.0.0'), '--test-isolation=process');

  const root = createRepository([
    'tests/alpha.test.ts',
    'tests/beta.test.ts',
    'tests/gamma.test.ts',
  ]);
  const emptyRepo = createRepository(['README.md']);
  try {
    let capturedArgs: string[] = [];
    const status = runDiscoveredTests(
      root,
      (command, args) => {
        assert.equal(command, process.execPath);
        capturedArgs = args;
        return 0;
      },
      { shard: { index: 1, total: 2 }, concurrency: 2 },
    );
    assert.equal(status, 0);
    assert.deepEqual(capturedArgs, [
      '--import',
      'tsx',
      getProcessIsolationFlag(),
      '--test-concurrency=2',
      '--test',
      'tests/alpha.test.ts',
      'tests/gamma.test.ts',
    ]);

    // Empty discovery must fail closed even when sharding is enabled
    let launchedEmpty = false;
    const emptyStatus = runDiscoveredTests(
      emptyRepo,
      () => {
        launchedEmpty = true;
        return 0;
      },
      { shard: { index: 1, total: 4 }, concurrency: 2 },
    );
    assert.equal(emptyStatus, 1);
    assert.equal(launchedEmpty, false);

    // Non-empty repo with shard index > discovered file count skips launch safely without empty --test invocation
    let launchedOvershard = false;
    const overshardStatus = runDiscoveredTests(
      root,
      () => {
        launchedOvershard = true;
        return 0;
      },
      { shard: { index: 4, total: 4 }, concurrency: 2 },
    );
    assert.equal(overshardStatus, 0);
    assert.equal(launchedOvershard, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(emptyRepo, { recursive: true, force: true });
  }
});

test('browser filter flags partition discovered unit tests cleanly and reject invalid combinations', () => {
  const discovered = discoverUnitTestFiles(repositoryRoot);
  const browserOnly = filterBrowserTestFiles(discovered, 'only');
  const withoutBrowser = filterBrowserTestFiles(discovered, 'exclude');

  assert.deepEqual(browserOnly, ['tests/file-download-security.test.ts']);
  assert.equal(isBrowserTestFile('tests/file-download-security.test.ts'), true);
  assert.equal(isBrowserTestFile('tests/core.test.ts'), false);
  assert.equal(withoutBrowser.includes('tests/file-download-security.test.ts'), false);
  assert.equal(withoutBrowser.length + browserOnly.length, discovered.length);
  assert.deepEqual(sortUniquePaths([...withoutBrowser, ...browserOnly]), discovered);
  assert.deepEqual(filterBrowserTestFiles(discovered), discovered);

  assert.deepEqual(parseRunnerOptions(['--exclude-browser'], {}), {
    shard: undefined,
    concurrency: 1,
    browserFilter: 'exclude',
  });
  assert.deepEqual(parseRunnerOptions(['--', '--browser-only', '--concurrency=2'], {}), {
    shard: undefined,
    concurrency: 2,
    browserFilter: 'only',
  });
  assert.deepEqual(parseRunnerOptions(['--exclude-browser', '--shard=2/4', '--concurrency=2'], {}), {
    shard: { index: 2, total: 4 },
    concurrency: 2,
    browserFilter: 'exclude',
  });

  assert.throws(() => parseRunnerOptions(['--exclude-browser', '--exclude-browser'], {}), /duplicate --exclude-browser/i);
  assert.throws(() => parseRunnerOptions(['--browser-only', '--browser-only'], {}), /duplicate --browser-only/i);
  assert.throws(() => parseRunnerOptions(['--exclude-browser', '--browser-only'], {}), /cannot combine --exclude-browser and --browser-only/i);
  assert.throws(() => parseRunnerOptions(['--browser-only', '--exclude-browser'], {}), /cannot combine --exclude-browser and --browser-only/i);

  const cliConflict = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/run-unit-tests.ts', '--exclude-browser', '--browser-only'],
    { cwd: repositoryRoot, encoding: 'utf8' },
  );
  assert.notEqual(cliConflict.status, 0);
  assert.match(cliConflict.stderr, /cannot combine --exclude-browser and --browser-only/i);
});

test('runDiscoveredTests applies browserFilter before sharding, fails closed on empty filter, and never installs Playwright inline', () => {
  const root = createRepository([
    'tests/alpha.test.ts',
    'tests/file-download-security.test.ts',
    'tests/gamma.test.ts',
  ]);
  const nonBrowserOnlyRepo = createRepository(['tests/alpha.test.ts']);
  const previousGithubActions = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = 'true';
  try {
    const excludeInvocations: string[][] = [];
    const excludeStatus = runDiscoveredTests(
      root,
      (_command, args) => {
        excludeInvocations.push(args);
        return 0;
      },
      { browserFilter: 'exclude', concurrency: 2 },
    );
    assert.equal(excludeStatus, 0);
    assert.equal(excludeInvocations.length, 1);
    assert.deepEqual(excludeInvocations[0].slice(excludeInvocations[0].indexOf('--test') + 1), [
      'tests/alpha.test.ts',
      'tests/gamma.test.ts',
    ]);

    const browserInvocations: string[][] = [];
    const browserStatus = runDiscoveredTests(
      root,
      (_command, args) => {
        browserInvocations.push(args);
        return 0;
      },
      { browserFilter: 'only', concurrency: 1 },
    );
    assert.equal(browserStatus, 0);
    assert.equal(browserInvocations.length, 1, 'runner must not invoke inline playwright install before tests');
    assert.deepEqual(browserInvocations[0].slice(browserInvocations[0].indexOf('--test') + 1), [
      'tests/file-download-security.test.ts',
    ]);

    let launchedEmptyFilter = false;
    const emptyFilterStatus = runDiscoveredTests(
      nonBrowserOnlyRepo,
      () => {
        launchedEmptyFilter = true;
        return 0;
      },
      { browserFilter: 'only' },
    );
    assert.equal(emptyFilterStatus, 1);
    assert.equal(launchedEmptyFilter, false);
  } finally {
    if (previousGithubActions === undefined) {
      delete process.env.GITHUB_ACTIONS;
    } else {
      process.env.GITHUB_ACTIONS = previousGithubActions;
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(nonBrowserOnlyRepo, { recursive: true, force: true });
  }
});
