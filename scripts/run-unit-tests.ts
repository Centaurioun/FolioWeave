import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const excludedPath = /(?:^|\/)(?:node_modules|dist|build|coverage|\.cache|cache|generated|fixtures|helpers|e2e|playwright)(?:\/|$)/i;
const isIntendedUnitTestPath = (path: string) =>
  /^tests\/[^/]+\.test\.ts$/.test(path)
  || /^packages\/[^/]+\/src\/.+\.test\.ts$/.test(path);

const root = fileURLToPath(new URL('../', import.meta.url));
const runnerPath = fileURLToPath(import.meta.url);

export function discoverUnitTestFiles(repositoryRoot: string): string[] {
  const tracked = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);

  return tracked
    .filter((path) => !excludedPath.test(path) && isIntendedUnitTestPath(path))
    .filter((path) => existsSync(join(repositoryRoot, path)))
    .sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
}

export function runTestProcess(command: string, args: string[], cwd: string): number {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  return result.status ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === runnerPath) {
  const testFiles = discoverUnitTestFiles(root);
  if (testFiles.length === 0) {
    console.error('No tracked unit test files were discovered.');
    process.exitCode = 1;
  } else {
    process.exitCode = runTestProcess(
      process.execPath,
      ['--import', 'tsx', '--test', ...testFiles],
      root,
    );
  }
}
