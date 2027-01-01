import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const excludedPath = /(?:^|\/)(?:node_modules|dist|dist-server|build|coverage|\.cache|cache|generated|fixtures|e2e|playwright)(?:\/|$)/i;
const isUnitTestPath = (path: string) =>
  /^tests\/[^/]+\.test\.ts$/.test(path)
  || /^packages\/[^/]+\/src\/.+\.test\.ts$/.test(path);

export const BROWSER_CONTRACT_TEST_FILES = new Set<string>([
  'tests/file-download-security.test.ts',
]);

export type BrowserTestFilter = 'exclude' | 'only';

export function isBrowserTestFile(path: string): boolean {
  return BROWSER_CONTRACT_TEST_FILES.has(path);
}

export function filterBrowserTestFiles(
  testFiles: string[],
  browserFilter?: BrowserTestFilter,
): string[] {
  if (!browserFilter) {
    return [...testFiles];
  }
  return browserFilter === 'only'
    ? testFiles.filter((file) => isBrowserTestFile(file))
    : testFiles.filter((file) => !isBrowserTestFile(file));
}

const root = fileURLToPath(new URL('../', import.meta.url));
const runnerPath = fileURLToPath(import.meta.url);

function gitPaths(repositoryRoot: string, args: string[]): string[] {
  try {
    const output = execFileSync('git', args, { cwd: repositoryRoot, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    return output.split('\0').filter(Boolean);
  } catch {
    throw new Error('Test discovery requires a Git working tree with an available Git executable.');
  }
}

export function sortUniquePaths(paths: string[]): string[] {
  return [...new Set(paths)].sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
}

export function discoverUnitTestFiles(repositoryRoot: string): string[] {
  const treeRoot = gitPaths(repositoryRoot, ['rev-parse', '--show-toplevel'])[0].trimEnd();
  if (realpathSync(treeRoot) !== realpathSync(repositoryRoot)) {
    throw new Error(`Test discovery must run from the Git worktree root: ${treeRoot}`);
  }
  const indexed = gitPaths(repositoryRoot, ['ls-files', '--cached', '-z']);
  const untracked = gitPaths(repositoryRoot, ['ls-files', '--others', '--exclude-standard', '-z']);
  const ignored = gitPaths(repositoryRoot, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']);

  const ignoredTests = sortUniquePaths(ignored).filter((path) => !excludedPath.test(path) && isUnitTestPath(path));
  if (ignoredTests.length > 0) {
    throw new Error(`Ignored test candidate must be unignored or moved out of test scope: ${ignoredTests.join(', ')}`);
  }

  const indexedTests = sortUniquePaths(indexed).filter((path) => !excludedPath.test(path) && isUnitTestPath(path));
  for (const path of indexedTests) {
    const absolute = join(repositoryRoot, path);
    let stat;
    try {
      stat = lstatSync(absolute);
    } catch {
      throw new Error(`Tracked test is missing from the worktree; restore it or stage an intentional deletion: ${path}`);
    }
    if (stat.isSymbolicLink()) throw new Error(`Symlink test is not allowed in the unit test inventory: ${path}`);
    if (!stat.isFile()) throw new Error(`Unit test candidate is not a regular file: ${path}`);
  }

  const candidates = sortUniquePaths([...indexedTests, ...untracked])
    .filter((path) => !excludedPath.test(path) && isUnitTestPath(path));
  for (const path of candidates) {
    const absolute = join(repositoryRoot, path);
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) {
      throw new Error(`Symlink test is not allowed in the unit test inventory: ${path}`);
    }
    if (!stat.isFile()) {
      throw new Error(`Unit test candidate is not a regular file: ${path}`);
    }
  }
  return candidates;
}

export interface UnitTestShard {
  index: number;
  total: number;
}

export interface UnitTestRunnerOptions {
  shard?: UnitTestShard;
  concurrency: number;
  browserFilter?: BrowserTestFilter;
}

export function validateShard(shard: UnitTestShard): UnitTestShard {
  if (!Number.isSafeInteger(shard.total) || shard.total < 1) {
    throw new Error(`Invalid shard total "${shard.total}": expected a positive integer >= 1.`);
  }
  if (!Number.isSafeInteger(shard.index) || shard.index < 1 || shard.index > shard.total) {
    throw new Error(
      `Invalid shard index "${shard.index}" for total ${shard.total}: expected an integer between 1 and ${shard.total}.`,
    );
  }
  return shard;
}

export function parseShardSpec(raw: string): UnitTestShard {
  const match = /^(\d+)\/(\d+)$/.exec(raw);
  if (!match) {
    throw new Error(`Invalid shard specification "${raw}": expected "<index>/<total>" with positive integers (e.g. "1/4").`);
  }
  const index = Number.parseInt(match[1], 10);
  const total = Number.parseInt(match[2], 10);
  return validateShard({ index, total });
}

export function parseConcurrency(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid concurrency "${raw}": expected a positive integer >= 1.`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid concurrency "${raw}": expected a positive integer >= 1.`);
  }
  return value;
}

