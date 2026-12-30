import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const excludedPath = /(?:^|\/)(?:node_modules|dist|dist-server|build|coverage|\.cache|cache|generated|fixtures|e2e|playwright)(?:\/|$)/i;
const isUnitTestPath = (path: string) =>
  /^tests\/[^/]+\.test\.ts$/.test(path)
  || /^packages\/[^/]+\/src\/.+\.test\.ts$/.test(path);
const isolatedTestContentPattern = new RegExp([
  String.raw`\.tsx['"]`,
  String.raw`['"](?:node:)?child_process['"]`,
  String.raw`\bStdioClientTransport\b`,
  String.raw`\bprocess\.env\.[A-Za-z0-9_]+\s*=`,
  String.raw`\bprocess\.env\[[^\]]+\]\s*=`,
  String.raw`\bdelete\s+process\.env\b`,
  String.raw`\bprocess\.chdir\s*\(`,
  String.raw`\bprocess\.exit\s*\(`,
  String.raw`\bprojectRepository\b`,
  String.raw`\bcreateAppServer\b`,
].join('|'));

const root = fileURLToPath(new URL('../', import.meta.url));
const runnerPath = fileURLToPath(import.meta.url);

function gitPaths(repositoryRoot: string, args: string[]): string[] {
  try {
    const output = execFileSync('git', args, { cwd: repositoryRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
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

export interface UnitTestTiers {
  readonly standard: string[];
  readonly isolated: string[];
}

export function resolveTestConcurrency(): number {
  return Math.max(1, availableParallelism());
}

export function requiresProcessIsolation(repositoryRoot: string, relativePath: string): boolean {
  const source = readFileSync(join(repositoryRoot, relativePath), 'utf8');
  return isolatedTestContentPattern.test(source);
}

export function partitionUnitTestFiles(repositoryRoot: string, testFiles: readonly string[]): UnitTestTiers {
  const standard: string[] = [];
  const isolated: string[] = [];
  for (const file of testFiles) {
    if (requiresProcessIsolation(repositoryRoot, file)) isolated.push(file);
    else standard.push(file);
  }
  return { standard, isolated };
}

export function runTestProcess(command: string, args: string[], cwd: string): number {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  return result.status ?? 1;
}

type TestTierLauncher = (command: string, args: string[], cwd: string) => number;

function runTestTier(
  repositoryRoot: string,
  baseArgs: readonly string[],
  files: readonly string[],
  launch: TestTierLauncher,
): number {
  if (files.length === 0) return 0;
  return launch(process.execPath, [...baseArgs, '--test', ...files], repositoryRoot);
}

export function runDiscoveredTests(
  repositoryRoot: string,
  launch = runTestProcess,
): number {
  const testFiles = discoverUnitTestFiles(repositoryRoot);
  if (testFiles.length === 0) {
    console.error('No unit test files were discovered.');
    return 1;
  }
  const { standard, isolated } = partitionUnitTestFiles(repositoryRoot, testFiles);
  const concurrencyArg = `--test-concurrency=${resolveTestConcurrency()}`;
  const standardExitCode = runTestTier(
    repositoryRoot,
    ['--experimental-strip-types', '--experimental-test-isolation=none', concurrencyArg],
    standard,
    launch,
  );
  const isolatedExitCode = runTestTier(
    repositoryRoot,
    ['--import', 'tsx', '--experimental-test-isolation=process', concurrencyArg],
    isolated,
    launch,
  );
  return standardExitCode !== 0 ? standardExitCode : isolatedExitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === runnerPath) {
  try {
    process.exitCode = runDiscoveredTests(root);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
