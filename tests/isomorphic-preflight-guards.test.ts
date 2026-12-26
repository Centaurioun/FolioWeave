import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  SCHEMA_VERSION,
  type StructuredArticle,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import {
  auditTurkishTypography,
  canonicalizeLayoutConstraintContract,
  computeLayoutConstraintHash,
  detectUnicodeScriptsAndDirection,
  LayoutConstraintContractSchema,
  sha256Hex,
  UNASSIGNED_ARCHETYPE_ID,
  verifyLayoutConstraintContractIntegrity,
} from '../packages/issue-planner/src/index.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import {
  acquireProjectWriterLease,
  bindProjectRepository,
} from '../src/server/writer-authority.ts';
import { createAppServer } from '../server.ts';
import { QualityControlView } from '../src/components/DesignDnaAndQualityViews.tsx';

const nodeSha256Hex = (utf8Text: string): string =>
  crypto.createHash('sha256').update(utf8Text, 'utf8').digest('hex');

async function makeApiContext(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-isomorphic-guards-'));
  let cleanupLease: Awaited<ReturnType<typeof acquireProjectWriterLease>> | undefined;
  let cleanupServer: Server | undefined;
  t.after(async () => {
    if (cleanupServer?.listening) {
      await new Promise<void>((resolve, reject) => cleanupServer!.close((error) => (error ? reject(error) : resolve())));
    }
    if (cleanupLease) await cleanupLease.release();
    await rm(root, { recursive: true, force: true });
  });
  const lease = await acquireProjectWriterLease(root, { createRoot: false, adjustRootPermissions: false });
  cleanupLease = lease;
  const repository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, repository);
  await repository.ensureInitialized();
  const project = repository.createProject({
    name: 'Synthetic Preflight Project',
    publicationTitle: 'Synthetic Editorial Review',
  });
  const idml = await repository.ingestBuffer(
    project.projectId,
    'synthetic-layout.idml',
    await buildSyntheticIdmlBuffer('threaded-story'),
    false
  );
  const docx = await repository.ingestBuffer(
    project.projectId,
    'synthetic-article.docx',
    await buildSyntheticDocxBuffer('simple-article'),
    false
  );
  assert.ok(idml.idmlReport && docx.article);
  const app = await createAppServer({ projectRepository: repository, dataRoot: path.join(root, 'runtime') });
  const localApiToken = typeof app.locals.localApiToken === 'string' ? app.locals.localApiToken : '';
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  cleanupServer = server;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    localApiToken,
    project,
    repository,
    idml,
    article: docx.article,
  };
}

async function apiJson(
  baseUrl: string,
  method: 'POST' | 'PATCH' | 'GET',
  route: string,
  body?: unknown,
  localApiToken?: string
) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      ...(localApiToken ? { 'X-FolioWeave-Local-Token': localApiToken } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { response, json: (await response.json()) as Record<string, any> };
}

test('isomorphic sha256Hex matches node:crypto byte-for-byte across ASCII, Turkish NFC/NFD, Arabic, Hebrew, and padding boundaries', () => {
  const fixtures = [
    '',
    'abc',
    'a'.repeat(55),
    'a'.repeat(56),
    'a'.repeat(64),
    'a'.repeat(128),
    'Pijamalı hasta yağız şoföre çabucak güvendi. İstanbul, Iğdır, Çağla, Ömer, Şule, Ümit.',
    'I\u0307stanbul ve c\u0327ag\u0306das\u0327',
    'مرحبا بالعالم في مجلة أدبية',
    'שלום עולם במגזין תרבות',
    'İstanbul و שלום — \u00AD мягкий дефис 📚',
  ];

  for (const sample of fixtures) {
    const isomorphic = sha256Hex(sample);
    const nativeNode = nodeSha256Hex(sample);
    assert.equal(isomorphic, nativeNode, `SHA-256 mismatch for input length ${sample.length}`);
    assert.match(isomorphic, /^[a-f0-9]{64}$/);

    const defaultAudit = auditTurkishTypography(sample);
    const nodeAudit = auditTurkishTypography(sample, { sha256Hex: nodeSha256Hex });
    assert.equal(defaultAudit.sourceSha256, nativeNode);
    assert.deepEqual(defaultAudit, nodeAudit);
    assert.equal(defaultAudit.proseUnchanged, true);
    assert.equal(defaultAudit.nativeHyphenationVerified, false);
  }
});

