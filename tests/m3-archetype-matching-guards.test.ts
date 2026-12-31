import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  detectSignatureVsMarginBylineDuplication,
  deriveLayoutArchetypes,
  extractPublicationLayoutFeatures,
  summarizeArchetypeRoleSlots,
} from '../packages/design-dna/src/index.ts';
import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import type { IdmlInspectionReport } from '../packages/contracts/src/r14/idml-inspection.ts';
import { SCHEMA_VERSION } from '../packages/contracts/src/r14/schema-version.ts';
import { VersionedIssuePlanSchema } from '../packages/contracts/src/r14/issue-plan.ts';
import {
  countEditorialRoleSlots,
  detectBylineSignatureDuplication,
} from '../src/server/design-slot-mapping.ts';
import { reviewIssueMappings } from '../src/server/issue-mapping-review.ts';
import { rankIssueTemplates } from '../src/server/issue-template-ranking.ts';
import { detectUnexplainedLeftoverImages } from '../src/server/production/linked-frames.ts';
import { resolveTemplateChoices } from '../src/server/production/template-choice.ts';
import {
  assertNoUnexplainedTemplateLeftovers,
  templateRemainders,
} from '../src/server/template-remainders.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';

test('M3 (P30): separates all 10 editorial role slots with observation counts and detects author-signature vs margin-byline duplication without deleting either', () => {
  const styles = [
    'Title',
    'Kicker',
    'Margin Byline',
    'Author Signature',
    'Body Text',
    'Spot Dek',
    'Caption',
    'Photo Credit',
    'Folio Header',
    'Künye Fixed',
    'Ad FullPage',
  ];

  const roleCounts = countEditorialRoleSlots(styles);
  const roles = new Set(roleCounts.map((r) => r.role));
  for (const expected of ['title', 'kicker', 'byline', 'body', 'spot', 'caption', 'credit', 'folio', 'fixed', 'ad'] as const) {
    assert.ok(roles.has(expected), `Expected editorial role slot "${expected}"`);
  }
  const bylineEntry = roleCounts.find((r) => r.role === 'byline')!;
  assert.equal(bylineEntry.observationCount, 2);

  const dup = detectBylineSignatureDuplication(styles);
  assert.equal(dup.detected, true);
  assert.equal(dup.resolutionRequired, true);
  assert.deepEqual(dup.marginBylineStyles, ['Margin Byline']);
  assert.deepEqual(dup.authorSignatureStyles, ['Author Signature']);

  // Regression: Turkish margin-byline vs end-signature styles containing "İmza"
  const turkishDup = detectBylineSignatureDuplication(['Üst İmza', 'Son İmza']);
  assert.equal(turkishDup.detected, true);
  assert.equal(turkishDup.resolutionRequired, true);
  assert.deepEqual(turkishDup.marginBylineStyles, ['Üst İmza']);
  assert.deepEqual(turkishDup.authorSignatureStyles, ['Son İmza']);

  const marjDup = detectBylineSignatureDuplication(['Marj İmza', 'Yazar İmzası']);
  assert.equal(marjDup.detected, true);
  assert.deepEqual(marjDup.marginBylineStyles, ['Marj İmza']);
  assert.deepEqual(marjDup.authorSignatureStyles, ['Yazar İmzası']);

  // Also test archetype-level role slot summary and byline/signature duplication
  const syntheticReport: IdmlInspectionReport = {
    schemaVersion: SCHEMA_VERSION,
    fileId: 'slot-test',
    fileName: 'slot-test.idml',
    sha256: '4'.repeat(64),
    documentFingerprint: 'fp-slot-test',
    inspectedAt: '2026-10-27T00:00:00.000Z',
    idmlVersion: '18.0',
    status: 'parsed',
    previewMode: 'approximate-structural-idml',
    counts: {
      zipEntries: 6,
      totalUncompressedBytes: 10000,
      spreads: 1,
      masterSpreads: 0,
      pages: 2,
      storiesTotal: 1,
      storiesActive: 1,
      storiesOrphan: 0,
      storiesMasterOnly: 0,
      textFrames: 2,
      imageFrames: 0,
      nestedGroupFrames: 0,
      paragraphStyles: 4,
      characterStyles: 0,
      objectStyles: 0,
      swatches: 0,
    },
    zipManifest: [],
    spreads: [
      {
        spreadId: 'sp-1',
        filePath: 'Spreads/Spread_1.xml',
        spreadType: 'document-spread',
        pageCount: 2,
        pages: [
          { pageId: 'pg-1', name: '1', appliedMaster: null, geometricBounds: { top: 0, left: 0, bottom: 700, right: 500 }, worldBounds: { top: 0, left: 0, bottom: 700, right: 500 } },
          { pageId: 'pg-2', name: '2', appliedMaster: null, geometricBounds: { top: 0, left: 500, bottom: 700, right: 1000 }, worldBounds: { top: 0, left: 500, bottom: 700, right: 1000 } },
        ],
        textFrameIds: ['tf-title', 'tf-body'],
        imageFrameIds: [],
      },
    ],
    stories: [
      {
        storyId: 'st-1',
        filePath: 'Stories/Story_1.xml',
        characterCount: 1500,
        wordCount: 250,
        paragraphCount: 8,
        sampleExcerpt: 'text',
        appliedParagraphStyles: ['p-kicker', 'p-byline', 'p-imza', 'p-body'],
        appliedCharacterStyles: [],
        referencedByFrameIds: ['tf-title', 'tf-body'],
        referencedOnSpreadIds: ['sp-1'],
        referencedByMasterFrameIds: [],
        referencedOnMasterSpreadIds: [],
        isActive: true,
        storyContext: 'document-active',
        editSafety: 'safe-editable',
        unsupportedConstructs: [],
      },
    ],
    textFrames: [
      {
        frameId: 'tf-title',
        spreadId: 'sp-1',
        spreadType: 'document-spread',
        isVisible: true,
        pageId: 'pg-1',
        pageName: '1',
        parentStoryId: null,
        parentStoryResolved: false,
        previousFrameId: null,
        nextFrameId: null,
        nestingDepth: 0,
        resolutionConfidence: 'exact',
        objectStyle: 'Title',
        bounds: { top: 30, left: 30, bottom: 90, right: 470 },
        worldBounds: { top: 30, left: 30, bottom: 90, right: 470 },
        columnCount: 1,
      },
      {
        frameId: 'tf-body',
        spreadId: 'sp-1',
        spreadType: 'document-spread',
        isVisible: true,
        pageId: 'pg-1',
        pageName: '1',
        parentStoryId: 'st-1',
        parentStoryResolved: true,
        previousFrameId: null,
        nextFrameId: null,
        nestingDepth: 0,
        resolutionConfidence: 'exact',
        objectStyle: 'Body',
        bounds: { top: 100, left: 30, bottom: 660, right: 470 },
        worldBounds: { top: 100, left: 30, bottom: 660, right: 470 },
        columnCount: 2,
      },
    ],
    imageFrames: [],
    styles: [
      { styleId: 'p-kicker', name: 'Kicker', kind: 'paragraph', basedOn: null, fontFamily: 'Sans', pointSize: 10, leading: '12pt' },
      { styleId: 'p-byline', name: 'Byline', kind: 'paragraph', basedOn: null, fontFamily: 'Sans', pointSize: 9, leading: '11pt' },
      { styleId: 'p-imza', name: 'Yazar Imza', kind: 'paragraph', basedOn: null, fontFamily: 'Serif', pointSize: 9, leading: '11pt' },
      { styleId: 'p-body', name: 'Body', kind: 'paragraph', basedOn: null, fontFamily: 'Serif', pointSize: 10, leading: '14pt' },
    ],
    fonts: ['Sans', 'Serif'],
    swatches: [],
    findings: [],
    isSampleData: false,
  };

  const features = extractPublicationLayoutFeatures(syntheticReport);
  const [arch] = deriveLayoutArchetypes(features, 'era-slots');
  assert.ok(arch);

  const dupArch = detectSignatureVsMarginBylineDuplication(arch);
  assert.equal(dupArch.detected, true);
  assert.equal(dupArch.requiresEditorDecision, true);
  // Both slots remain present, neither silently deleted
  assert.ok(arch.slots.some((s) => s.role === 'byline'));
  assert.ok(arch.slots.some((s) => s.role === 'author-bio'));

  const obs = summarizeArchetypeRoleSlots([arch]);
  assert.ok(obs.some((o) => o.role === 'title' && o.observationCount === 1));
  assert.ok(obs.some((o) => o.role === 'byline' && o.observationCount === 2));
});

