import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { VersionedIssuePlan } from '../packages/contracts/src/index.ts';
import { buildSampleSourceProofPdfBuffer } from '../packages/fixtures/src/index.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import {
  applyOrVerifyFixedPageAssets, resolveFixedPageAssets, stageFixedPageAssets,
} from '../src/server/production/fixed-page-assets.ts';
import { measuredPagePlan } from '../src/server/production/native-pages.ts';
import { inspectDraftLinks } from '../src/server/production/native-draft-links.ts';
import { PagePolicy, planPages, resolveFinalFixedPages } from '../src/server/production/pages.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const plan = {
  targetPageBudget: 12,
  articles: [{ position: 1, estimatedPages: { min: 1, max: 1 } }],
} as VersionedIssuePlan;
const cover = { page: 8, pageAnchor: 'last-page', fileId: 'cover', sourceSha256: 'a'.repeat(64), role: 'cover' };
const ad = { page: 7, pageAnchor: 'inside-back-cover', fileId: 'ad', sourceSha256: 'b'.repeat(64), role: 'advertisement' };

test('end anchors move together across overlapping old slots without changing physical reservations or the plan', () => {
  const policy = PagePolicy.parse({
    reservedPages: [1, 2, 4, 7, 8],
    fixedPageAssets: [cover, ad, { ...cover, page: 1, pageAnchor: undefined }, { ...ad, page: 2, pageAnchor: 'physical' }],
  });
  const before = structuredClone(policy);
  assert.equal(planPages(plan, policy).placements[0].start, 3);
  for (const count of [7, 8, 9, 12]) {
    const result = resolveFinalFixedPages(policy, count);
    assert.deepEqual(result.rows.map(row => row.page), [count, count - 1, 1, 2]);
    assert.deepEqual(result.reservedPages, [1, 2, 4, count - 1, count]);
  }
  assert.deepEqual(policy, before);
});

test('orphan slots, duplicate anchors, impossible targets and collisions block fixed-page placement', () => {
  for (const fixedPageAssets of [[{ ...cover, page: 5 }], [cover, cover], [cover, { ...ad, pageAnchor: 'last-page' }]]) {
    const policy = PagePolicy.parse({ reservedPages: [7, 8], fixedPageAssets });
    assert.equal(planPages(plan, policy).conflicts[0]?.code, 'INVALID_RESERVATIONS_OR_PLAN');
    assert.throws(() => resolveFinalFixedPages(policy, 9), /FIXED_PAGE_RESERVATION_INVALID/);
  }
  const policy = PagePolicy.parse({ reservedPages: [4, 7, 8], fixedPageAssets: [ad, cover] });
  for (const count of [0, -1, NaN, 9.5]) {
    assert.throws(() => resolveFinalFixedPages(policy, count), /FIXED_PAGE_COUNT_INVALID/);
  }
  for (const count of [1, 4, 5]) {
    assert.throws(() => resolveFinalFixedPages(policy, count), /FIXED_PAGE_TARGET_CONFLICT/);
  }
  assert.throws(() => resolveFinalFixedPages({ ...policy, fixedStarts: [{ position: 1, page: 6 }] }, 6),
    /FIXED_PAGE_TARGET_CONFLICT/);
  const withPhysical = PagePolicy.parse({ ...policy, fixedPageAssets: [cover, { ...ad, pageAnchor: 'physical' }] });
  assert.throws(() => resolveFinalFixedPages(withPhysical, 7), /FIXED_PAGE_TARGET_CONFLICT/);
  assert.throws(() => resolveFinalFixedPages({ ...policy, reservedPages: [4, 7, 8, 11] }, 10), /RESERVED_PAGE_ABSENT/);
  assert.equal(PagePolicy.safeParse({ fixedPageAssets: [{ ...cover, pageAnchor: 'printed-folio' }] }).success, false);
});

