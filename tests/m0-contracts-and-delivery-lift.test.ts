import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ActionableErrorPayloadSchema,
  buildActionableError,
  createPaginationEnvelopeSchema,
} from '../packages/contracts/src/r14/api-envelope.ts';
import {
  NativeCompositionReportSchema,
  NativeCompositionRequestSchema,
  SUPPORTED_NON_FONT_LINK_EXTENSIONS,
} from '../packages/contracts/src/r14/native-composition-delivery.ts';
import {
  PORTABLE_PUBLICATION_PROFILE_BUNDLE_FORMAT,
  PortablePublicationProfileBundleSchema,
  PublicationProfileSchema,
} from '../packages/contracts/src/r14/publication-profile.ts';
import { ReferenceFolderAssessmentResultSchema } from '../packages/contracts/src/r14/reference-assessment.ts';
import { SCHEMA_VERSION } from '../packages/contracts/src/r14/schema-version.ts';
import { readNativeDelivery, recordNativeDelivery, restoreDownloadedDelivery } from '../src/server/native-issue-delivery.ts';
import type { NativePublishingEngineReceipt } from '../packages/native-bridge/src/native-publishing-engine.ts';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');

test('Wave A-C Zod contracts validate PublicationProfile, ReferenceCandidateAssessment, NativeCompositionRequest/Report, ActionableError, and PaginationEnvelope', () => {
  const err = buildActionableError({
    code: 'NATIVE_HOST_UNAVAILABLE',
    message: 'Adobe InDesign oturumu yanıt vermiyor.',
    recoveryHint: 'Adobe InDesign uygulamasını açıp yeniden deneyin.',
    retryable: true,
    details: { port: 34726, staleLock: false },
  });
  assert.equal(ActionableErrorPayloadSchema.parse(err).retryable, true);

  const PagedSchema = createPaginationEnvelopeSchema(ActionableErrorPayloadSchema);
  const page = PagedSchema.parse({
    items: [err],
    nextCursor: 'cursor-1',
    totalCount: 5,
    truncated: true,
  });
  assert.equal(page.items.length, 1);

  const profile = PublicationProfileSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    profileId: 'prof-1',
    version: 2,
    publicationId: 'pub-journal-x',
    publicationName: 'Journal X',
    era: {
      eraId: 'era-2026',
      label: '2026 Redesign',
      startIssueNumber: 86,
      endIssueNumber: 88,
      trimWidthMm: 165,
      trimHeightMm: 240,
      defaultColumns: 2,
    },
    sourceDigests: [
      { sha256: sha('issue-86'), role: 'interior', issueLabel: '86' },
      { sha256: sha('issue-87'), role: 'interior', issueLabel: '87' },
    ],
    layoutArchetypes: [],
    typographyRules: [],
    recurringSections: [
      { sectionId: 'sec-essay', label: 'Deneme', role: 'essay', expectedStartParity: 'recto', preferredArchetypeIds: ['arch-1'] },
    ],
    fixedPages: [
      { pageId: 'fix-toc', label: 'İçindekiler', kind: 'toc', pageNumberOrRule: '3', parity: 'recto', locked: true },
    ],
    adSlots: [
      { slotId: 'ad-1', label: 'Arka Kapak İçi', placementRule: 'verso-only', preferredPageNumbers: [2], fullPage: true, required: true },
    ],
    exceptions: [
      { exceptionId: 'exc-1', scope: 'typography', condition: 'poetry', action: 'preserve-line-breaks', rationale: 'Poem stanza fidelity', approvedByEditor: true },
    ],
    invalidatedByReferenceChange: false,
    referenceDigestSetHash: sha('digest-set'),
    approvalStatus: 'editor-reviewed',
    updatedAt: new Date().toISOString(),
  });

  const bundle = PortablePublicationProfileBundleSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    bundleFormat: PORTABLE_PUBLICATION_PROFILE_BUNDLE_FORMAT,
    exportedAt: new Date().toISOString(),
    profileSha256: sha('profile-json'),
    portableRulesOnly: true,
    excludesPrivateAssets: true,
    profile,
  });
  assert.equal(bundle.profile.publicationName, 'Journal X');

  const assessment = ReferenceFolderAssessmentResultSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    assessmentId: 'assess-88',
    folderDigest: sha('folder-88'),
    selectedCandidateId: 'cand-interior',
    requiresHumanTiebreak: false,
    candidates: [
      {
        schemaVersion: SCHEMA_VERSION,
        candidateId: 'cand-interior',
        relativePath: '88/interior.indd',
        displayName: 'interior.indd',
        format: 'indd',
        sha256: sha('interior-88'),
        fileSizeBytes: 123456,
        classification: 'interior',
        pageCount: 112,
        linkedAssets: { totalLinks: 105, missingLinks: 0, outOfDateLinks: 0, supportedExtensions: ['jpg', 'png', 'psd', 'ai'] },
        styles: { paragraphStyleCount: 24, characterStyleCount: 12, objectStyleCount: 8, sampleStyleNames: ['Govde', 'Baslik'] },
        duplicateLinks: [],
        confidenceScore: 0.96,
        selectionRationale: '112 interior pages with complete linked assets and matching section styles.',
        selectedAsCanonical: true,
        disqualificationReasons: [],
      },
    ],
    preservedAlternatives: [
      {
        schemaVersion: SCHEMA_VERSION,
        candidateId: 'cand-cover',
        relativePath: '88/cover.indd',
        displayName: 'cover.indd',
        format: 'indd',
        sha256: sha('cover-88'),
        fileSizeBytes: 23456,
        classification: 'cover',
        pageCount: 3,
        linkedAssets: { totalLinks: 2, missingLinks: 0, outOfDateLinks: 0, supportedExtensions: ['tif'] },
        styles: { paragraphStyleCount: 3, characterStyleCount: 2, objectStyleCount: 1, sampleStyleNames: [] },
        duplicateLinks: [],
        confidenceScore: 0.92,
        selectionRationale: '3-page cover spread.',
        selectedAsCanonical: false,
        disqualificationReasons: ['Cover spread excluded from interior canonical selection'],
      },
    ],
    assessedAt: new Date().toISOString(),
  });
  assert.equal(assessment.selectedCandidateId, 'cand-interior');

  const compReq = NativeCompositionRequestSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    runId: 'run-1',
    jobId: randomUUID(),
    projectId: 'proj-1',
    planId: 'plan-1',
    expectedPlanVersion: 3,
    sourceLayoutFileId: 'file-idml-1',
    sourceLayoutSha256: sha('layout'),
    sourceLayoutFormat: 'indd',
    articles: [
      {
        articleId: 'art-1',
        position: 1,
        docxFileId: 'file-docx-1',
        docxSha256: sha('docx-1'),
        targetStoryId: 'u101',
        storyCheck: {
          storyId: 'u101',
          isActiveVisible: true,
          storyContext: 'document-active',
          visibleFrameCount: 3,
          frameIds: ['f1', 'f2', 'f3'],
          checkStatus: 'verified-active',
        },
      },
    ],
    images: [
      {
        frameRef: sha('frame-1'),
        assetSha256: sha('img-1'),
        extension: 'psd',
        fit: 'cover',
        minimumPpi: 300,
        measuredEffectivePpi: 312,
        captionText: 'Archival photo',
        creditText: 'Studio A',
        pageIndex: 4,
      },
    ],
  });
  assert.equal(compReq.publicationApproved, false);
  assert.equal(compReq.printReady, false);

  const compReport = NativeCompositionReportSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    runId: compReq.runId,
    jobId: compReq.jobId,
    projectId: compReq.projectId,
    planId: compReq.planId,
    planVersion: 3,
    status: 'succeeded',
    proofClassification: 'native-app-verified',
    proofPages: [
      { pageNumber: 1, pageLabel: '1', pngSha256: sha('png-1'), widthPx: 1200, heightPx: 1700, dpi: 150 },
    ],
    storyChecks: [
      { storyId: 'uc29', isActiveVisible: false, storyContext: 'orphan', visibleFrameCount: 0, frameIds: [], checkStatus: 'rejected-orphan' },
    ],
    fontReconciliation: [
      {
        fontFamily: 'Minion Pro',
        fullName: 'Minion Pro Regular',
        inDocumentFontList: true,
        inCharacterRangeFonts: true,
        documentStatus: 'installed',
        reconciliationStatus: 'verified-installed',
        affectedStoryIds: ['u101'],
      },
    ],
    imagePlacements: compReq.images,
    reflowAdjustments: [
      {
        adjustmentId: 'adj-1',
        articlePosition: 1,
        strategy: 'tracking',
        appliedValue: '-5',
        attempts: 1,
        oversetBefore: true,
        oversetAfter: false,
        rolledBack: false,
      },
    ],
    tocAndFolios: {
      converged: true,
      iterations: 2,
      maxIterations: 4,
      tocEntriesCount: 14,
      mismatchedFolios: [],
      blankUnexpectedPages: [],
    },
    preflight: {
      passed: true,
      oversetStories: 0,
      missingFonts: 0,
      brokenLinks: 0,
      lowResolutionImages: 0,
      emptyFrames: 0,
      warnings: [],
      errors: [],
    },
    publicationApproved: false,
    printReady: false,
    completedAt: new Date().toISOString(),
  });
  assert.equal(compReport.tocAndFolios.converged, true);
  assert.equal(compReport.publicationApproved, false);
  assert.equal(compReport.printReady, false);
});