test('M3 (P30/P31): unexplained previous-issue text & image leftovers block placement, and uc29 orphan stories are rejected', async () => {
  const orphanIdml = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const report = await inspectIdmlBuffer(orphanIdml, {
    fileId: 'file-orphan',
    fileName: 'two-stories.idml',
  });

  // Add an unexplained leftover linked image frame to test image leftover blocking
  const reportWithImage: IdmlInspectionReport = {
    ...report,
    imageFrames: [
      {
        frameId: 'img-leftover-1',
        spreadId: report.spreads[0]!.spreadId,
        spreadType: 'document-spread',
        isVisible: true,
        pageId: report.spreads[0]!.pages[0]!.pageId,
        pageName: report.spreads[0]!.pages[0]!.name,
        parentGroupId: null,
        nestingDepth: 0,
        resolutionConfidence: 'exact',
        linkedResourceUri: 'file:///old-issue/photo.jpg',
        bounds: { top: 50, left: 50, bottom: 200, right: 200 },
        worldBounds: { top: 50, left: 50, bottom: 200, right: 200 },
      },
    ],
  };

  const activeIds = report.stories.filter((s) => s.isActive).map((s) => s.storyId);
  const remainders = templateRemainders(reportWithImage, activeIds);
  assert.equal(remainders.summary.unexplainedImageLeftovers, 1);
  assert.equal(remainders.summary.placementBlocked, true);
  assert.ok(remainders.summary.blockingReasons.some((r) => r.startsWith('UNEXPLAINED_IMAGE_LEFTOVERS')));
  assert.throws(
    () => assertNoUnexplainedTemplateLeftovers(reportWithImage, activeIds),
    /UNEXPLAINED_TEMPLATE_LEFTOVERS/,
  );

  const dummyPlan = VersionedIssuePlanSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-leftover-check',
    projectId: 'proj-leftover',
    publicationId: 'pub-leftover',
    issueTitle: 'Leftover Check',
    issueNumber: '1',
    version: 1,
    updatedAt: '2026-10-27T00:00:00.000Z',
    status: 'proposed',
    targetPageBudget: 16,
    articles: [],
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: false,
  });
  const leftoverImages = detectUnexplainedLeftoverImages(dummyPlan, reportWithImage);
  assert.equal(leftoverImages.length, 1);
  assert.equal(leftoverImages[0]!.reason, 'UNEXPLAINED_PREVIOUS_ISSUE_IMAGE');
});