test('native review checks resolved reservation endpoints and image pages, retaining independent absent slots', () => {
  const policy = PagePolicy.parse({ reservedPages: [7, 8], fixedPageAssets: [ad, cover] });
  function measure(pages: number, reservedPages: number[], indices: number[]) {
    return measuredPagePlan(plan, { ...policy, reservedPages }, {
      pdfSha256: 'c'.repeat(64), pages, pageLabels: Array.from({ length: pages }, (_, i) => 'folio-' + (500 + i)),
      imagePageIndices: indices, articles: [{
        position: 1, firstComposedPageIndex: indices[0], lastComposedPageIndex: indices.at(-1),
        occupiedPageIndices: indices, unmeasuredFrameCount: 0,
      }],
    });
  }
  const old = measure(10, [7, 8], [6, 7]);
  assert.deepEqual(old.summary.conflictingImagePages, []);
  assert.ok(!old.rows[0].findings.includes('RESERVED_PAGE_USED'));
  assert.deepEqual(old.summary.shiftedFixedPages, [{ plannedPage: 7, physicalPage: 9 }, { plannedPage: 8, physicalPage: 10 }]);
  const current = measure(6, [7, 8], [4, 5]);
  assert.deepEqual(current.summary.conflictingImagePages, [5, 6]);
  assert.ok(current.rows[0].findings.includes('RESERVED_PAGE_USED'));
  assert.deepEqual(current.summary.issues, ['IMAGE_ON_RESERVED_PAGE']);
  assert.ok(measure(6, [7, 8, 9], [0]).summary.issues.includes('RESERVED_PAGE_ABSENT'));
  assert.ok(measure(6, [6, 7, 8], [0]).summary.issues.includes('FIXED_PAGE_TARGET_CONFLICT'));
});

