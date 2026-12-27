import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const excludedPath = /(?:^|\/)(?:node_modules|dist|dist-server|build|coverage|\.cache|cache|generated|fixtures|e2e|playwright)(?:\/|$)/i;
const isUnitTestPath = (path: string) =>
  /^tests\/[^/]+\.test\.ts$/.test(path)
  || /^packages\/[^/]+\/src\/.+\.test\.ts$/.test(path);

const root = fileURLToPath(new URL('../', import.meta.url));
const runnerPath = fileURLToPath(import.meta.url);

const testDiscoveryPathspecs = ['--', 'tests', 'packages'] as const;
const gitMaxBufferBytes = 64 * 1024 * 1024;

function gitPaths(repositoryRoot: string, args: string[]): string[] {
  try {
    const output = execFileSync('git', args, {
      cwd: repositoryRoot,
      encoding: 'utf8',
      maxBuffer: gitMaxBufferBytes,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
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
  const indexed = gitPaths(repositoryRoot, ['ls-files', '--cached', '-z', ...testDiscoveryPathspecs]);
  const untracked = gitPaths(repositoryRoot, ['ls-files', '--others', '--exclude-standard', '-z', ...testDiscoveryPathspecs]);
  const ignored = gitPaths(repositoryRoot, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', ...testDiscoveryPathspecs]);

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

export function runTestProcess(command: string, args: string[], cwd: string): number {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  return result.status ?? 1;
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
  return launch(process.execPath, ['--import', 'tsx', '--test', ...testFiles], repositoryRoot);
}

if (process.argv[1] && resolve(process.argv[1]) === runnerPath) {
  try {
    process.exitCode = runDiscoveredTests(root);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