test('M3 (P31): deterministic ranking explanations, tie/conflict holds, and mapping review leftover/duplication flags', async () => {
  const choices = resolveTemplateChoices([
    {
      position: 1,
      protectedItem: false,
      roleReview: false,
      options: [
        { storyId: 's1', score: 0.9, confidence: 0.85 },
        { storyId: 's2', score: 0.9, confidence: 0.85 },
      ],
    },
    {
      position: 2,
      protectedItem: false,
      roleReview: true,
      options: [{ storyId: 's3', score: 0.95, confidence: 0.9 }],
    },
  ]);
  assert.equal(choices[0]!.reason, 'equal-score');
  assert.ok(choices[0]!.explanation.length > 0);
  assert.equal(choices[1]!.reason, 'role-review');
  assert.equal(choices[1]!.match, null);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-m3-rank-'));
  try {
    const repo = await createLeasedTestProjectRepository(tmpDir);
    const created = repo.createProject({ name: 'Test Pub', publicationTitle: 'Test Pub' });

    const idml1 = await buildSyntheticIdmlBuffer('minimal-valid');
    const idml2 = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
    const ing1 = await repo.ingestBuffer(created.projectId, 'ref-1.idml', idml1, false);
    const ing2 = await repo.ingestBuffer(created.projectId, 'ref-2.idml', idml2, false);
    const docx = await buildSyntheticDocxBuffer('simple-article');
    const docxIng = await repo.ingestBuffer(created.projectId, 'art-1.docx', docx, false);

    const plan = VersionedIssuePlanSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      planId: 'plan-m3-rank',
      projectId: created.projectId,
      publicationId: 'pub-test',
      issueTitle: 'Test Pub 1',
      issueNumber: '1',
      version: 1,
      updatedAt: '2026-10-27T00:00:00.000Z',
      status: 'proposed',
      targetPageBudget: 16,
      articles: [
        {
          articleId: docxIng.article!.articleId,
          position: 1,
          sectionLabel: 'Deneme',
          archetypeCandidates: ['unassigned-archetype'],
          estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' },
          targetIssueFileId: ing2.file.fileId,
          targetStoryId: 'uc29', // orphan story!
          bindingStatus: 'confirmed',
          locked: false,
          reviewRequired: true,
        },
      ],
      createdBy: 'user-authored',
      nativeLayoutVerified: false,
      isSampleData: false,
    });
    repo.saveIssuePlan(plan);

    const ranked = rankIssueTemplates(repo, {
      projectId: created.projectId,
      planId: plan.planId,
      expectedVersion: 1,
      references: [
        { fileId: ing1.file.fileId, sourceSha256: ing1.file.sha256 },
        { fileId: ing2.file.fileId, sourceSha256: ing2.file.sha256 },
      ],
      view: 'ranking',
      offset: 0,
    });
    assert.equal(ranked.total, 2);
    const firstRanked = ranked.items[0] as { selectionExplanation?: string };
    assert.ok(firstRanked.selectionExplanation);

    const mappingReview = await reviewIssueMappings(repo, {
      projectId: created.projectId,
      planId: plan.planId,
      expectedVersion: 1,
      layoutFileId: ing2.file.fileId,
      layoutSha256: ing2.file.sha256,
      offset: 0,
    });
    // Orphan story uc29 must trigger UNSAFE_TARGET, and unassigned active story must trigger UNEXPLAINED_TEMPLATE_LEFTOVERS
    assert.ok(mappingReview.items[0]!.issues.includes('UNSAFE_TARGET'));
    assert.ok(mappingReview.planIssues.includes('UNEXPLAINED_TEMPLATE_LEFTOVERS'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
