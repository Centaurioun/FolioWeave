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
import { decodeXmlEntities, inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import { parseDocxBuffer } from '../packages/docx-core/src/index.ts';
import {
  applyIssuePlanUpdate,
  estimateHeuristicPageRange,
  UNASSIGNED_ARCHETYPE_ID,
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
import { ProjectRepository } from '../src/server/repository.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acquireProjectWriterLease, bindProjectRepository } from '../src/server/writer-authority.ts';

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
  assert.equal(storyU310?.storyContext, 'document-active');
  assert.equal(storyU310?.editSafety, 'safe-editable');

  assert.ok(storyU320?.isActive, 'Story u320 must be active');
  assert.equal(storyUc29?.isActive, false, 'Story uc29 must be marked as orphan (inactive)');
  assert.equal(storyUc29?.storyContext, 'orphan');
  assert.equal(storyUc29?.editSafety, 'unsupported-read-only');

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
    preserve: [],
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
    preserve: [],
    requiresApproval: true,
  };

  const validationRes = validateStoryTarget(validActiveOp, docContext);
  assert.equal(validationRes.valid, true);
});

test('hidden TextFrames and frames on hidden Layers do not make a Story an editable active target', async () => {
  const original = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  for (const hiddenBy of ['frame', 'group', 'layer'] as const) {
    const zip = await JSZip.loadAsync(original);
    const spreadFile = zip.file('Spreads/Spread_u300.xml');
    assert.ok(spreadFile);
    let spread = await spreadFile.async('string');
    if (hiddenBy === 'frame') {
      spread = spread.replace('TextFrame Self="tf_opener_24"', 'TextFrame Self="tf_opener_24" Visible="false"');
    } else if (hiddenBy === 'group') {
      spread = spread.replace('TextFrame Self="tf_opener_24"', 'Group Self="group_hidden" Visible="false"><TextFrame Self="tf_opener_24"');
      spread = spread.replace('</TextFrame>', '</TextFrame></Group>');
    } else {
      spread = spread.replace('TextFrame Self="tf_opener_24"', 'TextFrame Self="tf_opener_24" ItemLayer="layer_hidden"');
      const designmapFile = zip.file('designmap.xml');
      assert.ok(designmapFile);
      const designmap = (await designmapFile.async('string')).replace('</Document>', '<idPkg:Layer src="Resources/Layers.xml"/></Document>');
      zip.file('designmap.xml', designmap);
      zip.file('Resources/Layers.xml', '<idPkg:Layer xmlns:idPkg="urn:test"><Layer Self="layer_hidden" Visible="false"/></idPkg:Layer>');
    }
    zip.file('Spreads/Spread_u300.xml', spread);
    const hiddenBuffer = await zip.generateAsync({ type: 'nodebuffer' });
    const report = await inspectIdmlBuffer(hiddenBuffer, { fileId: `hidden-${hiddenBy}`, fileName: 'hidden.idml' });
    const story = report.stories.find((candidate) => candidate.storyId === 'u310');
    assert.equal(story?.isActive, false);
    assert.equal(story?.storyContext, 'hidden-only');
    assert.equal(report.textFrames.find((frame) => frame.frameId === 'tf_opener_24')?.isVisible, false);
    const op: EditOperation = {
      schemaVersion: SCHEMA_VERSION,
      operationId: `hidden-${hiddenBy}-operation`,
      documentFingerprint: report.documentFingerprint,
      operation: 'replace_story_content',
      target: { storyId: 'u310' },
      bindingState: 'confirmed',
      preconditions: [],
      preserve: [],
      requiresApproval: false,
    };
    assert.throws(
      () => validateStoryTarget(op, {
        fingerprint: report.documentFingerprint,
        activeStoryIds: new Set(report.stories.filter((candidate) => candidate.isActive).map((candidate) => candidate.storyId)),
        orphanStoryIds: new Set(report.stories.filter((candidate) => candidate.storyContext === 'orphan').map((candidate) => candidate.storyId)),
        hiddenStoryIds: new Set(report.stories.filter((candidate) => candidate.storyContext === 'hidden-only').map((candidate) => candidate.storyId)),
        knownFrameIds: new Set(report.textFrames.filter((frame) => frame.isVisible).map((frame) => frame.frameId)),
        knownArchetypeIds: new Set(),
        approvedOperationIds: new Set(),
      }),
      /GIZLI_OYKU_HEDEFLENDI/
    );
  }
});

