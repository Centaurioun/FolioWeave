import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { UNASSIGNED_ARCHETYPE_ID } from '../packages/issue-planner/src/index.ts';
import { createAppServer } from '../server.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { QualityControlView } from '../src/components/DesignDnaAndQualityViews.tsx';

async function buildCustomDocxBuffer(paragraphs: readonly string[]): Promise<Buffer> {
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
    .map((text, idx) => {
      const style = idx === 0 ? '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>' : '';
      const escaped = text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      return `<w:p>${style}<w:r><w:t xml:space="preserve">${escaped}</w:t></w:r></w:p>`;
    })
    .join('\n');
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

async function makeTestServer(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-preflight-guards-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'runtime');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({
    name: 'Preflight Guard Test Project',
    publicationTitle: 'Mizan Test Dergisi',
  });
  const idml = await repository.ingestBuffer(
    project.projectId,
    'layout.idml',
    await buildSyntheticIdmlBuffer('threaded-story'),
    false
  );
  const docx = await repository.ingestBuffer(
    project.projectId,
    'article-tr.docx',
    await buildSyntheticDocxBuffer('simple-article'),
    false
  );
  assert.ok(idml.idmlReport && docx.article);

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
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    localApiToken: app.locals.localApiToken as string,
    repository,
    project,
    idml,
    article: docx.article,
  };
}

