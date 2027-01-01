import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import {
  auditTurkishTypography,
  computeLayoutConstraintHash,
  detectUnicodeScriptsAndDirection,
  LayoutConstraintContractSchema,
  verifyLayoutConstraintContractIntegrity,
} from '../packages/issue-planner/src/server-guards.ts';
import { UNASSIGNED_ARCHETYPE_ID } from '../packages/issue-planner/src/index.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';
import { createAppServer } from '../server.ts';

async function buildCustomDocxBuffer(paragraphs: string[]): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  const bodyXml = paragraphs
    .map((text, index) => {
      const escaped = text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      const style = index === 0 ? '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>' : '';
      return `<w:p>${style}<w:r><w:t xml:space="preserve">${escaped}</w:t></w:r></w:p>`;
    })
    .join('\n    ');
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyXml}
  </w:body>
</w:document>`
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

const tokensByBaseUrl = new Map<string, string>();

async function createTestServer(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-guards-wiring-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'runtime');
  const projectsRoot = path.join(dataRoot, 'projects-v1');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({
    name: 'Typography & Pagination Guards Project',
    publicationTitle: 'Mizan Test Dergisi',
  });
  const app = await createAppServer({
    projectRepository: repository,
    dataRoot,
  });
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(
    async () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      )
  );
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const localToken = String(app.locals.localApiToken);
  tokensByBaseUrl.set(baseUrl, localToken);
  t.after(() => tokensByBaseUrl.delete(baseUrl));
  return {
    baseUrl,
    localToken,
    project,
    repository,
    dataRoot,
    projectsRoot,
  };
}

async function jsonRequest(
  baseUrl: string,
  method: 'GET' | 'POST' | 'PATCH',
  route: string,
  body?: unknown
) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      Origin: baseUrl,
      'Content-Type': 'application/json',
      'X-FolioWeave-Local-Token': tokensByBaseUrl.get(baseUrl) ?? '',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { response, json: (await response.json()) as Record<string, any> };
}

test('server-guards barrel exports server-only guards while browser barrel stays free of node:crypto', async () => {
  assert.equal(typeof auditTurkishTypography, 'function');
  assert.equal(typeof detectUnicodeScriptsAndDirection, 'function');
  assert.equal(typeof computeLayoutConstraintHash, 'function');
  assert.equal(typeof verifyLayoutConstraintContractIntegrity, 'function');
  assert.ok(LayoutConstraintContractSchema);

  const browserBarrelSource = await readFile(
    path.resolve('packages/issue-planner/src/index.ts'),
    'utf8'
  );
  assert.doesNotMatch(browserBarrelSource, /^\s*(?:import|export)\b.*node:crypto/m);
  assert.doesNotMatch(browserBarrelSource, /^\s*(?:import|export)\b.*script-typography-checks/m);
  assert.doesNotMatch(browserBarrelSource, /^\s*(?:import|export)\b.*layout-constraint-contract/m);
});

test('POST /api/projects/:projectId/files runs Turkish typography & BiDi audits without mutating prose and hydrates snapshot + legacy workspace-v1.json', async (t) => {
  const { baseUrl, localToken, project, repository, dataRoot, projectsRoot } = await createTestServer(t);

  // Decomposed NFD Turkish diacritics + bad soft hyphens + undeclared Arabic RTL text
  const nfdHeadline = 'I\u0307stanbul ve c\u0327ag\u0306das\u0327 mizanpaj';
  const badHyphenAndRtlBody = `İstanbul'\u00ADda \u00ADkelime ara\u00AD\u00ADlık ve السلام عليكم metni.`;
  const docxBytes = await buildCustomDocxBuffer([nfdHeadline, badHyphenAndRtlBody]);

  const form = new FormData();
  form.append(
    'file',
    new Blob([new Uint8Array(docxBytes)], {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    }),
    'turkce-bidi-deneme.docx'
  );

  const uploadRes = await fetch(`${baseUrl}/api/projects/${project.projectId}/files`, {
    method: 'POST',
    headers: { 'X-FolioWeave-Local-Token': localToken },
    body: form,
  });
  assert.equal(uploadRes.status, 201);
  const uploadJson = (await uploadRes.json()) as Record<string, any>;

  assert.ok(uploadJson.article);
  assert.ok(uploadJson.typographyAudit);
  const articleId = uploadJson.article.articleId as string;

  // Source prose must remain completely unmutated
  assert.equal(uploadJson.article.segments[0].text, nfdHeadline);
  assert.equal(uploadJson.article.segments[1].text, badHyphenAndRtlBody);

  // Explicit honesty flags
  assert.equal(uploadJson.typographyAudit.proseUnchanged, true);
  assert.equal(uploadJson.typographyAudit.nativeHyphenationVerified, false);
  assert.equal(uploadJson.typographyAudit.nativeLayoutVerified, false);
  assert.equal(uploadJson.typographyAudit.turkishTypography.proseUnchanged, true);
  assert.equal(uploadJson.typographyAudit.turkishTypography.nativeHyphenationVerified, false);
  assert.equal(uploadJson.typographyAudit.scriptDirectionality.proseUnchanged, true);
  assert.equal(uploadJson.typographyAudit.scriptDirectionality.nativeLayoutVerified, false);

  // Non-empty Turkish typography diagnostics
  const trCodes = uploadJson.typographyAudit.turkishTypography.diagnostics.map(
    (d: { code: string }) => d.code
  );
  assert.equal(uploadJson.typographyAudit.turkishTypography.isNfcNormalized, false);
  assert.ok(trCodes.includes('NON_NFC_TURKISH_DIACRITIC'));
  assert.ok(trCodes.includes('CONSECUTIVE_SOFT_HYPHENS'));
  assert.ok(trCodes.includes('MISPLACED_SOFT_HYPHEN_BOUNDARY'));
  assert.ok(trCodes.includes('APOSTROPHE_HYPHEN_SEQUENCE'));

  // Non-empty BiDi diagnostics
  const bidiCodes = uploadJson.typographyAudit.scriptDirectionality.diagnostics.map(
    (d: { code: string }) => d.code
  );
  assert.equal(uploadJson.typographyAudit.scriptDirectionality.detectedDirection, 'mixed');
  assert.equal(uploadJson.typographyAudit.scriptDirectionality.reviewRequired, true);
  assert.ok(bidiCodes.includes('MIXED_SCRIPT_BIDI_REVIEW_REQUIRED'));

  // Snapshot route returns the same per-article audit
  const snapRes = await jsonRequest(baseUrl, 'GET', `/api/projects/${project.projectId}`);
  assert.equal(snapRes.response.status, 200);
  assert.deepEqual(
    snapRes.json.articleTypographyAudits[articleId],
    uploadJson.typographyAudit
  );

  // Backward-compatible hydration from persisted workspace-v1.json (which stores no precomputed audits)
  const manifestRaw = JSON.parse(
    await readFile(path.join(projectsRoot, 'workspace-v1.json'), 'utf8')
  ) as Record<string, unknown>;
  assert.equal(Object.hasOwn(manifestRaw, 'articleTypographyAudits'), false);

  await releaseLeasedTestProjectRepository(repository);
  const reopenedRepo = await createLeasedTestProjectRepository(dataRoot);
  await reopenedRepo.ensureInitialized();
  const reopenedSnapshot = reopenedRepo.getWorkspaceSnapshot(project.projectId);
  assert.ok(reopenedSnapshot);
  assert.deepEqual(
    reopenedSnapshot.articleTypographyAudits?.[articleId],
    uploadJson.typographyAudit
  );
});