test('packages/issue-planner barrel exports computeLayoutConstraintHash with browser/Node SHA-256 parity', () => {
  const contract = LayoutConstraintContractSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-parity-1',
    projectId: 'proj-parity-1',
    expectedPlanVersion: 3,
    targetPageBudget: 24,
    writingDirection: 'mixed',
    typographyLocale: 'tr-TR',
    evidenceClassification: 'heuristic-unmeasured',
    nativeLayoutVerified: false,
    sourceDocumentFingerprints: {
      artB: 'b'.repeat(64),
      artA: 'a'.repeat(64),
    },
    sectionConstraints: [],
    lockedArticles: [],
    notes: ['Türkçe NFC ve BiDi kontrolü — مرحبا / שלום'],
  });

  const canonical = canonicalizeLayoutConstraintContract(contract);
  const browserHash = computeLayoutConstraintHash(contract);
  const nodeHash = computeLayoutConstraintHash(contract, { sha256Hex: nodeSha256Hex });
  assert.equal(browserHash, nodeHash);
  assert.equal(browserHash, nodeSha256Hex(canonical));

  const verifiedBrowser = verifyLayoutConstraintContractIntegrity(contract, nodeHash);
  const verifiedNode = verifyLayoutConstraintContractIntegrity(contract, browserHash, {
    sha256Hex: nodeSha256Hex,
  });
  assert.equal(verifiedBrowser.valid, true);
  assert.equal(verifiedNode.canonicalSha256, browserHash);
});

test('POST and PATCH /api/issue-plans enforce guardPaginationPlanProposal and return canonical LayoutConstraintContract hashes', async (t) => {
  const { baseUrl, localApiToken, project, idml, article, repository } = await makeApiContext(t);
  const story = idml.idmlReport!.stories.find((candidate) => candidate.isActive)!;
  const articleItem = {
    articleId: article.articleId,
    position: 1,
    sectionLabel: 'Deneme',
    archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
    estimatedPages: { min: 4, max: 6, source: 'heuristic-unmeasured' },
    targetIssueFileId: idml.file.fileId,
    targetStoryId: story.storyId,
    bindingStatus: 'unassigned',
    locked: true,
    reviewRequired: true,
  };

  // 1. POST with tight budget triggers honest overset warning and returns canonical LayoutConstraintContract + hash
  const created = await apiJson(baseUrl, 'POST', '/api/issue-plans', {
    projectId: project.projectId,
    planId: 'plan-guarded-1',
    issueTitle: 'Korumalı Sayı Planı',
    issueNumber: '10',
    targetPageBudget: 2,
    articles: [articleItem],
  }, localApiToken);
  assert.equal(created.response.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.paginationGuard.valid, true);
  assert.equal(created.json.paginationGuard.oversetDetected, true);
  assert.equal(created.json.paginationGuard.proseLossDetected, false);
  assert.equal(created.json.paginationGuard.nativeLayoutVerified, false);
  assert.ok(created.json.warnings.some((w: string) => w.includes('TASMA_RISKI')));

  const expectedCreateHash = computeLayoutConstraintHash(created.json.layoutConstraintContract);
  assert.equal(created.json.layoutConstraintHash, expectedCreateHash);
  assert.equal(created.json.layoutConstraintContract.nativeLayoutVerified, false);
  assert.equal(created.json.layoutConstraintContract.lockedArticles.length, 1);

  // 2. PATCH updating budget resolves overset and updates canonical hash
  const patched = await apiJson(baseUrl, 'PATCH', '/api/issue-plans/plan-guarded-1', {
    expectedVersion: created.json.plan.version,
    targetPageBudget: 12,
  }, localApiToken);
  assert.equal(patched.response.status, 200, JSON.stringify(patched.json));
  assert.equal(patched.json.paginationGuard.oversetDetected, false);
  assert.equal(patched.json.paginationGuard.planVersion, 2);
  assert.equal(
    patched.json.layoutConstraintHash,
    computeLayoutConstraintHash(patched.json.layoutConstraintContract)
  );
  assert.notEqual(patched.json.layoutConstraintHash, created.json.layoutConstraintHash);

  // 3. PATCH fails closed (422) on prose loss / word-count mismatch without mutating stored plan
  const proseLoss = await apiJson(baseUrl, 'PATCH', '/api/issue-plans/plan-guarded-1', {
    expectedVersion: patched.json.plan.version,
    proposedProse: [
      {
        articleId: article.articleId,
        blockIds: article.segments.slice(0, 1).map((s) => s.sourceBlockId),
        wordCount: article.lossAccounting.totalWordsExtracted,
      },
    ],
  }, localApiToken);
  assert.equal(proseLoss.response.status, 422);
  assert.match(String(proseLoss.json.error), /METIN_KAYBI_ENGELLENDI/);
  assert.equal(repository.getIssuePlan('plan-guarded-1')!.version, 2);

  // 4. PATCH fails closed (409) on stale version
  const stale = await apiJson(baseUrl, 'PATCH', '/api/issue-plans/plan-guarded-1', {
    expectedVersion: 1,
    issueTitle: 'Stale',
  }, localApiToken);
  assert.equal(stale.response.status, 409);
  assert.equal(repository.getIssuePlan('plan-guarded-1')!.version, 2);
});

