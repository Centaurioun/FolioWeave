import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzePackageBoundaries } from '../scripts/check-package-boundaries.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { planWholeIssue } from '../packages/issue-planner/src/index.ts';
import { planStoryContinuation } from '../packages/story-flow/src/index.ts';
import { digestIssueCompositionProposal, SCHEMA_VERSION, type StructuredArticle, type VersionedIssuePlan } from '../packages/contracts/src/index.ts';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

function withTempWorkspace(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'folioweave-boundaries-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFile(root: string, rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

test('FolioWeave repository satisfies acyclic DAG, complete manifests/barrels, and barrel-only .ts imports', () => {
  const report = analyzePackageBoundaries(repoRoot);
  assert.equal(report.packages.length, 10);
  assert.deepEqual(report.missingManifests, []);
  assert.deepEqual(report.missingBarrels, []);
  assert.deepEqual(report.cycles, []);
  assert.deepEqual(report.deepProductionImports, []);
  assert.deepEqual(report.deepTestImports, []);
  assert.deepEqual(report.jsToTsImports, []);
  assert.equal(report.ok, true);
});

test('boundary checker detects direct and transitive package cycles', () => {
  withTempWorkspace((dir) => {
    for (const pkg of ['alpha', 'beta', 'gamma']) {
      writeFile(dir, `packages/${pkg}/package.json`, JSON.stringify({ name: `@test/${pkg}`, main: './src/index.ts' }));
    }
    writeFile(dir, 'packages/alpha/src/index.ts', "import { b } from '../../beta/src/index.ts';\nexport const a = b;\n");
    writeFile(dir, 'packages/beta/src/index.ts', "import { g } from '../../gamma/src/index.ts';\nexport const b = g;\n");
    writeFile(dir, 'packages/gamma/src/index.ts', "import { a } from '../../alpha/src/index.ts';\nexport const g = a;\n");

    const report = analyzePackageBoundaries(dir);
    assert.equal(report.ok, false);
    assert.equal(report.cycles.length, 1);
    assert.deepEqual(report.cycles[0], ['alpha', 'beta', 'gamma', 'alpha']);
  });
});

test('boundary checker detects deep cross-package imports, .js-to-.ts specifiers, and missing manifests/barrels', () => {
  withTempWorkspace((dir) => {
    writeFile(dir, 'packages/core/package.json', JSON.stringify({ name: '@test/core' }));
    writeFile(dir, 'packages/core/src/index.ts', "export * from './helper.ts';\n");
    writeFile(dir, 'packages/core/src/helper.ts', 'export const value = 1;\n');
    writeFile(dir, 'packages/unlisted/src/internal.ts', 'export const x = 2;\n');
    writeFile(dir, 'src/server/app.ts', "import { value } from '../../packages/core/src/helper.js';\nexport const y = value;\n");
    writeFile(dir, 'tests/sample.test.ts', "import { value } from '../packages/core/src/helper.ts';\nexport const z = value;\n");

    const report = analyzePackageBoundaries(dir);
    assert.equal(report.ok, false);
    assert.deepEqual(report.missingManifests, ['unlisted']);
    assert.deepEqual(report.missingBarrels, ['unlisted']);
    assert.equal(report.deepProductionImports.length, 1);
    assert.equal(report.deepTestImports.length, 1);
    assert.equal(report.jsToTsImports.length, 1);
    assert.equal(report.jsToTsImports[0]?.resolvedTsTarget, 'packages/core/src/helper.ts');
  });
});

test('planStoryContinuation fails closed when wholeIssueResult is provided without validateIssueBudget', async () => {
  const report = await inspectIdmlBuffer(await buildSyntheticIdmlBuffer('threaded-story'), {
    fileId: 'synthetic-threaded',
    fileName: 'synthetic-threaded.idml',
    isSampleData: true,
  });
  const article: StructuredArticle = {
    schemaVersion: SCHEMA_VERSION,
    articleId: 'article-1',
    sourceFileId: 'docx-1',
    sourceFileName: 'article-1.docx',
    sourceSha256: 'b'.repeat(64),
    importedAt: '2026-11-07T00:00:00.000Z',
    editorialType: 'essay',
    title: 'Test article',
    subtitleCandidate: null,
    bylineCandidate: null,
    segments: [],
    images: [],
    lossAccounting: {
      totalSourceBlocks: 1,
      preservedBlocks: 1,
      reviewRequiredBlocks: 0,
      unsupportedBlocks: 0,
      totalCharactersExtracted: 100,
      totalWordsExtracted: 20,
      footnotesDetected: 0,
      unlinkedFootnotesCount: 0,
      trackedInsertionsCount: 0,
      trackedDeletionsCount: 0,
      tablesDetected: 0,
      embeddedMediaCount: 0,
      warnings: [],
    },
    classificationMethod: 'deterministic-heuristic',
    classificationReviewRequired: true,
    isSampleData: true,
  };
  const wholeIssue = planWholeIssue({
    planId: 'plan-1',
    projectId: 'project-1',
    publicationId: 'publication-1',
    issueTitle: 'Test issue',
    issueNumber: '1',
    targetPageBudget: 10,
    articles: [article],
  });
  const plan: VersionedIssuePlan = {
    ...wholeIssue.plan,
    articles: wholeIssue.plan.articles.map((item) => ({
      ...item,
      targetIssueFileId: 'synthetic-threaded',
      targetStoryId: 'u500',
      bindingStatus: 'confirmed' as const,
    })),
  };
  const result = await planStoryContinuation({
    report,
    article,
    expectedArticleSha256: article.sourceSha256,
    plan,
    expectedPlanDigest: await digestIssueCompositionProposal(plan),
    expectedPlanVersion: plan.version,
    expectedSourceIdmlSha256: report.sha256,
    expectedTargetStoryId: 'u500',
    wholeIssueResult: { ...wholeIssue, plan },
  });
  assert.equal(result.status, 'refused');
  assert.equal(result.diagnostics.some((d) => d.code === 'optimizer-infeasible'), true);
});
