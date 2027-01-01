import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import {
  digestIssueCompositionProposal,
  type IssueCompositionRequest,
} from '../packages/contracts/src/composition.ts';
import type {
  NativeArtifactMetadata,
  NativeJobRecord,
} from '../packages/contracts/src/native-authority.ts';
import {
  NativeCompositionReportSchema,
  NativeCompositionRequestSchema,
} from '../packages/contracts/src/r14/native-composition-delivery.ts';
import { compileDocxFidelity } from '../packages/docx-core/src/index.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import { computeDocxLossReportDigest } from '../src/server/compiled-manuscript-composition.ts';
import { IssueCompositionService } from '../src/server/issue-composition-service.ts';
import {
  CompositionRefusalError,
  OVERFLOW_SAFE_V1_PROFILE_REF,
} from '../src/server/overflow-composition-profile.ts';
import {
  assertUnambiguousImageSuggestions,
  evaluatePrePlacementImageQc,
  verifyPostReopenImagePlacements,
} from '../src/server/production/image-placement-qc.ts';
import { runNativeCompositionQualityLoop } from '../src/server/production/native-composition-loop.ts';
import { runBoundedNativeReflowLoop } from '../src/server/production/native-reflow-loop.ts';
import { runTocAndFolioConvergenceLoop } from '../src/server/production/toc-folio-convergence.ts';
import {
  classifyProofOrigin,
  runVisualProofVerification,
  selectVisualProofInspectionPages,
} from '../src/server/production/visual-proof-verification.ts';

const sha256 = (value: Buffer | string) => crypto.createHash('sha256').update(value).digest('hex');