test('QualityControlView renders Turkish typography, BiDi, and overset diagnostics with explicit non-native labels', () => {
  const article: StructuredArticle = {
    schemaVersion: SCHEMA_VERSION,
    articleId: 'art-qc-1',
    sourceFileId: 'file-1',
    sourceFileName: 'karisik.docx',
    sourceSha256: 'c'.repeat(64),
    importedAt: '2026-12-25T00:00:00.000Z',
    title: 'İstanbul ve BiDi Denemesi',
    bylineCandidate: null,
    subtitleCandidate: null,
    editorialType: 'essay',
    segments: [
      {
        sourceBlockId: 'block-1',
        orderIndex: 0,
        role: 'headline',
        styleName: 'Heading1',
        headingLevel: 1,
        text: 'I\u0307stanbul\'\u00ADda ara\u00AD\u00ADlık ve السلام عليكم',
        charCount: 38,
        wordCount: 5,
        inlineFormatting: {
          hasBold: false,
          hasItalic: false,
          hasUnderline: false,
          hasLinks: false,
          hasFootnoteRefs: false,
          isPartialRunFormatting: false,
        },
        unsupportedFormattingFlags: [],
        revisions: [],
        referencedFootnoteIds: [],
        preservationStatus: 'preserved',
        notes: [],
      },
    ],
    images: [],
    lossAccounting: {
      totalSourceBlocks: 1,
      preservedBlocks: 1,
      reviewRequiredBlocks: 0,
      unsupportedBlocks: 0,
      totalCharactersExtracted: 38,
      totalWordsExtracted: 5,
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

  const oversetPlan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-qc-1',
    projectId: 'proj-qc-1',
    publicationId: 'pub-qc-1',
    issueTitle: 'Sayı 50',
    issueNumber: '50',
    version: 1,
    status: 'proposed',
    targetPageBudget: 2,
    updatedAt: '2026-12-25T00:00:00.000Z',
    isSampleData: true,
    createdBy: 'sample-seed',
    nativeLayoutVerified: false,
    articles: [
      {
        articleId: 'art-qc-1',
        position: 1,
        sectionLabel: 'Deneme',
        archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
        bindingStatus: 'unassigned',
        estimatedPages: {
          min: 4,
          max: 6,
          source: 'heuristic-unmeasured',
          rationale: 'Sezgisel tahmin',
        },
        locked: false,
        reviewRequired: true,
      },
    ],
  };

  const dirReport = detectUnicodeScriptsAndDirection(article.segments[0]!.text);
  assert.equal(dirReport.detectedDirection, 'mixed');

  const html = renderToStaticMarkup(
    React.createElement(QualityControlView, {
      idmlReports: {},
      articles: [article],
      plan: oversetPlan,
    })
  );

  assert.match(html, /Yerel Olmayan Sentetik Ön Denetim/);
  assert.match(html, /nativeHyphenationVerified: false/);
  assert.match(html, /nativeLayoutVerified: false/);
  assert.match(html, /proseUnchanged: true/);
  assert.match(html, /NON_NFC_TURKISH_DIACRITIC/);
  assert.match(html, /CONSECUTIVE_SOFT_HYPHENS/);
  assert.match(html, /MIXED_SCRIPT_BIDI_REVIEW_REQUIRED/);
  assert.match(html, /TASMA_RISKI/);
  assert.match(html, /TAŞMA TESPİT EDİLDİ/);
});