test('native-issue-delivery supports >100 images, >8 fitChanges, all non-font extensions, and FOLIOWEAVE_DATA_DIR runDir', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-m0-delivery-lift-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'workspace-data');
  await mkdir(dataDir, { recursive: true, mode: 0o700 });

  const prevDataDir = process.env.FOLIOWEAVE_DATA_DIR;
  process.env.FOLIOWEAVE_DATA_DIR = dataDir;
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.FOLIOWEAVE_DATA_DIR;
    else process.env.FOLIOWEAVE_DATA_DIR = prevDataDir;
  });

  const runId = 'r59-' + sha('run-lift');
  const jobId = randomUUID();
  const composed = sha('composed-lift');
  const key = randomUUID();
  const dir = path.join(dataDir, 'artifacts', 'publishing', runId);
  await mkdir(path.join(dir, 'Links'), { recursive: true, mode: 0o700 });

  const inddBytes = Buffer.from('indd-payload');
  const pdfBytes = Buffer.from('%PDF-1.4\n');
  const inddPath = path.join(dir, `derivative-${runId}.indd`);
  const pdfPath = path.join(dir, `proof-${runId}.pdf`);
  await writeFile(inddPath, inddBytes);
  await writeFile(pdfPath, pdfBytes);

  const mtimeMs = 1700000000000;
  const images: Array<{ mtimeMs: number; sha256: string; frameRef: string; pageIndex: number; ext: (typeof SUPPORTED_NON_FONT_LINK_EXTENSIONS)[number]; fit: 'contain' | 'cover' }> = [];
  for (let i = 0; i < 115; i += 1) {
    const ext = SUPPORTED_NON_FONT_LINK_EXTENSIONS[i % SUPPORTED_NON_FONT_LINK_EXTENSIONS.length]!;
    const bytes = Buffer.from(`asset-${i}-${ext}`);
    const digestHex = sha(`asset-${i}-${ext}`);
    const linkPath = path.join(dir, 'Links', `fw-${digestHex}.${ext}`);
    await writeFile(linkPath, bytes);
    await utimes(linkPath, new Date(mtimeMs), new Date(mtimeMs));
    images.push({
      mtimeMs,
      sha256: digestHex,
      frameRef: sha(`frame-${i}`),
      pageIndex: i % 16,
      ext,
      fit: i % 2 === 0 ? 'contain' : 'cover',
    });
  }

  const fitChanges = Array.from({ length: 12 }, (_, idx) => ({
    position: idx + 1,
    tracking: (idx % 2 === 0 ? -5 : -10) as -5 | -10,
    attempts: 1 as const,
  }));

  const fakeReceipt = {
    runId,
    jobId,
    runDir: dir,
    derivativeIndd: {
      path: inddPath,
      sha256: sha(inddBytes.toString('utf8')),
      sizeBytes: inddBytes.length,
      saved: true,
      reopenVerified: true,
    },
    pdfProof: {
      path: pdfPath,
      sha256: sha(pdfBytes.toString('utf8')),
      sizeBytes: pdfBytes.length,
    },
    placement: {
      overflows: false,
      textMatchVerified: true,
    },
    composedIdmlQualification: {
      liveQualificationAccepted: true,
      qualificationEvidenceMode: 'live-poppler-verified',
      pdfPageCount: 16,
      composedIdmlSha256Before: composed,
      composedIdmlSha256After: composed,
      issueContinuity: {
        pages: 16,
        pageLabels: Array.from({ length: 16 }, (_, i) => String(i + 1)),
        spreadPages: [[1], [2, 3]],
        links: { roots: { inside: 115, outside: 0, unresolved: 0 } },
        linkRepairs: { restored: 0, datesReset: 0 },
        flowAdjustments: { balanced: 3, keeps: 2, rolledBack: false },
        fitChanges,
        images,
        articles: [{
          position: 1,
          frameCount: 4,
          firstComposedPageIndex: 0,
          lastComposedPageIndex: 3,
          emptyFrameCount: 0,
          unmeasuredFrameCount: 0,
          singleLineFramePageIndices: [],
        }],
        graphicReview: null,
      },
    },
  } as unknown as NativePublishingEngineReceipt;

  await recordNativeDelivery(root, key, fakeReceipt);
  const packed = await readNativeDelivery(root, key, runId, jobId, composed, 'package');
  assert.ok('verifiedEntries' in packed && packed.verifiedEntries === 118); // 115 links + indd + pdf + manifest
  assert.equal(packed.receipt.images.length, 115);
  assert.equal(packed.receipt.fitChanges.length, 12);
  assert.ok(packed.file);

  const zipPath = path.join(root, 'delivered.zip');
  await writeFile(zipPath, packed.file.bytes);
  const restored = await restoreDownloadedDelivery(zipPath, packed.file.sha256);
  t.after(() => rm(restored.root, { recursive: true, force: true }));
  assert.equal(restored.datedLinks, 115);
  assert.equal(restored.printReady, false);

  // Verify HMAC tampering still fails closed
  const fakeKey = randomUUID();
  assert.notEqual(
    createHmac('sha256', fakeKey).update('x').digest('hex'),
    createHmac('sha256', key).update('x').digest('hex'),
  );
  await assert.rejects(readNativeDelivery(root, fakeKey, runId, jobId, composed, 'summary'), /DELIVERY_RECEIPT_CHANGED/);
});