async function tempRun(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fw-fixed-pages-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function reply(parsedResult: Record<string, unknown>): Awaited<ReturnType<AppleEventScriptRunner>> {
  return { parsedResult, stdout: '', resultJson: JSON.stringify(parsedResult), durationMs: 1,
    paramsPath: '', resultPath: '', bootstrapPath: '', heartbeatPath: '' };
}

test('placement and reopened verification require matching native page, document, file and count evidence', async t => {
  const runDir = await tempRun(t);
  const folder = join(runDir, 'Links');
  await mkdir(folder);
  const bytes = buildSampleSourceProofPdfBuffer();
  const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
  const name = 'fw-fixed-' + sourceSha256 + '.pdf';
  await writeFile(join(folder, name), bytes, { flag: 'wx' });
  const staged = { folder, reservedPages: [4, 8], fixedStarts: [],
    fixedPageAssets: [{ ...cover, pageAnchor: 'last-page' as const, role: 'cover' as const, sourceSha256 }] };
  const input = { runDir, staged, physicalPages: 9, target: { id: 81, filePath: join(runDir, 'derivative.indd') }, apply: false };
  const receipt = { ok: true, operation: 'fixed-page-assets', documentId: 81, physicalPages: 9, pages: [9], sourceSha256s: [sourceSha256] };
  for (const apply of [true, false]) {
    const target = apply ? { id: 78, filePath: null } : input.target;
    await applyOrVerifyFixedPageAssets({ ...input, apply, target, runner: async ({ params }) => {
      assert.equal(params.expectedPhysicalPages, 9);
      assert.equal(params.expectedNativeDocumentId, target.id);
      assert.equal(params.expectedPath, target.filePath);
      assert.equal(params.allowUnsaved, apply);
      assert.deepEqual(params.rows, [{ page: 9, name, sourceSha256 }]);
      return reply({ ...receipt, documentId: target.id });
    } });
  }
  const noDispatch = async () => assert.fail('invalid reservation reached native runner');
  await assert.rejects(applyOrVerifyFixedPageAssets({ ...input, physicalPages: 4, runner: noDispatch }), /FIXED_PAGE_TARGET_CONFLICT/);
  for (const filePath of [null, join(runDir, 'wrong.idml'), join(runDir, 'other', 'out.indd')]) {
    await assert.rejects(applyOrVerifyFixedPageAssets({ ...input, target: { id: 81, filePath }, runner: noDispatch }),
      /FIXED_PAGE_REOPEN_TARGET_INVALID/);
  }
  for (const change of [
    { pages: [8] }, { pages: [9, 9] }, { documentId: 78 }, { physicalPages: 8 },
    { sourceSha256s: undefined }, { sourceSha256s: ['c'.repeat(64)] }, { sourceSha256s: [sourceSha256, sourceSha256] },
  ]) {
    await assert.rejects(applyOrVerifyFixedPageAssets({ ...input, runner: async () => reply({ ...receipt, ...change }) }),
      /FIXED_PAGE_RECEIPT_MISMATCH/);
  }
  await assert.rejects(applyOrVerifyFixedPageAssets({ ...input, runner: async () => {
    const other = join(folder, 'replacement');
    await writeFile(other, 'changed');
    await rename(other, join(folder, name));
    return reply(receipt);
  } }), /FIXED_PAGE_SOURCE_CHANGED/);
  await assert.rejects(applyOrVerifyFixedPageAssets({ ...input, runner: noDispatch }), /FIXED_PAGE_SOURCE_CHANGED/);
});

test('staging preserves every recipe reservation and rejects a changed source before dispatch', async t => {
  const runDir = await tempRun(t);
  const repo = await createLeasedTestProjectRepository(runDir);
  try {
    await repo.ensureInitialized();
    const { projectId } = repo.createProject({ name: 'Synthetic', publicationTitle: 'Fixture' });
    const { file } = await repo.ingestBuffer(projectId, 'cover.pdf', buildSampleSourceProofPdfBuffer(), false);
    const row = { ...cover, fileId: file.fileId, sourceSha256: file.sha256 };
    const policy = PagePolicy.parse({ reservedPages: [4, 8], fixedPageAssets: [row], fixedStarts: [{ position: 1, page: 6 }] });
    assert.throws(() => resolveFixedPageAssets(repo, projectId, { ...policy, reservedPages: [8, 8] }),
      /FIXED_PAGE_RESERVATION_INVALID/);
    assert.throws(() => resolveFixedPageAssets(repo, projectId, PagePolicy.parse({ ...policy, fixedPageAssets: [{ ...row, sourceSha256: 'c'.repeat(64) }] })),
      /FIXED_PAGE_SOURCE_CHANGED/);
    const selection = resolveFixedPageAssets(repo, projectId, policy);
    policy.reservedPages[0] = 3;
    policy.fixedStarts[0].page = 5;
    policy.fixedPageAssets![0].pageAnchor = 'physical';
    assert.deepEqual(selection.reservedPages, [4, 8]);
    assert.deepEqual(selection.fixedStarts, [{ position: 1, page: 6 }]);
    assert.equal(selection.assets[0].row.pageAnchor, 'last-page');
    if (!['pdfinfo', 'pdftotext'].every(name => ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'].some(dir => existsSync(join(dir, name))))) {
      t.skip('Poppler unavailable for single-page PDF inspection');
      return;
    }
    const staged = await stageFixedPageAssets(runDir, selection);
    assert.deepEqual(resolveFinalFixedPages(staged, 9).reservedPages, [4, 9]);
    for (const count of [4, 6]) assert.throws(() => resolveFinalFixedPages(staged, count), /FIXED_PAGE_TARGET_CONFLICT/);
    const targets = [...staged.fixedPageAssets, { ...staged.fixedPageAssets[0], page: 1 }];
    const input = { repo, runDir, plan: { ...plan, projectId } };
    const inventory = await inspectDraftLinks(input, targets);
    assert.equal(inventory.placements, 2);
    assert.equal(inventory.links.length, 1);
    const first = inventory.links[0];
    assert.equal(first.mtimeMs % 2000, 0);
    const placed = join(runDir, first.name);
    const shifted = new Date(first.mtimeMs + 2000);
    await utimes(placed, shifted, shifted);
    assert.notEqual((await inspectDraftLinks(input, targets)).digest, inventory.digest);
    await rename(placed, placed + '.moved');
    await assert.rejects(stageFixedPageAssets(runDir, selection, 'verify'));
    assert.equal(existsSync(placed), false);
  } finally {
    await releaseLeasedTestProjectRepository(repo);
  }
});