export function parseRunnerOptions(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): UnitTestRunnerOptions {
  let shardRaw: string | undefined;
  let concurrencyRaw: string | undefined;
  let browserFilter: BrowserTestFilter | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      continue;
    }
    if (arg === '--exclude-browser') {
      if (browserFilter === 'exclude') {
        throw new Error('Duplicate --exclude-browser argument is not allowed.');
      }
      if (browserFilter === 'only') {
        throw new Error('Cannot combine --exclude-browser and --browser-only.');
      }
      browserFilter = 'exclude';
      continue;
    }
    if (arg === '--browser-only') {
      if (browserFilter === 'only') {
        throw new Error('Duplicate --browser-only argument is not allowed.');
      }
      if (browserFilter === 'exclude') {
        throw new Error('Cannot combine --exclude-browser and --browser-only.');
      }
      browserFilter = 'only';
      continue;
    }
    if (arg === '--shard') {
      if (shardRaw !== undefined) {
        throw new Error('Duplicate --shard argument is not allowed.');
      }
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error('Missing value for --shard: expected "<index>/<total>".');
      }
      shardRaw = next;
      i += 1;
      continue;
    }
    if (arg.startsWith('--shard=')) {
      if (shardRaw !== undefined) {
        throw new Error('Duplicate --shard argument is not allowed.');
      }
      shardRaw = arg.slice('--shard='.length);
      continue;
    }
    if (arg === '--concurrency') {
      if (concurrencyRaw !== undefined) {
        throw new Error('Duplicate --concurrency argument is not allowed.');
      }
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error('Missing value for --concurrency: expected a positive integer.');
      }
      concurrencyRaw = next;
      i += 1;
      continue;
    }
    if (arg.startsWith('--concurrency=')) {
      if (concurrencyRaw !== undefined) {
        throw new Error('Duplicate --concurrency argument is not allowed.');
      }
      concurrencyRaw = arg.slice('--concurrency='.length);
      continue;
    }
    throw new Error(
      `Unknown unit test runner argument: "${arg}". Supported flags: --shard=<index>/<total>, --concurrency=<n>, --exclude-browser, --browser-only.`,
    );
  }

  const effectiveShardRaw = shardRaw !== undefined
    ? shardRaw
    : (env.UNIT_TEST_SHARD !== undefined && env.UNIT_TEST_SHARD !== '' ? env.UNIT_TEST_SHARD : undefined);
  const effectiveConcurrencyRaw = concurrencyRaw !== undefined
    ? concurrencyRaw
    : (env.UNIT_TEST_CONCURRENCY !== undefined && env.UNIT_TEST_CONCURRENCY !== '' ? env.UNIT_TEST_CONCURRENCY : undefined);

  const parsed: UnitTestRunnerOptions = {
    shard: effectiveShardRaw !== undefined ? parseShardSpec(effectiveShardRaw) : undefined,
    concurrency: effectiveConcurrencyRaw !== undefined ? parseConcurrency(effectiveConcurrencyRaw) : 1,
  };
  if (browserFilter !== undefined) {
    parsed.browserFilter = browserFilter;
  }
  return parsed;
}

export function selectShardFiles(testFiles: string[], shard?: UnitTestShard): string[] {
  if (!shard) {
    return [...testFiles];
  }
  const validated = validateShard(shard);
  return testFiles.filter((_, fileIndex) => fileIndex % validated.total === validated.index - 1);
}

export function getProcessIsolationFlag(nodeVersion: string = process.versions.node): string {
  const major = Number.parseInt(nodeVersion.split('.')[0] ?? '22', 10);
  return Number.isFinite(major) && major >= 23
    ? '--test-isolation=process'
    : '--experimental-test-isolation=process';
}

export function runTestProcess(command: string, args: string[], cwd: string): number {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  return result.status ?? 1;
}

export function runDiscoveredTests(
  repositoryRoot: string,
  launch = runTestProcess,
  options: Partial<UnitTestRunnerOptions> = {},
): number {
  const shard = options.shard !== undefined ? validateShard(options.shard) : undefined;
  const concurrency = options.concurrency ?? 1;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error(`Invalid concurrency "${concurrency}": expected a positive integer >= 1.`);
  }

  const discoveredFiles = discoverUnitTestFiles(repositoryRoot);
  if (discoveredFiles.length === 0) {
    console.error('No unit test files were discovered.');
    return 1;
  }

  const testFiles = filterBrowserTestFiles(discoveredFiles, options.browserFilter);
  if (testFiles.length === 0) {
    console.error('No unit test files matched the selected browser filter.');
    return 1;
  }

  const selectedFiles = selectShardFiles(testFiles, shard);
  if (selectedFiles.length === 0) {
    console.log(
      `Shard ${shard!.index}/${shard!.total} has 0 assigned unit test files out of ${testFiles.length} discovered; skipping execution.`,
    );
    return 0;
  }

  return launch(
    process.execPath,
    [
      '--import',
      'tsx',
      getProcessIsolationFlag(),
      `--test-concurrency=${concurrency}`,
      '--test',
      ...selectedFiles,
    ],
    repositoryRoot,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === runnerPath) {
  try {
    const options = parseRunnerOptions(process.argv.slice(2), process.env);
    process.exitCode = runDiscoveredTests(root, runTestProcess, options);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
