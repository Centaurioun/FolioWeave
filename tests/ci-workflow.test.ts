import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  classifyChangedFiles,
  classifyEvent,
  isDocsOnlyPath,
} from '../scripts/ci-detect-changes.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const workflowPath = join(repoRoot, '.github/workflows/ci.yml');

test('ci-detect-changes classifies docs/** and root *.md files as docs-only', () => {
  assert.equal(isDocsOnlyPath('docs/INDEX.md'), true);
  assert.equal(isDocsOnlyPath('docs/superpowers/reports/2026-12-25-r66.md'), true);
  assert.equal(isDocsOnlyPath('docs/diagrams/architecture.svg'), true);
  assert.equal(isDocsOnlyPath('README.md'), true);
  assert.equal(isDocsOnlyPath('DESIGN.md'), true);
  assert.equal(isDocsOnlyPath('AGENTS.md'), true);

  const docsResult = classifyEvent({
    eventName: 'pull_request',
    changedFiles: ['docs/INDEX.md', 'README.md'],
  });
  assert.equal(docsResult.runCi, false);
  assert.equal(docsResult.docsOnly, true);
});

test('ci-detect-changes never skips code, workflow, dependency, script, package, or test changes', () => {
  const protectedPaths = [
    '.github/workflows/ci.yml',
    '.github/PULL_REQUEST_TEMPLATE.md',
    'package.json',
    'bun.lock',
    'scripts/run-unit-tests.ts',
    'scripts/ci-detect-changes.mjs',
    'src/App.tsx',
    'packages/contracts/src/index.ts',
    'packages/idml-core/README.md',
    'tests/core.test.ts',
    'tests/README.md',
    'playwright.config.ts',
    'tsconfig.json',
  ];

  for (const filePath of protectedPaths) {
    assert.equal(isDocsOnlyPath(filePath), false, `Expected ${filePath} to require full CI`);
    const result = classifyEvent({
      eventName: 'pull_request',
      changedFiles: ['docs/INDEX.md', filePath],
    });
    assert.equal(result.runCi, true, `Expected mixed PR with ${filePath} to run full CI`);
    assert.equal(result.docsOnly, false);
  }
});

test('ci-detect-changes fails closed on empty diffs and always runs full CI on push events', () => {
  const emptyDiff = classifyChangedFiles([]);
  assert.equal(emptyDiff.runCi, true);
  assert.equal(emptyDiff.docsOnly, false);

  const pushMain = classifyEvent({
    eventName: 'push',
    changedFiles: ['docs/INDEX.md'],
  });
  assert.equal(pushMain.runCi, true);
  assert.equal(pushMain.docsOnly, false);
});

test('ci.yml enforces deduplicated triggers, concurrency, split jobs, Playwright cache, and required aggregator check', () => {
  const yaml = readFileSync(workflowPath, 'utf8');

  // Requirement 1: push scoped to main, pull_request covers main and feature integration branches, no top-level paths-ignore
  assert.match(yaml, /push:\s*\n\s*branches:\s*\['main'\]/);
  assert.match(yaml, /pull_request:\s*\n\s*branches:\s*\['\*\*'\]/);
  assert.doesNotMatch(yaml, /paths-ignore:/);

  // Requirement 2: workflow-level concurrency with cancel-in-progress excluding main
  assert.match(yaml, /concurrency:\s*\n\s*group:\s*\$\{\{\s*github\.workflow\s*\}\}-\$\{\{\s*github\.ref\s*\}\}/);
  assert.match(yaml, /cancel-in-progress:\s*\$\{\{\s*github\.ref != 'refs\/heads\/main'\s*\}\}/);

  // Requirement 3: lightweight change detection job
  assert.match(yaml, /\n  changes:\n/);
  assert.match(yaml, /node scripts\/ci-detect-changes\.mjs/);

  // Requirement 4: split lint-and-unit (lint fast-fail, then cached Playwright Chromium before unit/security tests)
  // and build-and-e2e (build fast-fail, then cached Playwright Chromium before E2E)
  const lintUnitMatch = yaml.match(/\n  lint-and-unit:\n([\s\S]*?)\n  build-and-e2e:\n/);
  assert.ok(lintUnitMatch, 'Expected lint-and-unit job before build-and-e2e');
  const lintUnitSection = lintUnitMatch[1];
  assert.match(lintUnitSection, /bun run lint/);
  assert.match(lintUnitSection, /path:\s*~\/\.cache\/ms-playwright/);
  assert.match(lintUnitSection, /key:\s*playwright-chromium-\$\{\{\s*runner\.os\s*\}\}-\$\{\{\s*steps\.playwright-version\.outputs\.version\s*\}\}/);
  assert.match(lintUnitSection, /bunx playwright install --with-deps chromium/);
  assert.match(lintUnitSection, /bunx playwright install-deps chromium/);
  assert.match(lintUnitSection, /bun run test/);
  assert.ok(
    lintUnitSection.indexOf('bun run lint') < lintUnitSection.indexOf('playwright-cache'),
    'Expected bun run lint to fail fast before Playwright Chromium cache/install',
  );
  assert.ok(
    lintUnitSection.indexOf('bunx playwright install-deps chromium') < lintUnitSection.indexOf('bun run test'),
    'Expected Playwright Chromium setup before bun run test for browser-backed security tests',
  );

  const buildE2eMatch = yaml.match(/\n  build-and-e2e:\n([\s\S]*?)\n  verify:\n/);
  assert.ok(buildE2eMatch, 'Expected build-and-e2e job before verify');
  const buildE2eSection = buildE2eMatch[1];
  assert.match(buildE2eSection, /path:\s*~\/\.cache\/ms-playwright/);
  assert.match(buildE2eSection, /key:\s*playwright-chromium-\$\{\{\s*runner\.os\s*\}\}-\$\{\{\s*steps\.playwright-version\.outputs\.version\s*\}\}/);
  assert.match(buildE2eSection, /bunx playwright install --with-deps chromium/);
  assert.match(buildE2eSection, /bunx playwright install-deps chromium/);
  assert.match(buildE2eSection, /bun run build/);
  assert.match(buildE2eSection, /bun run e2e/);

  // Requirement 5: final aggregator job with exact required branch-protection check name
  const verifyMatch = yaml.match(/\n  verify:\n([\s\S]*)$/);
  assert.ok(verifyMatch, 'Expected verify aggregator job');
  const verifySection = verifyMatch[1];
  assert.match(verifySection, /name:\s*Typecheck, Unit\/Contract Tests & Production Build/);
  assert.match(verifySection, /needs:\s*\[changes, lint-and-unit, build-and-e2e\]/);
  assert.match(verifySection, /if:\s*always\(\)/);
});
