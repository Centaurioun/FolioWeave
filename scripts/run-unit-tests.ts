import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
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
    .sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
}

if (process.argv[1] && resolve(process.argv[1]) === runnerPath) {
  const testFiles = discoverUnitTestFiles(root);
  if (testFiles.length === 0) {
    console.error('No tracked unit test files were discovered.');
    process.exitCode = 1;
  } else {
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--test', ...testFiles],
      { cwd: root, stdio: 'inherit' },
    );
    process.exitCode = result.status ?? 1;
  }
}