test('GET /api/projects/:projectId/typography-audit returns 404 for unknown project and 200 with Turkish + BiDi reports for valid project', async (t) => {
  const { baseUrl, localApiToken, repository, project } = await makeTestServer(t);
  const authHeaders = { 'X-FolioWeave-Local-Token': localApiToken };

  // Unknown project -> 404 with Cache-Control: no-store
  const missingRes = await fetch(`${baseUrl}/api/projects/non-existent-project/typography-audit`, {
    headers: authHeaders,
  });
  assert.equal(missingRes.status, 404);
  assert.equal(missingRes.headers.get('cache-control'), 'no-store');

  // Ingest a custom DOCX containing NFD combining marks, soft-hyphen anomalies, and Arabic/BiDi text
  const trickyDocx = await buildCustomDocxBuffer([
    'I\u0307stanbul ve c\u0327ag\u0306das\u0327 Mimarlık',
    "İstanbul'\u00ADda ara\u00AD\u00ADlık ve السلام عليكم aynı paragrafta yer alır.",
  ]);
  const ingested = await repository.ingestBuffer(project.projectId, 'tr-bidi-nfd.docx', trickyDocx, false);
  assert.ok(ingested.article);

  const okRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(project.projectId)}/typography-audit`, {
    headers: authHeaders,
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('cache-control'), 'no-store');

  const body = (await okRes.json()) as Record<string, any>;
  assert.equal(body.projectId, project.projectId);
  assert.equal(body.proseUnchanged, true);
  assert.equal(body.nativeLayoutVerified, false);
  assert.equal(body.nativeHyphenationVerified, false);
  assert.equal(body.articleCount, 2);

  const trickyReport = body.articles.find((a: { articleId: string }) => a.articleId === ingested.article!.articleId);
  assert.ok(trickyReport);
  assert.equal(trickyReport.turkishTypography.isNfcNormalized, false);
  assert.equal(trickyReport.turkishTypography.proseUnchanged, true);
  assert.equal(trickyReport.turkishTypography.nativeHyphenationVerified, false);
  assert.ok(
    trickyReport.turkishTypography.diagnostics.some(
      (d: { code: string }) => d.code === 'NON_NFC_TURKISH_DIACRITIC'
    )
  );
  assert.ok(
    trickyReport.turkishTypography.diagnostics.some(
      (d: { code: string }) => d.code === 'CONSECUTIVE_SOFT_HYPHENS'
    )
  );
  assert.ok(
    trickyReport.turkishTypography.diagnostics.some(
      (d: { code: string }) => d.code === 'APOSTROPHE_HYPHEN_SEQUENCE'
    )
  );
  assert.equal(trickyReport.scriptDirectionality.detectedDirection, 'mixed');
  assert.equal(trickyReport.scriptDirectionality.reviewRequired, true);
  assert.equal(trickyReport.scriptDirectionality.proseUnchanged, true);
  assert.equal(trickyReport.scriptDirectionality.nativeLayoutVerified, false);
  assert.ok(
    trickyReport.scriptDirectionality.diagnostics.some(
      (d: { code: string }) => d.code === 'MIXED_SCRIPT_BIDI_REVIEW_REQUIRED'
    )
  );
  assert.ok(body.summary.nonNfcArticleCount >= 1);
  assert.ok(body.summary.bidiReviewRequiredCount >= 1);
});

test('POST /api/issue-plans/:id/verify-guards enforces loopback origin, returns overset warnings and canonicalSha256, and rejects version/prose/hash mismatches', async (t) => {
  const { baseUrl, localApiToken, project, article } = await makeTestServer(t);
  const jsonHeaders = {
    'Content-Type': 'application/json',
    Origin: baseUrl,
    'X-FolioWeave-Local-Token': localApiToken,
  };

  // Create an issue plan with intentional overset risk (estimated min 6 pages > budget 4 pages)
  const createRes = await fetch(`${baseUrl}/api/issue-plans`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      projectId: project.projectId,
      planId: 'plan-guard-verify',
      issueTitle: 'Taşma Test Sayısı',
      issueNumber: '42',
      targetPageBudget: 4,
      articles: [
        {
          articleId: article.articleId,
          position: 1,
          sectionLabel: 'Deneme',
          archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
          estimatedPages: { min: 6, max: 8, source: 'heuristic-unmeasured', rationale: 'Sezgisel tahmin' },
          bindingStatus: 'unassigned',
          locked: true,
          reviewRequired: true,
        },
      ],
    }),
  });
  assert.equal(createRes.status, 201);

  // Cross-origin request must be rejected with 403
  const crossOriginRes = await fetch(`${baseUrl}/api/issue-plans/plan-guard-verify/verify-guards`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://evil.example',
      'X-FolioWeave-Local-Token': localApiToken,
    },
    body: JSON.stringify({}),
  });
  assert.equal(crossOriginRes.status, 403);

  // Unknown plan -> 404
  const notFoundRes = await fetch(`${baseUrl}/api/issue-plans/does-not-exist/verify-guards`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({}),
  });
  assert.equal(notFoundRes.status, 404);
  assert.equal(notFoundRes.headers.get('cache-control'), 'no-store');

  // Valid verify-guards request -> 200 with overset warning, canonicalSha256, and non-native flags
  const verifyRes = await fetch(`${baseUrl}/api/issue-plans/plan-guard-verify/verify-guards`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ expectedVersion: 1 }),
  });
  assert.equal(verifyRes.status, 200);
  assert.equal(verifyRes.headers.get('cache-control'), 'no-store');
  const verified = (await verifyRes.json()) as Record<string, any>;
  assert.equal(verified.proseUnchanged, true);
  assert.equal(verified.contractIntegrityVerified, false);
  assert.equal(verified.nativeLayoutVerified, false);
  assert.equal(verified.nativeHyphenationVerified, false);
  assert.equal(verified.paginationGuard.valid, true);
  assert.equal(verified.paginationGuard.proseLossDetected, false);
  assert.equal(verified.paginationGuard.oversetDetected, true);
  assert.equal(verified.paginationGuard.nativeLayoutVerified, false);
  assert.ok(verified.paginationGuard.warnings.some((w: string) => w.includes('TASMA_RISKI')));
  assert.match(verified.canonicalSha256, /^[a-f0-9]{64}$/);
  assert.equal(verified.layoutConstraintContract.nativeLayoutVerified, false);

  // A matching caller-provided digest is the only path that verifies contract integrity.
  const matchingHashRes = await fetch(`${baseUrl}/api/issue-plans/plan-guard-verify/verify-guards`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ expectedLayoutConstraintSha256: verified.canonicalSha256 }),
  });
  assert.equal(matchingHashRes.status, 200);
  const matchingHash = (await matchingHashRes.json()) as Record<string, any>;
  assert.equal(matchingHash.contractIntegrityVerified, true);

  // Version mismatch -> 409
  const staleRes = await fetch(`${baseUrl}/api/issue-plans/plan-guard-verify/verify-guards`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ expectedVersion: 99 }),
  });
  assert.equal(staleRes.status, 409);

  // Tampered expectedLayoutConstraintSha256 -> 422
  const tamperedHashRes = await fetch(`${baseUrl}/api/issue-plans/plan-guard-verify/verify-guards`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ expectedLayoutConstraintSha256: '0'.repeat(64) }),
  });
  assert.equal(tamperedHashRes.status, 422);

  const malformedHashRes = await fetch(`${baseUrl}/api/issue-plans/plan-guard-verify/verify-guards`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ expectedLayoutConstraintSha256: 'not-a-sha256-digest' }),
  });
  assert.equal(malformedHashRes.status, 422);

  // Prose loss in proposedProse -> 422
  const proseLossRes = await fetch(`${baseUrl}/api/issue-plans/plan-guard-verify/verify-guards`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      proposedProse: [{ articleId: article.articleId, blockIds: ['block-1'], wordCount: 1 }],
    }),
  });
  assert.equal(proseLossRes.status, 422);
});

test('PATCH /api/issue-plans/:id supports opt-in expectedLayoutConstraintSha256 and enforcePaginationGuards without breaking legacy callers', async (t) => {
  const { baseUrl, localApiToken, repository, project, article } = await makeTestServer(t);
  const jsonHeaders = {
    'Content-Type': 'application/json',
    Origin: baseUrl,
    'X-FolioWeave-Local-Token': localApiToken,
  };

  const createRes = await fetch(`${baseUrl}/api/issue-plans`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      projectId: project.projectId,
      planId: 'plan-patch-guards',
      issueTitle: 'Opt-In Guard Sayısı',
      issueNumber: '7',
      targetPageBudget: 4,
      articles: [
        {
          articleId: article.articleId,
          position: 1,
          sectionLabel: 'Deneme',
          archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
          estimatedPages: { min: 5, max: 6, source: 'heuristic-unmeasured' },
          bindingStatus: 'unassigned',
          locked: false,
          reviewRequired: true,
        },
      ],
    }),
  });
  assert.equal(createRes.status, 201);

  // 1. Legacy PATCH without new fields succeeds unchanged
  const legacyPatch = await fetch(`${baseUrl}/api/issue-plans/plan-patch-guards`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({
      expectedVersion: 1,
      issueTitle: 'Legacy Güncelleme',
    }),
  });
  assert.equal(legacyPatch.status, 200);
  const legacyData = (await legacyPatch.json()) as Record<string, any>;
  assert.equal(legacyData.plan.version, 2);

  // Fetch canonicalSha256 for v2
  const verifyRes = await fetch(`${baseUrl}/api/issue-plans/plan-patch-guards/verify-guards`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({}),
  });
  assert.equal(verifyRes.status, 200);
  const { canonicalSha256 } = (await verifyRes.json()) as { canonicalSha256: string };

  // 2. Mismatched expectedLayoutConstraintSha256 -> HTTP 422 and stored plan remains v2
  const badHashPatch = await fetch(`${baseUrl}/api/issue-plans/plan-patch-guards`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({
      expectedVersion: 2,
      issueTitle: 'Reddedilmeli',
      expectedLayoutConstraintSha256: 'f'.repeat(64),
    }),
  });
  assert.equal(badHashPatch.status, 422);
  assert.equal(repository.getIssuePlan('plan-patch-guards')?.version, 2);
  assert.equal(repository.getIssuePlan('plan-patch-guards')?.issueTitle, 'Legacy Güncelleme');

  // 3. Matching expectedLayoutConstraintSha256 + enforcePaginationGuards: true -> HTTP 200 with overset warning
  const strictPatch = await fetch(`${baseUrl}/api/issue-plans/plan-patch-guards`, {
    method: 'PATCH',
    headers: jsonHeaders,
    body: JSON.stringify({
      expectedVersion: 2,
      issueTitle: 'Sıkı Koruma Güncellemesi',
      expectedLayoutConstraintSha256: canonicalSha256,
      enforcePaginationGuards: true,
    }),
  });
  assert.equal(strictPatch.status, 200);
  const strictData = (await strictPatch.json()) as Record<string, any>;
  assert.equal(strictData.plan.version, 3);
  assert.equal(strictData.paginationGuard.oversetDetected, true);
  assert.equal(strictData.paginationGuard.nativeLayoutVerified, false);
  assert.match(strictData.canonicalSha256, /^[a-f0-9]{64}$/);
  assert.ok(strictData.warnings.some((w: string) => w.includes('TASMA_RISKI')));
});

test('QualityControlView renders cleanly with no DOCX articles and no issue plan while displaying non-native proof badges', () => {
  const html = renderToStaticMarkup(
    React.createElement(QualityControlView, {
      projectId: 'project-empty',
      idmlReports: {},
      articles: [],
      plan: null,
    })
  );
  assert.match(html, /Türkçe Tipografi, NFC ve BiDi/);
  assert.match(html, /Sayı Planı Sayfalama ve Kısıt Sözleşmesi Korumaları/);
  assert.match(html, /proseUnchanged: true/);
  assert.match(html, /nativeLayoutVerified: false/);
  assert.match(html, /nativeHyphenationVerified: false/);
  assert.match(html, /henüz doğrulanacak aktif bir sayı planı bulunmuyor/);
});
