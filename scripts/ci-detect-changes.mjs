import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ZERO_SHA = /^0+$/;

export function normalizeRepoPath(filePath) {
  return String(filePath).replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

export function isDocsOnlyPath(filePath) {
  const normalized = normalizeRepoPath(filePath);
  if (!normalized || normalized.includes('..')) {
    return false;
  }
  return /^docs\/.+/.test(normalized) || /^[^/]+\.md$/.test(normalized);
}

export function classifyChangedFiles(files) {
  const normalized = Array.isArray(files)
    ? files.map(normalizeRepoPath).filter(Boolean)
    : [];

  if (normalized.length === 0) {
    return {
      runCi: true,
      docsOnly: false,
      reason: 'no changed files detected (fail-closed)',
    };
  }

  const nonDocFiles = normalized.filter((filePath) => !isDocsOnlyPath(filePath));
  if (nonDocFiles.length === 0) {
    return {
      runCi: false,
      docsOnly: true,
      reason: `all ${normalized.length} changed file(s) are docs-only`,
    };
  }

  return {
    runCi: true,
    docsOnly: false,
    reason: `${nonDocFiles.length} non-doc file(s) changed (e.g. ${nonDocFiles[0]})`,
  };
}

export function classifyEvent({ eventName, changedFiles }) {
  if (eventName !== 'pull_request') {
    return {
      runCi: true,
      docsOnly: false,
      reason: `event '${eventName || 'unknown'}' always runs full CI`,
    };
  }
  return classifyChangedFiles(changedFiles);
}

function runGitDiff(args, cwd) {
  const output = execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return output.split('\0').filter(Boolean);
}

export function resolvePullRequestChangedFiles({
  baseSha,
  headSha,
  cwd = process.cwd(),
}) {
  if (baseSha && headSha && !ZERO_SHA.test(baseSha) && !ZERO_SHA.test(headSha)) {
    try {
      return runGitDiff(['diff', '--name-only', '-z', `${baseSha}...${headSha}`], cwd);
    } catch {
      // Fall through to synthetic merge-commit parent diff.
    }
  }

  try {
    return runGitDiff(['diff', '--name-only', '-z', 'HEAD^1', 'HEAD'], cwd);
  } catch {
    return [];
  }
}

function writeGithubOutputs(outputFile, outputs) {
  const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join('');
  if (outputFile) {
    appendFileSync(outputFile, lines, 'utf8');
  }
}

function main() {
  const eventName = process.env.EVENT_NAME || '';
  const baseSha = process.env.PR_BASE_SHA || '';
  const headSha = process.env.PR_HEAD_SHA || '';
  const outputFile = process.env.GITHUB_OUTPUT || '';

  const changedFiles = eventName === 'pull_request'
    ? resolvePullRequestChangedFiles({ baseSha, headSha })
    : [];

  const result = classifyEvent({ eventName, changedFiles });

  writeGithubOutputs(outputFile, {
    run_ci: String(result.runCi),
    docs_only: String(result.docsOnly),
  });

  console.log(
    `[ci-detect-changes] event=${eventName || 'unknown'} run_ci=${result.runCi} docs_only=${result.docsOnly} reason=${result.reason}`,
  );
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  main();
}