test('POST and PATCH /api/issue-plans enforce pagination guards, version locks, prose preservation, and LayoutConstraintContract integrity', async (t) => {
  const { baseUrl, project, repository } = await createTestServer(t);
  const ingested = await repository.ingestBuffer(
    project.projectId,
    'makale-guvenlik.docx',
    await buildSyntheticDocxBuffer('simple-article'),
    false
  );
  assert.ok(ingested.article);
  const article = ingested.article;
  const sourceBlockIds = article.segments.map((s) => s.sourceBlockId);
  const sourceWordCount = article.lossAccounting.totalWordsExtracted;

  const baseArticleItem = {
    articleId: article.articleId,
    position: 1,
    sectionLabel: 'Deneme',
    archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
    estimatedPages: { min: 6, max: 8, source: 'heuristic-unmeasured' as const },
    bindingStatus: 'unassigned' as const,
    locked: true,
    reviewRequired: true,
  };

  // 1. POST rejects stale expectedVersion with HTTP 409
  const staleCreate = await jsonRequest(baseUrl, 'POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'plan-stale-create',
    expectedVersion: 2,
    targetPageBudget: 16,
    articles: [baseArticleItem],
  });
  assert.equal(staleCreate.response.status, 409);
  assert.match(String(staleCreate.json.error), /SURUM_CAKISMASI/);
  assert.equal(repository.getIssuePlan('plan-stale-create'), undefined);

  // 2. POST rejects fabricated nativeLayoutVerified: true with HTTP 422
  const fakeNativeCreate = await jsonRequest(baseUrl, 'POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'plan-fake-native',
    targetPageBudget: 16,
    articles: [baseArticleItem],
    nativeLayoutVerified: true,
  });
  assert.equal(fakeNativeCreate.response.status, 422);
  assert.match(String(fakeNativeCreate.json.error), /FABRICATED_NATIVE_FIT_REJECTED/);
  assert.equal(repository.getIssuePlan('plan-fake-native'), undefined);

  // 3. POST rejects prose loss / block mismatch with HTTP 422
  const proseLossCreate = await jsonRequest(baseUrl, 'POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'plan-prose-loss',
    targetPageBudget: 16,
    articles: [baseArticleItem],
    proposedProse: [
      {
        articleId: article.articleId,
        blockIds: sourceBlockIds.slice(0, Math.max(0, sourceBlockIds.length - 1)),
        wordCount: sourceWordCount,
      },
    ],
  });
  assert.equal(proseLossCreate.response.status, 422);
  assert.match(String(proseLossCreate.json.error), /METIN_KAYBI_ENGELLENDI/);

  // 4. POST rejects mismatched expectedLayoutConstraintSha256 with HTTP 422 without saving
  const badHashCreate = await jsonRequest(baseUrl, 'POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'plan-bad-hash',
    targetPageBudget: 16,
    articles: [baseArticleItem],
    expectedLayoutConstraintSha256: '0'.repeat(64),
  });
  assert.equal(badHashCreate.response.status, 422);
  assert.match(String(badHashCreate.json.error), /KISIT_SOZLESMESI_BUTUNLUK_HATASI/);
  assert.equal(repository.getIssuePlan('plan-bad-hash'), undefined);

  // 5. Valid POST with overset budget (min 6 > budget 4) returns overset warning & canonicalSha256
  const created = await jsonRequest(baseUrl, 'POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'plan-guarded-1',
    issueTitle: 'Korumalı Sayı 1',
    targetPageBudget: 4,
    articles: [baseArticleItem],
  });
  assert.equal(created.response.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.paginationGuard.oversetDetected, true);
  assert.equal(created.json.paginationGuard.proseLossDetected, false);
  assert.equal(created.json.paginationGuard.nativeLayoutVerified, false);
  assert.ok(
    (created.json.warnings as string[]).some((w) => w.includes('TASMA_RISKI')),
    `Expected TASMA_RISKI warning, got ${JSON.stringify(created.json.warnings)}`
  );
  assert.equal(created.json.layoutConstraintContract.nativeLayoutVerified, false);
  assert.match(String(created.json.canonicalSha256), /^[a-f0-9]{64}$/);
  assert.equal(
    computeLayoutConstraintHash(created.json.layoutConstraintContract),
    created.json.canonicalSha256
  );

  // 6. PATCH rejects stale version with HTTP 409
  const stalePatch = await jsonRequest(baseUrl, 'PATCH', '/api/issue-plans/plan-guarded-1', {
    expectedVersion: 99,
    targetPageBudget: 12,
  });
  assert.equal(stalePatch.response.status, 409);
  assert.match(String(stalePatch.json.error), /SURUM_CAKISMASI/);

  // 7. PATCH rejects fabricated nativeLayoutVerified: true with HTTP 422
  const fakeNativePatch = await jsonRequest(baseUrl, 'PATCH', '/api/issue-plans/plan-guarded-1', {
    expectedVersion: 1,
    nativeLayoutVerified: true,
  });
  assert.equal(fakeNativePatch.response.status, 422);
  assert.match(String(fakeNativePatch.json.error), /FABRICATED_NATIVE_FIT_REJECTED/);
  assert.equal(repository.getIssuePlan('plan-guarded-1')?.version, 1);

  // 8. PATCH rejects word count mismatch in proposedProse with HTTP 422
  const wordMismatchPatch = await jsonRequest(baseUrl, 'PATCH', '/api/issue-plans/plan-guarded-1', {
    expectedVersion: 1,
    proposedProse: [
      {
        articleId: article.articleId,
        blockIds: sourceBlockIds,
        wordCount: sourceWordCount + 10,
      },
    ],
  });
  assert.equal(wordMismatchPatch.response.status, 422);
  assert.match(String(wordMismatchPatch.json.error), /KELIME_SAYISI_UYUSMAZLIGI/);
  assert.equal(repository.getIssuePlan('plan-guarded-1')?.version, 1);

  // 9. Valid PATCH updates budget to 12 (no overset) and returns updated canonicalSha256
  const patched = await jsonRequest(baseUrl, 'PATCH', '/api/issue-plans/plan-guarded-1', {
    expectedVersion: 1,
    targetPageBudget: 12,
  });
  assert.equal(patched.response.status, 200, JSON.stringify(patched.json));
  assert.equal(patched.json.plan.version, 2);
  assert.equal(patched.json.paginationGuard.oversetDetected, false);
  assert.equal(patched.json.layoutConstraintContract.expectedPlanVersion, 2);
  assert.equal(patched.json.layoutConstraintContract.nativeLayoutVerified, false);
  assert.notEqual(patched.json.canonicalSha256, created.json.canonicalSha256);

  // 10. GET /api/issue-plans/:id/export includes validated LayoutConstraintContract + canonicalSha256
  const exported = await jsonRequest(baseUrl, 'GET', '/api/issue-plans/plan-guarded-1/export');
  assert.equal(exported.response.status, 200);
  assert.equal(exported.json.exportMetadata.nativeLayoutVerified, false);
  assert.equal(exported.json.layoutConstraintContract.nativeLayoutVerified, false);
  assert.equal(exported.json.canonicalSha256, patched.json.canonicalSha256);
  assert.equal(
    exported.json.exportMetadata.layoutConstraintSha256,
    patched.json.canonicalSha256
  );

  // 11. GET /api/issue-plans/:id/export verifies expectedLayoutConstraintSha256 when supplied
  const exportVerified = await jsonRequest(
    baseUrl,
    'GET',
    `/api/issue-plans/plan-guarded-1/export?expectedLayoutConstraintSha256=${patched.json.canonicalSha256}`
  );
  assert.equal(exportVerified.response.status, 200);

  const exportTampered = await jsonRequest(
    baseUrl,
    'GET',
    `/api/issue-plans/plan-guarded-1/export?expectedLayoutConstraintSha256=${'f'.repeat(64)}`
  );
  assert.equal(exportTampered.response.status, 422);
  assert.match(String(exportTampered.json.error), /KISIT_SOZLESMESI_BUTUNLUK_HATASI/);
});