async function makeMinimalDocx(text: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-package.wordprocessingml.document.main+xml"/>
</Types>`);
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`);
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body>
</w:document>`);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

const dummyRunner: AppleEventScriptRunner = async ({ stepName }) => ({
  stepName,
  elapsedMs: 1,
  parsedResult: { ok: true },
  rawStdout: '',
  rawStderr: '',
} as unknown as Awaited<ReturnType<AppleEventScriptRunner>>);

async function createService349Harness() {
  const projectId = 'proj-349';
  const idmlBytes = await buildSyntheticIdmlBuffer('minimal-valid');
  const idmlSha = sha256(idmlBytes);
  const docxBytes = await makeMinimalDocx('Yazar metni.');
  const docxSha = sha256(docxBytes);
  const compiled = await compileDocxFidelity(docxBytes, { articleId: 'art-1', sourceFileId: 'docx-1' });
  const lossDigest = computeDocxLossReportDigest(compiled.lossReport);

  let currentPlan: Record<string, unknown> = {};
  const records = new Map<string, any>();
  const jobs = new Map<string, NativeJobRecord>();
  const artifacts: NativeArtifactMetadata[] = [];
  const artifactBytes = new Map<string, Buffer>();

  const service = new IssueCompositionService({
    repository: {
      resolve: () => ({
        project: { projectId, name: 'M4 349', publicationTitle: 'Test', createdAt: '2026-12-31T00:00:00.000Z', isSampleData: false },
        sourceIdml: { fileId: 'idml-1', projectId, kind: 'idml', status: 'parsed', sha256: idmlSha, sizeBytes: idmlBytes.length, isSampleData: false },
        sourceIdmlBytes: idmlBytes,
        plan: currentPlan,
        articles: [{
          article: {
            articleId: 'art-1', sourceFileId: 'docx-1', sourceSha256: docxSha, isSampleData: false,
            segments: [{
              sourceBlockId: 'block-1', role: 'body', text: 'Yazar metni.', preservationStatus: 'preserved',
              unsupportedFormattingFlags: [], revisions: [], referencedFootnoteIds: [], tableMetadata: null,
              inlineFormatting: { isPartialRunFormatting: false, hasBold: false, hasItalic: false, hasUnderline: false, hasLinks: false, hasFootnoteRefs: false },
              paragraphFormatting: { hasParagraphDefaultBold: false, hasParagraphDefaultItalic: false },
            }],
          },
          sourceDocx: { fileId: 'docx-1', projectId, kind: 'docx', status: 'parsed', sha256: docxSha, sizeBytes: docxBytes.length, isSampleData: false },
          sourceDocxBytes: docxBytes,
        }],
      } as any),
      findCompositionByRequestDigest: (_pid, requestDigest) => records.get(requestDigest),
      findCompositionByJobId: (jobId) => [...records.values()].find((r) => r.jobId === jobId),
      saveIssueComposition: (rec) => { records.set(rec.requestDigest, rec); },
    },
    artifacts: {
      list: async () => artifacts,
      read: async (id) => artifactBytes.get(id)!,
      putSource: async ({ projectId: pid, bytes }) => {
        const meta: NativeArtifactMetadata = {
          schemaVersion: 1, artifactId: `src-${artifacts.length}`, kind: 'source', sha256: sha256(bytes),
          sizeBytes: bytes.length, createdAt: new Date().toISOString(), projectId: pid, validationStatus: 'unverified', cleanupEligible: false,
        };
        artifacts.push(meta); artifactBytes.set(meta.artifactId, bytes);
        return meta;
      },
      putDerivative: async () => { throw new Error('unused'); },
      putReport: async () => { throw new Error('unused'); },
    },
    jobs: {
      findIdempotent: async () => null,
      get: async (id) => jobs.get(id) ?? null,
      create: async (input) => {
        const job: NativeJobRecord = { schemaVersion: 1, jobId: crypto.randomUUID(), state: 'queued', jobVersion: 1, ...input, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as NativeJobRecord;
        jobs.set(job.jobId, job); return job;
      },
      transition: async (id, state) => { const j = { ...jobs.get(id)!, state }; jobs.set(id, j); return j; },
    },
    compose: () => { throw new Error('should not execute compose'); },
  });

  const buildReq = async (key: string): Promise<IssueCompositionRequest> => {
    const base = {
      schemaVersion: SCHEMA_VERSION, projectId, planId: 'plan-349', planVersion: 1,
      idmlSourceFileId: 'idml-1', idmlSourceSha256: idmlSha,
      mode: 'single' as const, producer: 'overflow-safe-v1' as const,
      profileRef: OVERFLOW_SAFE_V1_PROFILE_REF, idempotencyKey: key,
      articles: [{
        articleId: 'art-1', docxFileId: 'docx-1', docxSha256: docxSha, targetStoryId: 'uc27', lossReportDigest: lossDigest,
        roleStyleMappings: [{ role: 'body' as const, paragraphStyleId: 'ParagraphStyle/Body' }],
        blocks: [{ orderIndex: 0, sourceBlockId: 'block-1', role: 'body' as const, preservationStatus: 'preserved' as const }],
      }],
    };
    return { ...base, proposalDigest: await digestIssueCompositionProposal(base) } as IssueCompositionRequest;
  };

  return {
    service,
    buildReq,
    setPlan: (extra: Record<string, unknown>, articleExtra: Record<string, unknown> = {}) => {
      currentPlan = {
        projectId, planId: 'plan-349', version: 1, isSampleData: false,
        compositionProfileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
        publicationTemplate: { layoutFileId: 'idml-1', layoutSha256: idmlSha },
        ...extra,
        articles: [{
          articleId: 'art-1', position: 1, role: 'feature',
          bindingStatus: 'confirmed', targetIssueFileId: 'idml-1', targetStoryId: 'uc27',
          ...articleExtra,
        }],
      };
    },
  };
}

test('#349 IssueCompositionService refuses locked articles and section constraints under overflow-safe-v1', async () => {
  const harness = await createService349Harness();
  harness.setPlan({}, { locked: true });
  const reqLocked = await harness.buildReq('key-locked');
  await assert.rejects(
    () => harness.service.compose(reqLocked),
    (err: unknown) => err instanceof CompositionRefusalError && err.refusalCode === 'OVERFLOW_PROFILE_LOCKED_ARTICLE_UNSUPPORTED',
  );

  harness.setPlan({ sectionConstraints: [{ sectionId: 'sec-1', label: 'Dosya', articleIds: ['art-1'] }] });
  const reqSection = await harness.buildReq('key-section');
  await assert.rejects(
    () => harness.service.compose(reqSection),
    (err: unknown) => err instanceof CompositionRefusalError && err.refusalCode === 'OVERFLOW_PROFILE_SECTION_CONSTRAINT_UNSUPPORTED',
  );
});

test('image placement QC verifies pre/post-reopen, treats reuse separately, and refuses low-PPI, restricted rights, and ambiguous filenames', () => {
  const assetSha = sha256(Buffer.from('photo-asset-1'));
  const f1 = sha256(Buffer.from('frame-1'));
  const f2 = sha256(Buffer.from('frame-2'));

  // Reused asset across two distinct frames -> 2 placements + 1 reusedAsset record
  const okQc = evaluatePrePlacementImageQc([
    {
      frameRef: f1, assetSha256: assetSha, extension: 'tif', fit: 'contain', pageIndex: 0,
      articleId: 'art-1', measuredEffectivePpi: 310, sourceWidthPx: 1200, sourceHeightPx: 800,
      frameWidthPt: 300, frameHeightPt: 200, rightsStatus: 'confirmed', creditText: 'Foto: A', captionText: 'Kapak',
      requireCredit: true, requireCaption: true,
    },
    {
      frameRef: f2, assetSha256: assetSha, extension: 'psd', fit: 'cover', pageIndex: 3,
      articleId: 'art-2', measuredEffectivePpi: 340, rightsStatus: 'confirmed', creditText: 'Foto: A',
    },
  ]);
  assert.equal(okQc.passed, true);
  assert.equal(okQc.placements.length, 2);
  assert.equal(okQc.reusedAssets.length, 1);
  assert.equal(okQc.reusedAssets[0]!.placementCount, 2);

  // Failures: low PPI, restricted rights, missing caption, ambiguous filename, invalid crop
  const badQc = evaluatePrePlacementImageQc([
    {
      frameRef: f1, assetSha256: assetSha, extension: 'eps', fit: 'contain', pageIndex: 0,
      measuredEffectivePpi: 180, minimumPpi: 300, rightsStatus: 'restricted',
      requireCaption: true, suggestionStatus: 'ambiguous', filename: 'kapak.eps',
      cropBounds: { topPt: 20, leftPt: 10, bottomPt: 10, rightPt: 50 },
    },
  ]);
  assert.equal(badQc.passed, false);
  const codes = new Set(badQc.findings.map((f) => f.code));
  assert.ok(codes.has('IMAGE_EFFECTIVE_PPI_TOO_LOW'));
  assert.ok(codes.has('IMAGE_RIGHTS_RESTRICTED'));
  assert.ok(codes.has('IMAGE_CAPTION_BINDING_MISSING'));
  assert.ok(codes.has('IMAGE_AMBIGUOUS_FILENAME_REFUSED'));
  assert.ok(codes.has('IMAGE_CROP_BOUNDS_INVALID'));

  assert.throws(() => assertUnambiguousImageSuggestions([
    { imageId: 'img-1', status: 'ambiguous', suggestedPosition: null, candidatePositions: [1, 2], evidence: ['tied-candidates'] },
  ]), /IMAGE_AMBIGUOUS_FILENAME_REFUSED/);

  // Post-reopen drift checks
  const postQc = verifyPostReopenImagePlacements(okQc.placements, [
    { frameRef: f1, pageIndex: 0, linkStatus: 'normal', linkedAssetSha256: assetSha, measuredEffectivePpi: 240, observedCreditText: 'Foto: B', observedCaptionText: 'Kapak' },
    { frameRef: f2, pageIndex: 3, linkStatus: 'missing', linkedAssetSha256: assetSha, measuredEffectivePpi: 340 },
  ]);
  assert.equal(postQc.passed, false);
  assert.ok(postQc.findings.some((f) => f.code === 'POST_REOPEN_PPI_DROPPED'));
  assert.ok(postQc.findings.some((f) => f.code === 'POST_REOPEN_ATTRIBUTION_MISMATCH'));
  assert.ok(postQc.findings.some((f) => f.code === 'POST_REOPEN_LINK_BROKEN'));
});

test('bounded reflow loop rolls back to last verified derivative when poetry whitespace is mutated', async () => {
  const baseline = { path: '/tmp/base.indd', sha256: sha256(Buffer.from('base')), sizeBytes: 100, qualityScore: -125 };
  const poemParagraphs = ['  Birinci dize', '', '    İkinci dize'];
  const rollbackCalls: string[] = [];

  const poetryOutcome = await runBoundedNativeReflowLoop({
    runDir: '/tmp/run',
    targetDocument: { nativeDocumentId: 1, filePath: null },
    runner: dummyRunner,
    expectedStories: [{ storyId: 'uc27', articlePosition: 1, isPoetry: true, paragraphs: poemParagraphs }],
    initialCheckpoint: baseline,
    maxAttempts: 4,
    preservePoetryWhitespace: true,
    driver: {
      adjustFit: async () => ({
        documentId: '1', rolledBack: false,
        adjustments: [{ adjustmentId: 'adj-1', articlePosition: 1, strategy: 'tracking', appliedValue: '-5', attempts: 1, oversetBefore: true, oversetAfter: false, rolledBack: false }],
      }),
      adjustParagraphFlowStep: async () => ({ documentId: '1', balanced: 1, keeps: 1, rolledBack: false }),
      inspectSnapshot: async (round) => {
        const collapsed = ['Birinci dize', '', 'İkinci dize'];
        const stories = [{ storyId: 'uc27', articlePosition: 1, isPoetry: true, paragraphs: round >= 2 ? collapsed : poemParagraphs }];
        return {
          stories,
          metrics: { oversetStoryIds: round === 0 ? ['uc27'] : [], widowOrphanCount: round <= 1 ? 1 : 0, keepRuleViolationCount: 0, columnImbalanceCount: 0, singleLineFrameCount: 0 },
        };
      },
      saveCheckpoint: async (label, score) => ({ path: `/tmp/${label}.indd`, sha256: sha256(Buffer.from(label)), sizeBytes: 120, qualityScore: score }),
      rollbackToCheckpoint: async (cp, reason) => { rollbackCalls.push(`${cp.path}:${reason}`); },
    },
  });
  assert.equal(poetryOutcome.rolledBack, true);
  assert.match(poetryOutcome.rollbackReason!, /^POETRY_WHITESPACE_ALTERED:uc27/);
  assert.equal(poetryOutcome.lastVerifiedDerivative?.path, '/tmp/verified-r1.indd');
  assert.equal(rollbackCalls.length, 1);
});

test('bounded reflow loop rolls back to baseline on quality regression', async () => {
  const baseline = { path: '/tmp/base.indd', sha256: sha256(Buffer.from('base')), sizeBytes: 100, qualityScore: -125 };
  const regressed = await runBoundedNativeReflowLoop({
    runDir: '/tmp/run',
    targetDocument: { nativeDocumentId: 2, filePath: null },
    runner: dummyRunner,
    expectedStories: [{ storyId: 'uc28', articlePosition: 1, paragraphs: ['Tam metin.'] }],
    initialCheckpoint: baseline,
    maxAttempts: 2,
    driver: {
      adjustFit: async () => ({ documentId: '2', rolledBack: false, adjustments: [] }),
      adjustParagraphFlowStep: async () => ({ documentId: '2', balanced: 1, keeps: 0, rolledBack: false }),
      inspectSnapshot: async (round) => ({
        stories: [{ storyId: 'uc28', articlePosition: 1, paragraphs: ['Tam metin.'] }],
        metrics: round === 0
          ? { oversetStoryIds: [], widowOrphanCount: 1, keepRuleViolationCount: 0, columnImbalanceCount: 0, singleLineFrameCount: 0 }
          : { oversetStoryIds: ['uc28'], widowOrphanCount: 0, keepRuleViolationCount: 0, columnImbalanceCount: 0, singleLineFrameCount: 0 },
      }),
    },
  });
  assert.equal(regressed.rolledBack, true);
  assert.match(regressed.rollbackReason!, /^QUALITY_REGRESSED:-25->-100/);
  assert.equal(regressed.lastVerifiedDerivative?.path, baseline.path);
});

test('TOC & folio convergence verifies completeness, re-measures flow shifts, and emits TOC_CONVERGENCE_UNSTABLE on non-convergence', async () => {
  // Converges after re-measure on round 1 -> stabilized on round 2
  const ok = await runTocAndFolioConvergenceLoop({
    runDir: '/tmp/toc',
    targetDocument: { nativeDocumentId: 1 },
    runner: dummyRunner,
    plannedArticles: [
      { articleId: 'a1', position: 1, targetStoryId: 'uc27', tocLabel: 'Ön Söz', expectedStartPage: 1 },
      { articleId: 'a2', position: 2, targetStoryId: 'uc28', tocLabel: 'Dosya', expectedStartPage: 3 },
    ],
    initialComposedArticles: [
      { articleId: 'a1', targetStoryId: 'uc27', physicalStartPage: 1 },
      { articleId: 'a2', targetStoryId: 'uc28', physicalStartPage: 3 },
    ],
    crossReferences: [{ targetArticleId: 'a2', referencedPage: '3' }],
    remeasureFlow: async (round) => ({ flowChanged: round === 1 }),
    updateTocDriver: async () => ({
      documentId: '1',
      convergence: { converged: true, iterations: 1, maxIterations: 3, tocEntriesCount: 2, mismatchedFolios: [], blankUnexpectedPages: [] },
      tocEntries: ['Ön Söz ... 1', 'Dosya ... 3'],
      pages: [
        { pageIndex: 0, pageNumber: 1, pageLabel: '1', itemCount: 2 },
        { pageIndex: 1, pageNumber: 2, pageLabel: '2', itemCount: 1 },
        { pageIndex: 2, pageNumber: 3, pageLabel: '3', itemCount: 2 },
      ],
    }),
  });
  assert.equal(ok.converged, true);
  assert.equal(ok.roundsExecuted, 2);

  // Fails with leftover, missing, duplicate, and unstable convergence diagnostics
  let callIndex = 0;
  const bad = await runTocAndFolioConvergenceLoop({
    runDir: '/tmp/toc-bad',
    targetDocument: { nativeDocumentId: 1 },
    runner: dummyRunner,
    plannedArticles: [
      { articleId: 'a1', position: 1, targetStoryId: 'uc27' },
      { articleId: 'a2', position: 2, targetStoryId: 'uc28' },
    ],
    initialComposedArticles: [
      { articleId: 'a1', targetStoryId: 'uc27', physicalStartPage: 1 },
      { articleId: 'a1', targetStoryId: 'uc27', physicalStartPage: 2 },
      { articleId: 'leftover-99', targetStoryId: 'uc99', physicalStartPage: 4 },
    ],
    maxRounds: 2,
    updateTocDriver: async () => {
      callIndex += 1;
      return {
        documentId: '1',
        convergence: { converged: false, iterations: 2, maxIterations: 3, tocEntriesCount: 1, mismatchedFolios: [], blankUnexpectedPages: [] },
        tocEntries: [`Shift ${callIndex}`],
        pages: [{ pageIndex: 0, pageNumber: 1, pageLabel: String(callIndex), itemCount: 1 }],
      };
    },
  });
  assert.equal(bad.converged, false);
  const codes = new Set(bad.diagnostics.map((d) => d.code));
  assert.ok(codes.has('TOC_CONVERGENCE_UNSTABLE'));
  assert.ok(codes.has('LEFT_OVER_ARTICLE_DETECTED'));
  assert.ok(codes.has('MISSING_PLANNED_ARTICLE'));
  assert.ok(codes.has('DUPLICATE_COMPOSED_ARTICLE'));
});

function createShimmedLoopDriver(opts: {
  dir: string;
  pdfPath: string;
  pdfBytes: Buffer;
  frameRef: string;
  assetSha: string;
}) {
  let roundCounter = 0;
  return {
    composeMultiArticleFn: async () => ({
      ok: true as const, documentId: '42', pageCount: 2, spreadCount: 1, createdPageCount: 0, createdFrameCount: 0,
      oversetStoryIds: ['uc27'],
      storyChecks: [{ storyId: 'uc27', isActiveVisible: true, storyContext: 'document-active' as const, visibleFrameCount: 1, frameIds: ['f1'], checkStatus: 'verified-active' as const }],
    }),
    placeImagesFn: async () => undefined,
    inspectPostReopenImagesFn: async () => [{
      frameRef: opts.frameRef, pageIndex: 0, linkStatus: 'normal' as const, linkedAssetSha256: opts.assetSha, measuredEffectivePpi: 320, observedCreditText: 'Foto: Karabatak',
    }],
    reflowDriver: {
      adjustFit: async () => ({
        documentId: '42', rolledBack: false,
        adjustments: [{ adjustmentId: 'fit-1', articlePosition: 1, strategy: 'tracking' as const, appliedValue: '-5', attempts: 1, oversetBefore: true, oversetAfter: false, rolledBack: false }],
      }),
      inspectSnapshot: async () => {
        const isInitial = roundCounter === 0;
        roundCounter += 1;
        return {
          stories: [{ storyId: 'uc27', articlePosition: 1, paragraphs: ['Karabatak edebi metin.'] }],
          metrics: { oversetStoryIds: isInitial ? ['uc27'] : [], widowOrphanCount: 0, keepRuleViolationCount: 0, columnImbalanceCount: 0, singleLineFrameCount: 0 },
        };
      },
    },
    updateTocDriver: async () => ({
      documentId: '42',
      convergence: { converged: true, iterations: 1, maxIterations: 3, tocEntriesCount: 1, mismatchedFolios: [], blankUnexpectedPages: [] },
      tocEntries: ['Ön Söz ... 1'],
      pages: [{ pageIndex: 0, pageNumber: 1, pageLabel: '1', itemCount: 2 }, { pageIndex: 1, pageNumber: 2, pageLabel: '2', itemCount: 1 }],
    }),
    saveDerivativeFn: async ({ destinationInddPath }: { destinationInddPath: string }) => ({
      path: destinationInddPath, sha256: sha256(Buffer.from(destinationInddPath)), sizeBytes: 4096, reopenVerified: true,
    }),
    exportPdfProofFn: async () => ({
      path: opts.pdfPath, sha256: sha256(opts.pdfBytes), sizeBytes: opts.pdfBytes.length, pageCount: 2,
    }),
    visualTooling: {
      inspectPdf: async () => ({ pageCount: 2, pagesText: ['Karabatak edebi metin.', 'Devam'], extractionMethod: 'pdfinfo' }),
      inspectFonts: async () => ({ ok: true, fontCount: 1, unembeddedCount: 0, missingExpectedFont: false, method: 'pdffonts' as const }),
      renderPngs: async () => [
        { metadata: { pageNumber: 1, pageLabel: '1', pngSha256: sha256(Buffer.from('p1')), widthPx: 960, heightPx: 1358, dpi: 150 }, pngPath: path.join(opts.dir, 'p1.png'), bytes: Buffer.from('p1') },
        { metadata: { pageNumber: 2, pageLabel: '2', pngSha256: sha256(Buffer.from('p2')), widthPx: 960, heightPx: 1358, dpi: 150 }, pngPath: path.join(opts.dir, 'p2.png'), bytes: Buffer.from('p2') },
      ],
    },
  };
}

test('visual proof verification P37 separates proof kinds and selects opening/continuation/suspect/changed pages', () => {
  assert.deepEqual(classifyProofOrigin('approximate-structural-idml'), { proofClassification: 'approximate-structural-idml', nativeLayoutVerified: false });
  assert.deepEqual(classifyProofOrigin('source-proof-pdf'), { proofClassification: 'source-proof-pdf', nativeLayoutVerified: false });
  assert.deepEqual(classifyProofOrigin('native-produced-unreviewed'), { proofClassification: 'native-app-verified', nativeLayoutVerified: false });
  assert.deepEqual(classifyProofOrigin('rendered-png-proof'), { proofClassification: 'native-app-verified', nativeLayoutVerified: true });

  const selected = selectVisualProofInspectionPages(
    6,
    [{ articleId: 'a1', startPage: 1, endPage: 3 }, { articleId: 'a2', startPage: 4, endPage: 6 }],
    { oversetPages: [3], lowPpiPages: [5], changedSignaturePages: [6] },
  );
  assert.equal(selected.find((p) => p.pageNumber === 1)?.reasons.includes('opening'), true);
  assert.equal(selected.find((p) => p.pageNumber === 3)?.reasons.includes('suspect-overset'), true);
  assert.equal(selected.find((p) => p.pageNumber === 5)?.reasons.includes('suspect-low-ppi'), true);
  assert.equal(selected.find((p) => p.pageNumber === 6)?.reasons.includes('changed-signature'), true);
});

test('orchestrated native composition quality loop produces NativeCompositionReportSchema-valid proof', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-m4-p37-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const pdfPath = path.join(dir, 'proof.pdf');
  const pdfBytes = Buffer.from('%PDF-1.4\n%synthetic\n%%EOF\n', 'utf8');
  await writeFile(pdfPath, pdfBytes);

  const req = NativeCompositionRequestSchema.parse({
    schemaVersion: SCHEMA_VERSION, runId: 'run-m4-01', jobId: '11111111-1111-4111-8111-111111111111',
    projectId: 'proj-1', planId: 'plan-1', expectedPlanVersion: 1,
    sourceLayoutFileId: 'layout-1', sourceLayoutSha256: sha256(Buffer.from('layout')), sourceLayoutFormat: 'idml',
    articles: [{ articleId: 'a1', position: 1, docxFileId: 'd1', docxSha256: sha256(Buffer.from('d1')), targetStoryId: 'uc27', expectedStartPage: 1, expectedEndPage: 2 }],
    images: [], allowBoundedReflow: true, maxReflowAttempts: 2, verifyTocConvergence: true, renderProofPngs: true,
  });

  const frameRef = sha256(Buffer.from('img-frame-1'));
  const assetSha = sha256(Buffer.from('img-asset-1'));
  const loopResult = await runNativeCompositionQualityLoop({
    runDir: dir, request: req, targetDocument: { nativeDocumentId: 42, filePath: null },
    destinationInddPath: path.join(dir, 'final.indd'), baselineCheckpointInddPath: path.join(dir, 'baseline.indd'),
    sourceFilesToProtect: [path.join(dir, 'source.idml')],
    composeArticles: [{ articleId: 'a1', targetStoryId: 'uc27', blocks: [{ kind: 'paragraph', styleRole: 'body', text: 'Karabatak edebi metin.' }] }],
    storySnapshots: [{ storyId: 'uc27', articlePosition: 1, paragraphs: ['Karabatak edebi metin.'] }],
    imageCandidates: [{ frameRef, assetSha256: assetSha, extension: 'tif', fit: 'contain', pageIndex: 0, articleId: 'a1', measuredEffectivePpi: 320, rightsStatus: 'confirmed', creditText: 'Foto: Karabatak' }],
    plannedArticles: [{ articleId: 'a1', position: 1, targetStoryId: 'uc27', tocLabel: 'Ön Söz', expectedStartPage: 1 }],
    runner: dummyRunner,
    driver: createShimmedLoopDriver({ dir, pdfPath, pdfBytes, frameRef, assetSha }),
  });

  NativeCompositionReportSchema.parse(loopResult.report);
  assert.equal(loopResult.report.status, 'succeeded');
  assert.equal(loopResult.report.publicationApproved, false);
  assert.equal(loopResult.report.printReady, false);
  assert.equal(loopResult.report.proofPages.length, 2);
  assert.equal(loopResult.preImageFindings, 0);
  assert.equal(loopResult.postReopenImageFindings, 0);
});

test('visual proof verification gates nativeLayoutVerified and skips pdftoppm unless proofOrigin requires PNGs', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-m4-p37-gate-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const pdfPath = path.join(dir, 'proof.pdf');
  await writeFile(pdfPath, Buffer.from('%PDF-1.4\n%%EOF\n', 'utf8'));

  let renderCalls = 0;
  const unreviewed = await runVisualProofVerification({
    proofOrigin: 'native-produced-unreviewed',
    pdfPath,
    totalPages: 2,
    articleSpans: [{ articleId: 'a1', startPage: 1, endPage: 2 }],
    tooling: {
      inspectPdf: async () => ({ pageCount: 2, pagesText: ['A', 'B'], extractionMethod: 'pdfinfo' }),
      inspectFonts: async () => ({ ok: true, fontCount: 1, unembeddedCount: 0, missingExpectedFont: false, method: 'pdffonts' }),
      renderPngs: async () => { renderCalls += 1; return []; },
    },
  });
  assert.equal(renderCalls, 0);
  assert.equal(unreviewed.nativeLayoutVerified, false);

  const emptyPng = await runVisualProofVerification({
    proofOrigin: 'rendered-png-proof',
    pdfPath,
    totalPages: 2,
    articleSpans: [{ articleId: 'a1', startPage: 1, endPage: 2 }],
    tooling: {
      inspectPdf: async () => ({ pageCount: 2, pagesText: ['A', 'B'], extractionMethod: 'pdfinfo' }),
      inspectFonts: async () => ({ ok: true, fontCount: 1, unembeddedCount: 0, missingExpectedFont: false, method: 'pdffonts' }),
      renderPngs: async () => [],
    },
  });
  assert.equal(emptyPng.nativeLayoutVerified, false);

  const badFonts = await runVisualProofVerification({
    proofOrigin: 'print-preflight',
    pdfPath,
    totalPages: 1,
    articleSpans: [{ articleId: 'a1', startPage: 1, endPage: 1 }],
    tooling: {
      inspectPdf: async () => ({ pageCount: 1, pagesText: ['A'], extractionMethod: 'pdfinfo' }),
      inspectFonts: async () => ({ ok: false, fontCount: 1, unembeddedCount: 1, missingExpectedFont: false, method: 'pdffonts' }),
      renderPngs: async () => [{
        metadata: { pageNumber: 1, pageLabel: '1', pngSha256: sha256(Buffer.from('p1')), widthPx: 960, heightPx: 1358, dpi: 150 },
        bytes: Buffer.from('p1'),
      }],
    },
  });
  assert.equal(badFonts.nativeLayoutVerified, false);
});

function buildLoopRequest(renderProofPngs: boolean) {
  return NativeCompositionRequestSchema.parse({
    schemaVersion: SCHEMA_VERSION, runId: 'run-m4-reg', jobId: '22222222-2222-4222-8222-222222222222',
    projectId: 'proj-1', planId: 'plan-1', expectedPlanVersion: 1,
    sourceLayoutFileId: 'layout-1', sourceLayoutSha256: sha256(Buffer.from('layout')), sourceLayoutFormat: 'idml',
    articles: [{ articleId: 'a1', position: 1, docxFileId: 'd1', docxSha256: sha256(Buffer.from('d1')), targetStoryId: 'uc27', expectedStartPage: 1, expectedEndPage: 2 }],
    images: [], allowBoundedReflow: true, maxReflowAttempts: 2, verifyTocConvergence: true, renderProofPngs,
  });
}

test('native composition loop fails closed on missing image drivers, reports exact folio mismatch pages, and skips TOC on rollback', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fw-m4-loop-reg-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const pdfPath = path.join(dir, 'proof.pdf');
  const pdfBytes = Buffer.from('%PDF-1.4\n%%EOF\n', 'utf8');
  await writeFile(pdfPath, pdfBytes);

  const frameRef = sha256(Buffer.from('img-frame-reg'));
  const assetSha = sha256(Buffer.from('img-asset-reg'));
  const imageCandidates = [{
    frameRef, assetSha256: assetSha, extension: 'tif', fit: 'contain' as const, pageIndex: 0,
    articleId: 'a1', measuredEffectivePpi: 320, rightsStatus: 'confirmed' as const, creditText: 'Foto: K',
  }];
  const baseArgs = {
    runDir: dir, request: buildLoopRequest(true), targetDocument: { nativeDocumentId: 42, filePath: null },
    destinationInddPath: path.join(dir, 'final.indd'), baselineCheckpointInddPath: path.join(dir, 'baseline.indd'),
    sourceFilesToProtect: [path.join(dir, 'source.idml')],
    composeArticles: [{ articleId: 'a1', targetStoryId: 'uc27', blocks: [{ kind: 'paragraph' as const, styleRole: 'body' as const, text: 'Karabatak edebi metin.' }] }],
    storySnapshots: [{ storyId: 'uc27', articlePosition: 1, paragraphs: ['Karabatak edebi metin.'] }],
    imageCandidates,
    plannedArticles: [{ articleId: 'a1', position: 1, targetStoryId: 'uc27', tocLabel: 'Ön Söz', expectedStartPage: 1 }],
    runner: dummyRunner,
  };

  // 1. Missing placeImagesFn fails closed
  const noPlaceDriver = createShimmedLoopDriver({ dir, pdfPath, pdfBytes, frameRef, assetSha });
  await assert.rejects(
    () => runNativeCompositionQualityLoop({ ...baseArgs, driver: { ...noPlaceDriver, placeImagesFn: undefined } }),
    /NATIVE_IMAGE_PLACEMENT_DRIVER_MISSING/,
  );

  // 2. Missing inspectPostReopenImagesFn fails closed with status 'failed'
  const noReopenDriver = createShimmedLoopDriver({ dir, pdfPath, pdfBytes, frameRef, assetSha });
  const unverifiedRes = await runNativeCompositionQualityLoop({
    ...baseArgs,
    driver: { ...noReopenDriver, inspectPostReopenImagesFn: undefined },
  });
  assert.equal(unverifiedRes.report.status, 'failed');
  assert.equal(unverifiedRes.report.preflight.passed, false);
  assert.equal(unverifiedRes.report.preflight.brokenLinks, 1);

  // 3. Mismatched folio on page 4 maps to physical page 4 (not hardcoded page 1)
  const mismatchDriver = createShimmedLoopDriver({ dir, pdfPath, pdfBytes, frameRef, assetSha });
  const mismatchRes = await runNativeCompositionQualityLoop({
    ...baseArgs,
    imageCandidates: [],
    driver: {
      ...mismatchDriver,
      updateTocDriver: async () => ({
        documentId: '42',
        convergence: {
          converged: false, iterations: 1, maxIterations: 3, tocEntriesCount: 1,
          mismatchedFolios: [{ label: 'Ön Söz', expectedPage: '2', actualPage: '4' }], blankUnexpectedPages: [],
        },
        tocEntries: ['Ön Söz ... 4'],
        pages: [
          { pageIndex: 0, pageNumber: 1, pageLabel: '1', itemCount: 1 },
          { pageIndex: 1, pageNumber: 2, pageLabel: '2', itemCount: 1 },
          { pageIndex: 2, pageNumber: 3, pageLabel: '3', itemCount: 1 },
          { pageIndex: 3, pageNumber: 4, pageLabel: '4', itemCount: 1 },
        ],
      }),
    },
  });
  assert.equal(mismatchRes.visualReport.selectedPages.some((p) => p.pageNumber === 4 && p.reasons.includes('suspect-folio-mismatch')), true);

  // 4. Rolled-back reflow skips mutating updateTocDriver
  let tocCalls = 0;
  const rollbackDriver = createShimmedLoopDriver({ dir, pdfPath, pdfBytes, frameRef, assetSha });
  const rolledBack = await runNativeCompositionQualityLoop({
    ...baseArgs,
    imageCandidates: [],
    driver: {
      ...rollbackDriver,
      reflowDriver: {
        adjustFit: async () => ({ documentId: '42', rolledBack: true, rollbackReason: 'NATIVE_REFLOW_ROLLED_BACK', adjustments: [] }),
        inspectSnapshot: async () => ({
          stories: [{ storyId: 'uc27', articlePosition: 1, paragraphs: ['Karabatak edebi metin.'] }],
          metrics: { oversetStoryIds: ['uc27'], widowOrphanCount: 0, keepRuleViolationCount: 0, columnImbalanceCount: 0, singleLineFrameCount: 0 },
        }),
      },
      updateTocDriver: async () => { tocCalls += 1; throw new Error('should not run TOC after rollback'); },
    },
  });
  assert.equal(tocCalls, 0);
  assert.equal(rolledBack.report.status, 'rolled-back');
});
