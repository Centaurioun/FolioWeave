import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import {
  EditOperation,
  SCHEMA_VERSION,
  validateStoryTarget,
  VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import {
  applyIssuePlanUpdate,
  estimateHeuristicPageRange,
  validateIssuePlanProposal,
} from '../packages/issue-planner/src/index.ts';
import {
  AdobeInDesignUxpRendererAdapter,
  DryRunStructuralRendererAdapter,
} from '../packages/renderer-contracts/src/index.ts';
import { getAIProviderStatus } from '../packages/ai-provider/src/index.ts';
import {
  buildNonIdmlZipBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
  getSampleArchetypes,
} from '../packages/fixtures/src/index.ts';

test('1. Importing a well-formed non-IDML ZIP is rejected with an actionable reason', async () => {
  const nonIdmlBuffer = await buildNonIdmlZipBuffer();
  await assert.rejects(
    async () => {
      await inspectIdmlBuffer(nonIdmlBuffer, {
        fileId: 'test-non-idml',
        fileName: 'regular-archive.zip',
      });
    },
    (err: Error) => {
      assert.match(err.message, /GECERSIZ_IDML_ARSIVI/);
      return true;
    }
  );
});

test('2 & 4. Parsing IDML with active stories and orphan Story (Self="uc29") distinguishes active vs orphan and blocks orphan updates', async () => {
  const buffer = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const originalHash = crypto.createHash('sha256').update(buffer).digest('hex');

  const report = await inspectIdmlBuffer(buffer, {
    fileId: 'file-idml-orphan-test',
    fileName: 'two-stories.idml',
  });

  // Assert immutable source hash preservation (Assertion 6)
  assert.equal(report.sha256, originalHash);
  assert.equal(
    crypto.createHash('sha256').update(buffer).digest('hex'),
    originalHash,
    'Source buffer bytes must remain completely untouched'
  );

  assert.equal(report.counts.storiesTotal, 3);
  assert.equal(report.counts.storiesActive, 2);
  assert.equal(report.counts.storiesOrphan, 1);

  const storyU310 = report.stories.find((s) => s.storyId === 'u310');
  const storyU320 = report.stories.find((s) => s.storyId === 'u320');
  const storyUc29 = report.stories.find((s) => s.storyId === 'uc29');

  assert.ok(storyU310?.isActive, 'Story u310 must be active');
  assert.ok(storyU320?.isActive, 'Story u320 must be active');
  assert.equal(storyUc29?.isActive, false, 'Story uc29 must be marked as orphan (inactive)');

  const orphanFinding = report.findings.find(
    (f) => f.code === 'ORPHAN_STORY' && f.targetId === 'uc29'
  );
  assert.ok(orphanFinding, 'Must emit ORPHAN_STORY warning for uc29');

  // Verify semantic validator rejects targeting orphan story uc29
  const docContext = {
    fingerprint: report.documentFingerprint,
    activeStoryIds: new Set(report.stories.filter((s) => s.isActive).map((s) => s.storyId)),
    orphanStoryIds: new Set(report.stories.filter((s) => !s.isActive).map((s) => s.storyId)),
    knownFrameIds: new Set(report.textFrames.map((f) => f.frameId)),
    knownArchetypeIds: new Set(['sample-interview-opener']),
    approvedOperationIds: new Set(['op-1', 'op-2']),
  };

  const invalidOrphanOp: EditOperation = {
    schemaVersion: SCHEMA_VERSION,
    operationId: 'op-1',
    documentFingerprint: report.documentFingerprint,
    operation: 'replace_story_content',
    target: { storyId: 'uc29' },
    bindingState: 'confirmed',
    preconditions: [],
    preserve: ['styles'],
    requiresApproval: true,
  };

  assert.throws(
    () => validateStoryTarget(invalidOrphanOp, docContext),
    /YETIM_OYKU_HEDEFLENDI/
  );

  // Verify valid active story with confirmed binding succeeds
  const validActiveOp: EditOperation = {
    schemaVersion: SCHEMA_VERSION,
    operationId: 'op-2',
    documentFingerprint: report.documentFingerprint,
    operation: 'replace_story_content',
    target: { storyId: 'u310' },
    bindingState: 'confirmed',
    preconditions: [],
    preserve: ['styles'],
    requiresApproval: true,
  };

  const validationRes = validateStoryTarget(validActiveOp, docContext);
  assert.equal(validationRes.valid, true);
});

test('3. Active ParentStory must resolve; dangling references become errors', async () => {
  const brokenBuffer = await buildSyntheticIdmlBuffer('broken-ref');
  const report = await inspectIdmlBuffer(brokenBuffer, {
    fileId: 'file-broken',
    fileName: 'broken-ref.idml',
  });

  assert.equal(report.status, 'partially-parsed');
  const danglingFinding = report.findings.find((f) => f.code === 'DANGLING_PARENT_STORY');
  assert.ok(danglingFinding, 'Must detect dangling ParentStory reference');
  assert.equal(danglingFinding.severity, 'error');

  const brokenThreadFinding = report.findings.find((f) => f.code === 'BROKEN_THREAD_LINK');
  assert.ok(brokenThreadFinding, 'Must detect broken NextTextFrame link');

  const missingPkgFinding = report.findings.find((f) => f.code === 'MISSING_DESIGNMAP_TARGET');
  assert.ok(missingPkgFinding, 'Must detect missing story package referenced in designmap.xml');
});

test('5 & 6. Importing DOCX preserves paragraph/source-block order, source hash, and reports tables/footnotes', async () => {
  const simpleBuf = await buildSyntheticDocxBuffer('simple-article');
  const simpleHash = crypto.createHash('sha256').update(simpleBuf).digest('hex');

  const simpleArticle = await parseDocxBuffer(simpleBuf, {
    articleId: 'art-simple',
    sourceFileId: 'file-simple',
    fileName: 'simple-article.docx',
  });

  assert.equal(simpleArticle.sourceSha256, simpleHash);
  assert.equal(simpleArticle.segments.length, 8);
  assert.equal(simpleArticle.segments[0].sourceBlockId, 'block-1');
  assert.equal(simpleArticle.segments[0].role, 'headline');
  assert.match(simpleArticle.segments[0].text, /Anadolu Modernizminde/);
  assert.equal(simpleArticle.segments[1].role, 'subtitle');
  assert.equal(simpleArticle.segments[2].role, 'byline');
  assert.equal(simpleArticle.segments[3].role, 'lead');
  assert.equal(simpleArticle.segments[4].role, 'heading');
  assert.equal(simpleArticle.segments[4].headingLevel, 2);
  assert.equal(simpleArticle.segments[6].role, 'pullQuote');

  // Complex DOCX with table, footnote, and embedded image
  const complexBuf = await buildSyntheticDocxBuffer('complex-article');
  const complexArticle = await parseDocxBuffer(complexBuf, {
    articleId: 'art-complex',
    sourceFileId: 'file-complex',
    fileName: 'complex-article.docx',
  });

  assert.equal(complexArticle.editorialType, 'interview');
  assert.equal(complexArticle.lossAccounting.tablesDetected, 1);
  assert.equal(complexArticle.lossAccounting.footnotesDetected, 1);
  assert.equal(complexArticle.lossAccounting.embeddedMediaCount, 1);
  assert.ok(complexArticle.lossAccounting.reviewRequiredBlocks >= 3);

  const tableSeg = complexArticle.segments.find((s) => s.role === 'table');
  assert.ok(tableSeg, 'Table segment must be extracted in order');
  assert.equal(tableSeg.tableMetadata?.rows, 3);
  assert.equal(tableSeg.tableMetadata?.cols, 3);

  const footnoteSeg = complexArticle.segments.find((s) => s.role === 'footnote');
  assert.ok(footnoteSeg, 'Footnote segment must be extracted');
  assert.match(footnoteSeg.text, /İstanbul Matbaacılık Tarihi Arşivi/);
});

test('7 & 11. Issue plan validation rejects unknown objects, orphan stories, and version conflicts', async () => {
  const idmlBuf = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const idmlReport = await inspectIdmlBuffer(idmlBuf, {
    fileId: 'idml-1',
    fileName: 'two-stories.idml',
  });

  const docxBuf = await buildSyntheticDocxBuffer('simple-article');
  const article = await parseDocxBuffer(docxBuf, {
    articleId: 'art-1',
    sourceFileId: 'docx-1',
    fileName: 'simple-article.docx',
  });

  const archetypes = getSampleArchetypes();
  const context = {
    knownArticleIds: new Set([article.articleId]),
    knownArchetypeIds: new Set(archetypes.map((a) => a.archetypeId)),
    inspectedIdmlByFileId: new Map([[idmlReport.fileId, idmlReport]]),
  };

  const validPlan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-1',
    projectId: 'proj-1',
    publicationId: 'pub-1',
    issueTitle: 'Güz 2026 Sayısı',
    issueNumber: '49',
    version: 1,
    updatedAt: new Date().toISOString(),
    status: 'proposed',
    targetPageBudget: 64,
    articles: [
      {
        articleId: 'art-1',
        position: 1,
        sectionLabel: 'Mimari Dosya',
        archetypeCandidates: ['sample-essay-two-col'],
        estimatedPages: estimateHeuristicPageRange(article, archetypes[1]),
        targetIssueFileId: 'idml-1',
        targetStoryId: 'u320',
        bindingStatus: 'inferred',
        locked: false,
        reviewRequired: true,
      },
    ],
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: false,
  };

  const validated = validateIssuePlanProposal(validPlan, context);
  assert.equal(validated.valid, true);

  // Reject unknown articleId
  assert.throws(() => {
    validateIssuePlanProposal(
      {
        ...validPlan,
        articles: [{ ...validPlan.articles[0], articleId: 'unknown-article-999' }],
      },
      context
    );
  }, /BILINMEYEN_MAKALE_REFERANSI/);

  // Reject binding to orphan story uc29
  assert.throws(() => {
    validateIssuePlanProposal(
      {
        ...validPlan,
        articles: [{ ...validPlan.articles[0], targetStoryId: 'uc29' }],
      },
      context
    );
  }, /YETIM_OYKU_BAGLANTISI_REDDEDILDI/);

  // Version conflict rejection (Assertion 11)
  const updatedOnce = applyIssuePlanUpdate(
    validPlan,
    1,
    { issueTitle: 'Güz 2026 — Revizyon 2' },
    context
  );
  assert.equal(updatedOnce.plan.version, 2);

  assert.throws(() => {
    // Attempt update with stale expectedVersion = 1
    applyIssuePlanUpdate(
      updatedOnce.plan,
      1,
      { issueTitle: 'Eski Sürüm Üzerine Yazma Denemesi' },
      context
    );
  }, /SURUM_CAKISMASI/);
});

