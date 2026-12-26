import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { discoverUnitTestFiles, partitionUnitTestFiles, runDiscoveredTests, runTestProcess, sortUniquePaths } from '../scripts/run-unit-tests.ts';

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

test('tiered partitioning covers 100% of discovered repository tests with zero overlap and zero omissions', () => {
  const discovered = discoverUnitTestFiles(repositoryRoot);
  const { standard, isolated } = partitionUnitTestFiles(repositoryRoot, discovered);
  assert.ok(standard.length > 0, 'standard tier must not be empty');
  assert.ok(isolated.length > 0, 'isolated tier must not be empty');
  const overlap = standard.filter((file) => isolated.includes(file));
  assert.deepEqual(overlap, [], 'standard and isolated tiers must be disjoint');
  assert.deepEqual(sortUniquePaths([...standard, ...isolated]), discovered);
  assert.equal(standard.length + isolated.length, discovered.length);
  assert.ok(isolated.includes('tests/r65-mcp-client-process.test.ts'));
  assert.ok(isolated.includes('tests/r65-mcp-repository-process.test.ts'));
  assert.ok(isolated.includes(discoveryRegression));
});

test('newly added standard and isolated tests route automatically without a static allowlist', () => {
  const root = createRepository([
    'tests/alpha-standard.test.ts',
    'tests/beta-tsx.test.ts',
    'tests/gamma-subprocess.test.ts',
    'tests/delta-env.test.ts',
    'tests/epsilon-singleton.test.ts',
  ], {
    contents: {
      'tests/alpha-standard.test.ts': "import test from 'node:test'; test('standard', () => {});",
      'tests/beta-tsx.test.ts': "import { View } from '../src/View.tsx'; console.log(View);",
      'tests/gamma-subprocess.test.ts': "import { spawnSync } from 'node:child_process'; console.log(spawnSync);",
      'tests/delta-env.test.ts': "process.env.TEST_MUTATION = '1';",
      'tests/epsilon-singleton.test.ts': "import { createAppServer } from '../server.ts'; console.log(createAppServer);",
    },
  });
  try {
    const discovered = discoverUnitTestFiles(root);
    const tiers = partitionUnitTestFiles(root, discovered);
    assert.deepEqual(tiers.standard, ['tests/alpha-standard.test.ts']);
    assert.deepEqual(tiers.isolated, [
      'tests/beta-tsx.test.ts',
      'tests/delta-env.test.ts',
      'tests/epsilon-singleton.test.ts',
      'tests/gamma-subprocess.test.ts',
    ]);
    const invocations: string[][] = [];
    const status = runDiscoveredTests(root, (_command, args) => {
      invocations.push(args);
      return 0;
    });
    assert.equal(status, 0);
    assert.equal(invocations.length, 2);
    assert.ok(invocations[0]!.includes('--experimental-strip-types'));
    assert.ok(invocations[0]!.includes('--experimental-test-isolation=none'));
    assert.ok(invocations[0]!.some((arg) => arg.startsWith('--test-concurrency=')));
    assert.deepEqual(invocations[0]!.slice(invocations[0]!.indexOf('--test') + 1), tiers.standard);
    assert.ok(invocations[1]!.includes('--import'));
    assert.ok(invocations[1]!.includes('tsx'));
    assert.ok(invocations[1]!.includes('--experimental-test-isolation=process'));
    assert.ok(invocations[1]!.some((arg) => arg.startsWith('--test-concurrency=')));
    assert.deepEqual(invocations[1]!.slice(invocations[1]!.indexOf('--test') + 1), tiers.isolated);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a failure in either the standard tier or the isolated tier propagates a non-zero exit code', () => {
  const root = createRepository([
    'tests/standard-one.test.ts',
    'tests/isolated-one.test.ts',
  ], {
    contents: {
      'tests/standard-one.test.ts': "import test from 'node:test'; test('std', () => {});",
      'tests/isolated-one.test.ts': "import { spawnSync } from 'node:child_process'; console.log(spawnSync);",
    },
  });
  try {
    const standardFail = runDiscoveredTests(root, (_command, args) =>
      args.includes('--experimental-test-isolation=none') ? 11 : 0);
    assert.equal(standardFail, 11);

    const isolatedFail = runDiscoveredTests(root, (_command, args) =>
      args.includes('--experimental-test-isolation=process') ? 17 : 0);
    assert.equal(isolatedFail, 17);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