test('resource-backed visible Layer references keep document Stories active', async () => {
  const zip = await JSZip.loadAsync(await buildSyntheticIdmlBuffer('two-stories-with-orphan'));
  const spreadFile = zip.file('Spreads/Spread_u300.xml');
  const designmapFile = zip.file('designmap.xml');
  assert.ok(spreadFile && designmapFile);
  const spread = (await spreadFile.async('string')).replace(
    'TextFrame Self="tf_opener_24"',
    'TextFrame Self="tf_opener_24" ItemLayer="layer_visible"'
  );
  const designmap = (await designmapFile.async('string')).replace(
    '</Document>',
    '<idPkg:Layer src="Resources/Layers.xml"/></Document>'
  );
  zip.file('Spreads/Spread_u300.xml', spread);
  zip.file('designmap.xml', designmap);
  zip.file('Resources/Layers.xml', '<idPkg:Layer xmlns:idPkg="urn:test"><Layer Self="layer_visible" Visible="true"/></idPkg:Layer>');
  const report = await inspectIdmlBuffer(await zip.generateAsync({ type: 'nodebuffer' }), {
    fileId: 'visible-resource-layer',
    fileName: 'visible-layer.idml',
  });
  const story = report.stories.find((candidate) => candidate.storyId === 'u310');
  assert.equal(story?.isActive, true);
  assert.equal(report.textFrames.find((frame) => frame.frameId === 'tf_opener_24')?.isVisible, true);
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
  assert.equal(footnoteSeg.footnoteId, '1');
  assert.equal(footnoteSeg.parentBlockId, 'block-3');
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

test('10. Phase A.5 Task 1: ZIP path traversal, high-ratio ZIP bomb, per-entry size limits, and late XML DTD/ENTITY (>8KB) are rejected', async () => {
  // 1. Zip-Slip path traversal rejected at Central Directory / unsafeOriginalName level
  const zipSlip = new JSZip();
  zipSlip.file('designmap.xml', '<Document DOMVersion="19.0" Self="d"/>');
  const validBuf = await zipSlip.generateAsync({ type: 'nodebuffer' });
  // Mutate the raw filename in Central Directory and Local File Header from "designmap.xml" (13 chars) to "../evil_x.xml" (13 chars)
  const mutatedSlipBuf = Buffer.from(validBuf);
  const targetStr = 'designmap.xml';
  const replacementStr = '../evil_x.xml';
  let idx = mutatedSlipBuf.indexOf(targetStr);
  while (idx !== -1) {
    mutatedSlipBuf.write(replacementStr, idx, 'utf8');
    idx = mutatedSlipBuf.indexOf(targetStr, idx + replacementStr.length);
  }

  await assert.rejects(
    async () => {
      await inspectIdmlBuffer(mutatedSlipBuf, {
        fileId: 'slip-raw',
        fileName: 'zip-slip.idml',
      });
    },
    /GUVENSIZ_ARSIV_YOLU/
  );

  // 2. High compression ratio (Zip-Bomb) rejected pre-allocation / during streaming
  const bombZip = new JSZip();
  bombZip.file('designmap.xml', '<Document DOMVersion="19.0" Self="d"/>');
  // 400 KB of repeated 'A' compresses to < 1 KB (ratio > 300:1)
  bombZip.file('Stories/Story_bomb.xml', `<Story Self="b">${'A'.repeat(400_000)}</Story>`, {
    compression: 'DEFLATE',
  });
  const bombBuf = await bombZip.generateAsync({ type: 'nodebuffer' });

  await assert.rejects(
    async () => {
      await inspectIdmlBuffer(bombBuf, {
        fileId: 'bomb-1',
        fileName: 'bomb.idml',
        maxCompressionRatio: 50,
      });
    },
    /ZIP_BOMBASI_TESPITI/
  );

  // 3. Per-entry uncompressed size limit enforced
  await assert.rejects(
    async () => {
      await inspectIdmlBuffer(bombBuf, {
        fileId: 'oversize-entry-1',
        fileName: 'oversize.idml',
        maxCompressionRatio: 5000,
        maxSingleEntryUncompressedBytes: 100_000,
      });
    },
    /GIRIS_ACILMIS_BOYUT_ASILDI/
  );

  // 4. Max entry count enforced
  await assert.rejects(
    async () => {
      await inspectIdmlBuffer(validBuf, {
        fileId: 'max-entries-1',
        fileName: 'entries.idml',
        maxEntries: 0,
      });
    },
    /GIRIS_SINIRI_ASILDI/
  );

  // 5. Early XXE / DOCTYPE entity expansion test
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

  // 6. Late XXE / DOCTYPE declaration beyond 8192 bytes ( after 12,000 bytes of padding)
  const lateXxeBuf = await buildSyntheticIdmlBuffer('xxe-late-entity');
  await assert.rejects(
    async () => {
      await inspectIdmlBuffer(lateXxeBuf, {
        fileId: 'xxe-late',
        fileName: 'xxe-late.idml',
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
  assert.equal(story.editSafety, 'safe-editable');
  assert.deepEqual(story.referencedByFrameIds, ['tf_chain_1', 'tf_chain_2', 'tf_chain_3']);
  assert.deepEqual(story.referencedOnSpreadIds, ['u401', 'u402']);
});

test('13. Phase A.5 Task 2: DOCX parser preserves untrimmed whitespace, separates tracked insertions/deletions, links footnotes bidirectionally, and distinguishes paragraph vs inline formatting', async () => {
  const buf = await buildSyntheticDocxBuffer('revisions-and-formatting');
  const article = await parseDocxBuffer(buf, {
    articleId: 'art-rev',
    sourceFileId: 'file-rev',
    fileName: 'revisions-and-formatting.docx',
  });

  // Block 2: Preserves exact leading and trailing whitespace without .trim()
  const whitespaceBlock = article.segments.find((s) => s.sourceBlockId === 'block-2');
  assert.ok(whitespaceBlock);
  assert.equal(
    whitespaceBlock.text,
    '   Girintili şiir dizesi ve sonunda iki boşluk  ',
    'Leading and trailing spaces in <w:t xml:space="preserve"> must be preserved verbatim'
  );

  // Block 3: Paragraph-level default bold (<w:pPr><w:rPr><w:b/></w:rPr>) vs partial run italic
  const paraFmtBlock = article.segments.find((s) => s.sourceBlockId === 'block-3');
  assert.ok(paraFmtBlock);
  assert.equal(paraFmtBlock.paragraphFormatting?.alignment, 'both');
  assert.equal(
    paraFmtBlock.paragraphFormatting?.hasParagraphDefaultBold,
    true,
    'Paragraph-level default bold must be recorded in paragraphFormatting'
  );
  assert.equal(
    paraFmtBlock.inlineFormatting.hasBold,
    false,
    'Paragraph-level default bold must NOT be misrepresented as inline run bold'
  );
  assert.equal(paraFmtBlock.inlineFormatting.hasItalic, true);
  assert.equal(
    paraFmtBlock.inlineFormatting.isPartialRunFormatting,
    true,
    'Only 1 of 2 text runs is italic, so isPartialRunFormatting must be true'
  );
  assert.deepEqual(paraFmtBlock.referencedFootnoteIds, ['2']);

  // Block 4: Linked footnote #2 must point back to parentBlockId = 'block-3'
  const linkedFootnote = article.segments.find(
    (s) => s.role === 'footnote' && s.footnoteId === '2'
  );
  assert.ok(linkedFootnote);
  assert.equal(linkedFootnote.parentBlockId, 'block-3');
  assert.match(linkedFootnote.text, /Arşiv kutusu 7/);

  // Block 5: Tracked deletion (<w:delText>) and insertion (<w:ins>) must NOT fuse deleted text into clean text
  const revBlock = article.segments.find((s) => s.sourceBlockId === 'block-5');
  assert.ok(revBlock);
  assert.equal(
    revBlock.text,
    'Bu cümlede doğrulanmış yeni terim kullanılmıştır.',
    'Deleted text ("hatalı eski terim ") must never be concatenated into the paragraph text'
  );
  assert.equal(revBlock.preservationStatus, 'review-required');
  assert.equal(revBlock.revisions.length, 2);
  const delRev = revBlock.revisions.find((r) => r.type === 'deletion');
  const insRev = revBlock.revisions.find((r) => r.type === 'insertion');
  assert.equal(delRev?.text, 'hatalı eski terim ');
  assert.equal(delRev?.author, 'Baş Editör');
  assert.equal(insRev?.text, 'doğrulanmış yeni terim ');

  // Unreferenced footnote #99 must be accounted for, not silently dropped
  assert.equal(article.lossAccounting.unlinkedFootnotesCount, 1);
  assert.equal(article.lossAccounting.trackedInsertionsCount, 1);
  assert.equal(article.lossAccounting.trackedDeletionsCount, 1);
  const unlinkedFn = article.segments.find(
    (s) => s.role === 'footnote' && s.footnoteId === '99'
  );
  assert.ok(unlinkedFn, 'Unlinked footnote #99 must be preserved in segments for review');
  assert.equal(unlinkedFn.parentBlockId, null);
});

test('14. Phase A.5 Task 3: IDML parser traverses nested Groups, separates MasterSpread stories from document active stories, and detects thread anomalies', async () => {
  const nestedBuf = await buildSyntheticIdmlBuffer('nested-groups-and-master');
  const nestedReport = await inspectIdmlBuffer(nestedBuf, {
    fileId: 'file-nested',
    fileName: 'nested-groups-and-master.idml',
  });

  // 1. Nested Group frames discovered
  assert.equal(nestedReport.counts.nestedGroupFrames, 2);
  const nestedTf = nestedReport.textFrames.find((tf) => tf.frameId === 'tf_nested_caption');
  assert.ok(nestedTf, 'Must discover TextFrame inside nested <Group>');
  assert.equal(nestedTf.nestingDepth, 2);
  assert.equal(nestedTf.parentGroupId, 'grp_inner');
  assert.equal(nestedTf.resolutionConfidence, 'nested-group-approximate');

  const nestedOval = nestedReport.imageFrames.find((im) => im.frameId === 'oval_nested_photo');
  assert.ok(nestedOval, 'Must discover Oval graphic frame inside nested <Group>');
  assert.equal(nestedOval.nestingDepth, 2);

  // 2. MasterSpread story vs Document-Spread story distinction
  const masterStory = nestedReport.stories.find((s) => s.storyId === 'u_master_folio');
  assert.ok(masterStory);
  assert.equal(
    masterStory.isActive,
    false,
    'Master-spread story must NOT be marked as an active document story'
  );
  assert.equal(masterStory.storyContext, 'master-spread-only');
  assert.equal(masterStory.editSafety, 'unsupported-read-only');
  assert.deepEqual(masterStory.referencedByMasterFrameIds, ['tf_master_folio']);
  assert.ok(
    nestedReport.findings.some(
      (f) => f.code === 'MASTER_SPREAD_ONLY_STORY' && f.targetId === 'u_master_folio'
    )
  );

  // 3. Story with unsupported construct (Table) is marked unsupported-read-only, NOT safe-editable
  const tableStory = nestedReport.stories.find((s) => s.storyId === 'u_table_unsupported');
  assert.ok(tableStory);
  assert.equal(tableStory.isActive, true);
  assert.equal(
    tableStory.editSafety,
    'unsupported-read-only',
    'Story containing unsupported constructs must not be classified as safe-editable'
  );

  // Verify validateStoryTarget blocks both master-spread-only and unsupported-read-only stories
  const docContext = {
    fingerprint: nestedReport.documentFingerprint,
    activeStoryIds: new Set(nestedReport.stories.filter((s) => s.isActive).map((s) => s.storyId)),
    orphanStoryIds: new Set(
      nestedReport.stories.filter((s) => s.storyContext === 'orphan').map((s) => s.storyId)
    ),
    masterOnlyStoryIds: new Set(
      nestedReport.stories
        .filter((s) => s.storyContext === 'master-spread-only')
        .map((s) => s.storyId)
    ),
    unsupportedStoryIds: new Set(
      nestedReport.stories
        .filter((s) => s.editSafety === 'unsupported-read-only')
        .map((s) => s.storyId)
    ),
    knownFrameIds: new Set(nestedReport.textFrames.map((f) => f.frameId)),
    knownArchetypeIds: new Set<string>(),
    approvedOperationIds: new Set(['op-master', 'op-table']),
  };

  assert.throws(
    () =>
      validateStoryTarget(
        {
          schemaVersion: SCHEMA_VERSION,
          operationId: 'op-master',
          documentFingerprint: nestedReport.documentFingerprint,
          operation: 'replace_story_content',
          target: { storyId: 'u_master_folio' },
          bindingState: 'confirmed',
          preconditions: [],
          preserve: [],
          requiresApproval: true,
        },
        docContext
      ),
    /MASTER_SPREAD_OYKUSU_HEDEFLENDI/
  );

  assert.throws(
    () =>
      validateStoryTarget(
        {
          schemaVersion: SCHEMA_VERSION,
          operationId: 'op-table',
          documentFingerprint: nestedReport.documentFingerprint,
          operation: 'replace_story_content',
          target: { storyId: 'u_table_unsupported' },
          bindingState: 'confirmed',
          preconditions: [],
          preserve: [],
          requiresApproval: true,
        },
        docContext
      ),
    /DESTEKLENMEYEN_YAPI_KORUMASI/
  );

  // 4. Thread anomalies (non-reciprocal, duplicate target, cycle)
  const anomalyBuf = await buildSyntheticIdmlBuffer('thread-anomalies');
  const anomalyReport = await inspectIdmlBuffer(anomalyBuf, {
    fileId: 'file-anomaly',
    fileName: 'thread-anomalies.idml',
  });

  assert.equal(anomalyReport.status, 'partially-parsed');
  assert.ok(
    anomalyReport.findings.some((f) => f.code === 'NON_RECIPROCAL_THREAD'),
    'Must detect non-reciprocal thread link'
  );
  assert.ok(
    anomalyReport.findings.some((f) => f.code === 'DUPLICATE_THREAD_TARGET'),
    'Must detect duplicate NextTextFrame target'
  );
  assert.ok(
    anomalyReport.findings.some((f) => f.code === 'THREAD_CYCLE_DETECTED'),
    'Must detect cyclic thread'
  );

  for (const st of anomalyReport.stories) {
    assert.equal(
      st.editSafety,
      'unsupported-read-only',
      `Story ${st.storyId} with broken/cyclic threading must be marked unsupported-read-only`
    );
  }
});

test('15. Phase A.5 Task 4: Newly created user projects have a genuinely empty DesignProfile with zero sample-data contamination', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-core-writer-'));
  const lease = await acquireProjectWriterLease(root, { adjustRootPermissions: false });
  const projectRepository = new ProjectRepository(path.join(root, 'projects-v1'));
  bindProjectRepository(lease, projectRepository);
  t.after(async () => { lease.releaseSync(); await rm(root, { recursive: true, force: true }); });
  await projectRepository.ensureInitialized();

  // Demo project retains explicit sample-only profile
  const demoSnap = projectRepository.getWorkspaceSnapshot('project-demo-mizan');
  assert.ok(demoSnap);
  assert.equal(demoSnap.project.isSampleData, true);
  assert.equal(demoSnap.designProfile.isSampleData, true);
  assert.ok(demoSnap.designProfile.rules.length > 0);
  assert.ok(demoSnap.designProfile.archetypes.length > 0);
  assert.ok(demoSnap.designProfile.rules.every((r) => r.status === 'sample-only'));
  assert.ok(demoSnap.designProfile.archetypes.every((a) => a.status === 'sample-only'));

  // Create a clean real project
  const cleanProj = projectRepository.createProject({
    name: 'Yeni Gerçek Dergi Projesi',
    publicationTitle: 'Kıyı Edebiyat',
    issnOrCode: 'ISSN 1300-9999',
  });
  assert.equal(cleanProj.isSampleData, false);

  const cleanSnap = projectRepository.getWorkspaceSnapshot(cleanProj.projectId);
  assert.ok(cleanSnap);
  assert.equal(cleanSnap.designProfile.isSampleData, false);
  assert.equal(cleanSnap.designProfile.pageDimensionsMm, null);
  assert.equal(cleanSnap.designProfile.globalTokens.primaryBodySizePt, null);
  assert.equal(cleanSnap.designProfile.globalTokens.primaryLeadingPt, null);
  assert.deepEqual(cleanSnap.designProfile.globalTokens.fontFamilies, []);
  assert.deepEqual(cleanSnap.designProfile.rules, []);
  assert.deepEqual(cleanSnap.designProfile.archetypes, []);
  assert.deepEqual(cleanSnap.archetypes, []);

  // Verify clean project can still validate an IssuePlan using UNASSIGNED_ARCHETYPE_ID
  const docxBuf = await buildSyntheticDocxBuffer('simple-article');
  const ingested = await projectRepository.ingestBuffer(
    cleanProj.projectId,
    'gercek_yazma.docx',
    docxBuf,
    false
  );
  assert.ok(ingested.article);

  const cleanContext = projectRepository.getValidationContextForProject(cleanProj.projectId);
  assert.equal(cleanContext.knownArchetypeIds.size, 0);

  const cleanPlan = cleanSnap.issuePlans[0];
  const updatedCleanPlan = applyIssuePlanUpdate(
    cleanPlan,
    1,
    {
      articles: [
        {
          articleId: ingested.article.articleId,
          position: 1,
          sectionLabel: 'Deneme',
          archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
          estimatedPages: estimateHeuristicPageRange(ingested.article),
          targetIssueFileId: null,
          targetStoryId: null,
          bindingStatus: 'unassigned',
          locked: false,
          reviewRequired: true,
        },
      ],
    },
    cleanContext
  );
  assert.equal(updatedCleanPlan.plan.version, 2);
  assert.ok(
    updatedCleanPlan.warnings.some((w) => w.includes(UNASSIGNED_ARCHETYPE_ID)),
    'Must emit a transparent warning when unassigned-archetype is used in a clean project'
  );
});

test('16. decodeXmlEntities decodes predefined entities and valid numeric refs while rejecting XML-invalid control codes', () => {
  assert.equal(
    decodeXmlEntities('&#x130;stanbul &amp; Ankara &lt;Q&amp;A&gt; &quot;1&quot; &apos;2&apos; &#304;&#305;&#x15E;&#x15F;&#x11E;&#x11F;'),
    'İstanbul & Ankara <Q&A> "1" \'2\' İıŞşĞğ'
  );
  // Single-pass: never double-decode
  assert.equal(decodeXmlEntities('&amp;amp; &amp;#x130;'), '&amp; &#x130;');
  // Reject XML-invalid control codes, surrogates, and out-of-range numeric references
  const invalid = '&#0; &#x08; &#x0B; &#x0C; &#x1F; &#xD800; &#xDFFF; &#xFFFE; &#xFFFF; &#x110000;';
  assert.equal(decodeXmlEntities(invalid), invalid);
});

test('17. inspectIdmlBuffer parses XML-wrapped stories and rich constructs with ordered AST and marks them unsupported-read-only', async () => {
  const base = await buildSyntheticIdmlBuffer('minimal-valid');

  // XML-wrapped story: <Story><XMLElement><ParagraphStyleRange>...
  const xmlWrappedZip = await JSZip.loadAsync(base);
  xmlWrappedZip.file(
    'Stories/Story_u201.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging" DOMVersion="19.0">
  <Story Self="u201" StoryTitle="XML &amp; &#x130;çerik">
    <XMLElement Self="xml_root" MarkupTag="XMLTag/Article">
      <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana">
        <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/$ID/[No character style]">
          <Content>&#x130;stanbul &amp; Ankara</Content>
          <Br/>
          <Content>İkinci satır</Content>
        </CharacterStyleRange>
      </ParagraphStyleRange>
    </XMLElement>
  </Story>
</idPkg:Story>`
  );
  const xmlWrappedReport = await inspectIdmlBuffer(await xmlWrappedZip.generateAsync({ type: 'nodebuffer' }), {
    fileId: 'xml-wrapped',
    fileName: 'xml-wrapped.idml',
  });
  const xmlStory = xmlWrappedReport.stories.find((s) => s.storyId === 'u201')!;
  assert.equal(xmlStory.storyTitle, 'XML & İçerik');
  assert.equal(xmlStory.sampleExcerpt, 'İstanbul & Ankara\nİkinci satır');
  assert.equal(xmlStory.characterCount, 'İstanbul & Ankara\nİkinci satır'.length);
  assert.equal(xmlStory.wordCount, 5);
  assert.equal(xmlStory.paragraphCount, 2);
  assert.equal(xmlStory.editSafety, 'unsupported-read-only');
  assert.ok(xmlStory.unsupportedConstructs.includes('XMLElement'));
  assert.ok(
    xmlWrappedReport.findings.some((f) => f.code === 'UNSUPPORTED_CONSTRUCT' && f.targetId === 'u201')
  );

  // All newly guarded rich constructs must mark story as unsupported-read-only
  const richTags = [
    ['TextVariable', '<TextVariable Self="tv1"/>'],
    ['TextVariableInstance', '<TextVariableInstance Self="tvi1" Name="Page"/>'],
    ['Change', '<Change Self="ch1" ChangeType="InsertedText"><CharacterStyleRange><Content>degisiklik</Content></CharacterStyleRange></Change>'],
    ['HiddenText', '<HiddenText Self="ht1"><CharacterStyleRange><Content>gizli</Content></CharacterStyleRange></HiddenText>'],
    ['Oval', '<Oval Self="ov1"/>'],
    ['Polygon', '<Polygon Self="pg1"/>'],
    ['GraphicLine', '<GraphicLine Self="gl1"/>'],
    ['Group', '<Group Self="gr1"/>'],
    ['CrossReferenceSource', '<CrossReferenceSource Self="xr1"/>'],
  ] as const;

  for (const [tagName, snippet] of richTags) {
    const zip = await JSZip.loadAsync(base);
    zip.file(
      'Stories/Story_u201.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging">
  <Story Self="u201">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana">
      <CharacterStyleRange><Content>Metin</Content>${snippet}</CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
    );
    const report = await inspectIdmlBuffer(await zip.generateAsync({ type: 'nodebuffer' }), {
      fileId: `rich-${tagName}`,
      fileName: `rich-${tagName}.idml`,
    });
    const story = report.stories.find((s) => s.storyId === 'u201')!;
    assert.equal(story.editSafety, 'unsupported-read-only', `${tagName} must mark story unsupported-read-only`);
    assert.ok(story.unsupportedConstructs.includes(tagName), `${tagName} must appear in unsupportedConstructs`);
    assert.ok(
      report.findings.some((f) => f.code === 'UNSUPPORTED_CONSTRUCT' && f.targetId === 'u201'),
      `${tagName} must emit UNSUPPORTED_CONSTRUCT finding`
    );
  }
});

test('18. inspectIdmlBuffer preserves Br order across interleaved Content and direct ParagraphStyleRange Br children and decodes resource XML entities', async () => {
  const base = await buildSyntheticIdmlBuffer('minimal-valid');
  const zip = await JSZip.loadAsync(base);

  // Interleaved Content/Br and direct ParagraphStyleRange > Br
  zip.file(
    'Stories/Story_u201.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging">
  <Story Self="u201">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Q&amp;A">
      <CharacterStyleRange AppliedCharacterStyle="CharacterStyle/Vurgu&amp;1">
        <Content>Alpha</Content><Br/><Content>Beta</Content>
      </CharacterStyleRange>
      <Br/>
    </ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Q&amp;A">
      <CharacterStyleRange><Content>&#x130;stanbul &amp; Ankara</Content></CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`
  );

  // Entity-encoded designmap @src (Stories/Story_u201.xml encoded with &#x75; for 'u')
  const designmap = await zip.file('designmap.xml')!.async('string');
  zip.file(
    'designmap.xml',
    designmap.replace('Stories/Story_u201.xml', 'Stories/Story_&#x75;201.xml')
  );

  // Entity-encoded Styles.xml, Graphic.xml, Fonts.xml
  const stylesXml = await zip.file('Resources/Styles.xml')!.async('string');
  zip.file(
    'Resources/Styles.xml',
    stylesXml.replace(
      '</RootParagraphStyleGroup>',
      `  <ParagraphStyle Self="ParagraphStyle/Q&amp;A" Name="Soru &amp; Cevap &#x130;çin" PointSize="11"><Properties><BasedOn type="object">ParagraphStyle/Baslik_Ana</BasedOn><AppliedFont type="string">Fraunces &amp; Sans</AppliedFont><Leading type="unit">14</Leading></Properties></ParagraphStyle>\n  </RootParagraphStyleGroup>`
    )
  );
  zip.file(
    'Resources/Graphic.xml',
    `<?xml version="1.0" encoding="UTF-8"?><idPkg:Graphic xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging"><Color Self="Color/Black&amp;Gold" Name="Siyah &amp; Alt&#x131;n"/></idPkg:Graphic>`
  );
  zip.file(
    'Resources/Fonts.xml',
    `<?xml version="1.0" encoding="UTF-8"?><idPkg:Fonts xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging"><FontFamily Self="ff1" Name="Source Serif &amp; &#x130;talik"/></idPkg:Fonts>`
  );

  const report = await inspectIdmlBuffer(await zip.generateAsync({ type: 'nodebuffer' }), {
    fileId: 'ordered-entities',
    fileName: 'ordered-entities.idml',
  });

  // designmap.xml @_src decoded cleanly with no MISSING_DESIGNMAP_TARGET
  assert.equal(
    report.findings.some((f) => f.code === 'MISSING_DESIGNMAP_TARGET'),
    false
  );

  const story = report.stories.find((s) => s.storyId === 'u201')!;
  assert.equal(story.editSafety, 'safe-editable');
  assert.equal(story.sampleExcerpt, 'Alpha\nBeta\nİstanbul & Ankara');
  assert.equal(story.wordCount, 5);
  assert.equal(story.paragraphCount, 3);
  assert.ok(story.appliedParagraphStyles.includes('ParagraphStyle/Q&A'));
  assert.ok(story.appliedCharacterStyles.includes('CharacterStyle/Vurgu&1'));

  const qaStyle = report.styles.find((s) => s.styleId === 'ParagraphStyle/Q&A');
  assert.ok(qaStyle, 'Entity-encoded ParagraphStyle/Q&amp;A must decode to ParagraphStyle/Q&A');
  assert.equal(qaStyle.name, 'Soru & Cevap İçin');
  assert.equal(qaStyle.fontFamily, 'Fraunces & Sans');
  assert.ok(report.swatches.includes('Siyah & Altın'));
  assert.ok(report.fonts.includes('Source Serif & İtalik'));

  // Direct <ParagraphStyleRange><Br/></ParagraphStyleRange> case
  const directBrZip = await JSZip.loadAsync(base);
  directBrZip.file(
    'Stories/Story_u201.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging">
  <Story Self="u201">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana"><CharacterStyleRange><Content>Alpha</Content></CharacterStyleRange></ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana"><Br/></ParagraphStyleRange>
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana"><CharacterStyleRange><Content>Beta</Content></CharacterStyleRange></ParagraphStyleRange>
  </Story>
</idPkg:Story>`
  );
  const directBrReport = await inspectIdmlBuffer(await directBrZip.generateAsync({ type: 'nodebuffer' }), {
    fileId: 'direct-br',
    fileName: 'direct-br.idml',
  });
  const directBrStory = directBrReport.stories.find((s) => s.storyId === 'u201')!;
  assert.equal(directBrStory.sampleExcerpt, 'Alpha\nBeta');
  assert.equal(directBrStory.wordCount, 2);
  assert.equal(directBrStory.paragraphCount, 2);

  // DOCTYPE and <!ENTITY> payloads continue to fail closed via assertXmlSafeNoEntities
  const xxeZip = await JSZip.loadAsync(base);
  const storyXml = await xxeZip.file('Stories/Story_u201.xml')!.async('string');
  xxeZip.file('Stories/Story_u201.xml', `<!DOCTYPE Story [<!ENTITY xxe "boom">]>${storyXml}`);
  const xxeBuf = await xxeZip.generateAsync({ type: 'nodebuffer' });
  await assert.rejects(
    () => inspectIdmlBuffer(xxeBuf, { fileId: 'xxe', fileName: 'xxe.idml' }),
    /GUVENLIK_IHLALI_XXE/
  );
});