test('8 & 9. Missing API key does not block deterministic inspection; unsupported native exports report not-configured', async () => {
  const aiStatus = getAIProviderStatus();
  assert.equal(aiStatus.mode, 'server-side-opt-in');

  const indesignAdapter = new AdobeInDesignUxpRendererAdapter();
  const capabilities = await indesignAdapter.capabilities();
  assert.equal(capabilities.length, 0);

  const renderRes = await indesignAdapter.render({
    projectId: 'proj-1',
    issuePlanId: 'plan-1',
    designProfileVersion: '0.1.0',
    approvedOperations: [],
    outputDirectoryId: 'out-1',
  });
  assert.equal(renderRes.status, 'not-configured');
  assert.equal(renderRes.artifacts.length, 0);

  const dryRunAdapter = new DryRunStructuralRendererAdapter();
  const dryRes = await dryRunAdapter.render({
    projectId: 'proj-1',
    issuePlanId: 'plan-1',
    designProfileVersion: '0.1.0',
    approvedOperations: [],
    outputDirectoryId: 'out-1',
  });
  assert.equal(dryRes.status, 'structurally-validated');
  assert.equal(dryRes.artifacts[0].kind, 'report');
});

test('10. ZIP path traversal (Zip-Slip) and external XML entity payloads (XXE) are rejected', async () => {
  // 1. Zip-Slip path traversal test
  const zipSlip = new JSZip();
  const rawSlipBuffer = await zipSlip.generateAsync({ type: 'nodebuffer' });
  // Create a zip with '../evil.xml' by manipulating JSZip files map
  const slipZip = await JSZip.loadAsync(rawSlipBuffer);
  slipZip.file('../evil.xml', '<Document/>');
  const maliciousZipBuf = await slipZip.generateAsync({ type: 'nodebuffer' });

  await assert.rejects(
    async () => {
      await inspectIdmlBuffer(maliciousZipBuf, {
        fileId: 'slip-1',
        fileName: 'zip-slip.idml',
      });
    },
    /GUVENSIZ_ARSIV_YOLU/
  );

  // 2. XXE / DOCTYPE entity expansion test
  const xxeBuf = await buildSyntheticIdmlBuffer('xxe-attack');
  await assert.rejects(
    async () => {
      await inspectIdmlBuffer(xxeBuf, {
        fileId: 'xxe-1',
        fileName: 'xxe.idml',
      });
    },
    /GUVENLIK_IHLALI_XXE/
  );
});

test('12. Threaded Story across multiple TextFrames and spreads resolves all links accurately', async () => {
  const buf = await buildSyntheticIdmlBuffer('threaded-story');
  const report = await inspectIdmlBuffer(buf, {
    fileId: 'threaded-1',
    fileName: 'threaded-story.idml',
  });

  assert.equal(report.status, 'parsed');
  assert.equal(report.counts.spreads, 2);
  assert.equal(report.counts.textFrames, 3);
  assert.equal(report.counts.storiesActive, 1);

  const story = report.stories[0];
  assert.equal(story.storyId, 'u500');
  assert.deepEqual(story.referencedByFrameIds, ['tf_chain_1', 'tf_chain_2', 'tf_chain_3']);
  assert.deepEqual(story.referencedOnSpreadIds, ['u401', 'u402']);
});
