import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import JSZip from 'jszip';
import { SCHEMA_VERSION, UploadedFileRecordSchema } from '../packages/contracts/src/common.ts';
import { validateStoryTarget, type EditOperation, type SemanticDocumentContext } from '../packages/contracts/src/native-authority.ts';
import {
  assertXmlSafeNoEntities,
  inspectIdmlBuffer,
  inspectRawZipCentralDirectory,
  type ZipSecurityLimits,
} from '../packages/idml-core/src/index.ts';
import {
  compileDocxFidelity,
  parseDocxBuffer,
} from '../packages/docx-core/src/index.ts';
import {
  evaluateSyntheticPilotObservation,
  PILOT_READ_ONLY_CAPABILITIES,
  type PilotHostObservation,
  PilotProbeRequestSchema,
  type PilotTrustedContext,
} from '../packages/native-bridge/src/pilot-protocol.ts';
import {
  buildSyntheticGoldenIssueSuite,
  computeSha256,
  CorpusManifestEntrySchema,
  CorpusManifestSchema,
  DesignerTimingRecordSchema,
  evaluateSyntheticCorpusReadiness,
  verifyCorpusManifestIntegrity,
} from '../packages/fixtures/src/corpus-fixtures.ts';
import { buildIssueProductionOutput } from '../src/server/production-output.ts';

test('FW-6.1.1 (1): Golden synthetic fixtures produce deterministic byte hashes and pass manifest SHA-256 verification', async () => {
  const suiteA = await buildSyntheticGoldenIssueSuite();
  const suiteB = await buildSyntheticGoldenIssueSuite();

  assert.deepEqual(suiteA.manifest, suiteB.manifest);
  assert.equal(Buffer.compare(suiteA.buffers.magazineIdml, suiteB.buffers.magazineIdml), 0);
  assert.equal(Buffer.compare(suiteA.buffers.academicIdml, suiteB.buffers.academicIdml), 0);
  assert.equal(Buffer.compare(suiteA.buffers.essayDocx, suiteB.buffers.essayDocx), 0);
  assert.equal(Buffer.compare(suiteA.buffers.academicDocx, suiteB.buffers.academicDocx), 0);
  assert.equal(Buffer.compare(suiteA.buffers.interviewDocx, suiteB.buffers.interviewDocx), 0);

  const check = verifyCorpusManifestIntegrity(suiteA.manifest, suiteA.artifactBytesByEntryId);
  assert.equal(check.valid, true);
  assert.equal(check.verifiedEntryCount, 5);

  // Tampered bytes must fail closed on SHA-256 mismatch
  const tamperedBytes = Buffer.from(suiteA.buffers.essayDocx);
  tamperedBytes[0] = tamperedBytes[0] ^ 0xff;
  const tamperedMap = new Map(suiteA.artifactBytesByEntryId);
  tamperedMap.set('synth-golden-essay-docx', tamperedBytes);
  assert.throws(
    () => verifyCorpusManifestIntegrity(suiteA.manifest, tamperedMap),
    /CORPUS_SHA256_MISMATCH/
  );

  // Missing entry bytes must fail closed
  const missingMap = new Map(suiteA.artifactBytesByEntryId);
  missingMap.delete('synth-golden-academic-docx');
  assert.throws(
    () => verifyCorpusManifestIntegrity(suiteA.manifest, missingMap),
    /CORPUS_MISSING_ARTIFACT/
  );

  // Wrong byte length must fail closed
  const wrongSizeMap = new Map(suiteA.artifactBytesByEntryId);
  wrongSizeMap.set('synth-golden-essay-docx', Buffer.concat([suiteA.buffers.essayDocx, Buffer.from([0])]));
  assert.throws(
    () => verifyCorpusManifestIntegrity(suiteA.manifest, wrongSizeMap),
    /CORPUS_SIZE_MISMATCH/
  );
});

test('FW-6.1.1 (2): All golden IDML/DOCX ZIP archives satisfy Central Directory and XML security bounds', async () => {
  const suite = await buildSyntheticGoldenIssueSuite();
  const artifacts: Array<{ label: 'IDML' | 'DOCX'; bytes: Buffer }> = [
    { label: 'IDML', bytes: suite.buffers.magazineIdml },
    { label: 'IDML', bytes: suite.buffers.academicIdml },
    { label: 'DOCX', bytes: suite.buffers.essayDocx },
    { label: 'DOCX', bytes: suite.buffers.academicDocx },
    { label: 'DOCX', bytes: suite.buffers.interviewDocx },
  ];

  for (const artifact of artifacts) {
    const limits: ZipSecurityLimits = {
      archiveLabel: artifact.label,
      maxCompressedBytes: 5 * 1024 * 1024,
      maxUncompressedBytes: 10 * 1024 * 1024,
      maxSingleEntryUncompressedBytes: 2 * 1024 * 1024,
      maxEntries: 100,
      maxCompressionRatio: 50,
    };
    assert.doesNotThrow(() => inspectRawZipCentralDirectory(artifact.bytes, limits));

    const zip = await JSZip.loadAsync(artifact.bytes);
    for (const [entryPath, zipObj] of Object.entries(zip.files)) {
      if (zipObj.dir) continue;
      if (entryPath.endsWith('.xml') || entryPath.endsWith('.rels')) {
        const xmlText = await zipObj.async('string');
        assert.doesNotThrow(() => assertXmlSafeNoEntities(xmlText, entryPath));
      }
    }
  }
});

test('FW-6.1.1 (3): Multi-spread IDML golden templates enforce active vs orphan (Self="uc29"), master-only, and hidden-layer guards', async () => {
  const suite = await buildSyntheticGoldenIssueSuite();

  const magReport = await inspectIdmlBuffer(suite.buffers.magazineIdml, {
    fileId: suite.layoutFile.fileId,
    fileName: 'golden-magazine-multi-spread.idml',
    isSampleData: true,
  });

  assert.equal(magReport.status, 'parsed');
  assert.equal(magReport.counts.spreads, 3);
  assert.equal(magReport.counts.masterSpreads, 1);
  assert.equal(magReport.counts.pages, 6);
  assert.equal(magReport.counts.storiesTotal, 7);
  assert.equal(magReport.counts.storiesActive, 4);
  assert.equal(magReport.counts.storiesMasterOnly, 1);
  assert.equal(magReport.counts.storiesOrphan, 1);

  const byId = new Map(magReport.stories.map((s) => [s.storyId, s]));
  assert.equal(byId.get('story_essay_lead')?.storyContext, 'document-active');
  assert.equal(byId.get('story_essay_lead')?.editSafety, 'safe-editable');
  assert.deepEqual(byId.get('story_essay_lead')?.referencedByFrameIds, ['tf_essay_1', 'tf_essay_2']);
  assert.deepEqual(byId.get('story_essay_lead')?.referencedOnSpreadIds, ['u_sp1', 'u_sp2']);

  assert.equal(byId.get('story_academic_main')?.storyContext, 'document-active');
  assert.deepEqual(byId.get('story_academic_main')?.referencedOnSpreadIds, ['u_sp2', 'u_sp3']);

  assert.equal(byId.get('uc29')?.isActive, false);
  assert.equal(byId.get('uc29')?.storyContext, 'orphan');
  assert.equal(byId.get('uc29')?.editSafety, 'unsupported-read-only');

  assert.equal(byId.get('story_master_folio')?.isActive, false);
  assert.equal(byId.get('story_master_folio')?.storyContext, 'master-spread-only');

  assert.equal(byId.get('story_hidden_note')?.isActive, false);
  assert.equal(byId.get('story_hidden_note')?.storyContext, 'hidden-only');

  const docContext: SemanticDocumentContext = {
    fingerprint: magReport.documentFingerprint,
    activeStoryIds: new Set(magReport.stories.filter((s) => s.isActive).map((s) => s.storyId)),
    orphanStoryIds: new Set(magReport.stories.filter((s) => s.storyContext === 'orphan').map((s) => s.storyId)),
    masterOnlyStoryIds: new Set(magReport.stories.filter((s) => s.storyContext === 'master-spread-only').map((s) => s.storyId)),
    hiddenStoryIds: new Set(magReport.stories.filter((s) => s.storyContext === 'hidden-only').map((s) => s.storyId)),
    knownFrameIds: new Set(magReport.textFrames.map((f) => f.frameId)),
    knownArchetypeIds: new Set(['sample-essay-two-col']),
    approvedOperationIds: new Set(['op-ok', 'op-uc29', 'op-master', 'op-hidden']),
  };

  const op = (operationId: string, storyId: string): EditOperation => ({
    schemaVersion: SCHEMA_VERSION,
    operationId,
    documentFingerprint: magReport.documentFingerprint,
    operation: 'replace_story_content',
    target: { storyId },
    bindingState: 'confirmed',
    preconditions: [],
    preserve: [],
    requiresApproval: true,
  });

  assert.equal(validateStoryTarget(op('op-ok', 'story_essay_lead'), docContext).valid, true);
  assert.throws(() => validateStoryTarget(op('op-uc29', 'uc29'), docContext), /YETIM_OYKU_HEDEFLENDI/);
  assert.throws(() => validateStoryTarget(op('op-master', 'story_master_folio'), docContext), /MASTER_SPREAD_OYKUSU_HEDEFLENDI/);
  assert.throws(() => validateStoryTarget(op('op-hidden', 'story_hidden_note'), docContext), /GIZLI_OYKU_HEDEFLENDI/);

  // Academic template also parses cleanly and preserves uc29 orphan guard
  const acadReport = await inspectIdmlBuffer(suite.buffers.academicIdml, {
    fileId: 'file-golden-acad-idml',
    fileName: 'golden-academic-issue.idml',
    isSampleData: true,
  });
  assert.equal(acadReport.status, 'parsed');
  assert.equal(acadReport.counts.storiesActive, 2);
  assert.equal(acadReport.counts.storiesMasterOnly, 1);
  assert.equal(acadReport.counts.storiesOrphan, 1);
  assert.equal(acadReport.stories.find((s) => s.storyId === 'uc29')?.storyContext, 'orphan');
});

test('FW-6.1.1 (4): Golden DOCX fixtures preserve Turkish diacritics (ğ/ş/ı/İ/ç/ö/ü), tables, footnotes, endnotes & citations', async () => {
  const suite = await buildSyntheticGoldenIssueSuite();

  // 1. Essay with Turkish diacritics, whitespace preservation, and tracked changes
  const essay = await parseDocxBuffer(suite.buffers.essayDocx, {
    articleId: 'art-golden-essay',
    sourceFileId: 'file-golden-essay-docx',
    fileName: 'article-01-essay-diacritics.docx',
    isSampleData: true,
  });
  assert.equal(essay.segments[0]?.text, 'Çağdaş Şiirde Iğdır ve İstanbul İmgeleri: Öğle Gölgesinde Çoğul Üslup');
  assert.match(essay.segments[1]?.text ?? '', /Ğ, ğ, Ş, ş, İ, ı, Ç, ç, Ö, ö, Ü, ü/);
  const preservedSpaceBlock = essay.segments.find((s) => s.sourceBlockId === 'block-6');
  assert.equal(
    preservedSpaceBlock?.text,
    '  Sözcük başı ve sonu boşluğu korunmuş dize: “İyi düşünülmüş ölçü”  '
  );
  assert.equal(essay.lossAccounting.trackedInsertionsCount, 1);
  assert.equal(essay.lossAccounting.trackedDeletionsCount, 1);

  // 2. Academic manuscript with table, linked + unlinked footnotes, endnotes, and citations
  const academic = await parseDocxBuffer(suite.buffers.academicDocx, {
    articleId: 'art-golden-academic',
    sourceFileId: 'file-golden-academic-docx',
    fileName: 'article-02-academic-tables-footnotes-citations.docx',
    isSampleData: true,
  });
  assert.equal(academic.lossAccounting.tablesDetected, 1);
  assert.equal(academic.lossAccounting.footnotesDetected, 3);
  assert.equal(academic.lossAccounting.unlinkedFootnotesCount, 1);
  const tableSeg = academic.segments.find((s) => s.role === 'table');
  assert.equal(tableSeg?.tableMetadata?.rows, 4);
  assert.equal(tableSeg?.tableMetadata?.cols, 3);
  assert.match(tableSeg?.text ?? '', /Şehirleşme ve İstatistik/);
  assert.ok(academic.segments.some((s) => s.role === 'footnote' && s.footnoteId === '1' && s.parentBlockId !== null));
  assert.ok(academic.segments.some((s) => s.role === 'footnote' && s.footnoteId === '99' && s.parentBlockId === null));

  const academicFidelity = await compileDocxFidelity(suite.buffers.academicDocx, {
    articleId: 'art-golden-academic',
    sourceFileId: 'file-golden-academic-docx',
    fileName: 'article-02-academic-tables-footnotes-citations.docx',
  });
  assert.equal(academicFidelity.ir.accounting.tableBlocks, 1);
  assert.equal(academicFidelity.ir.accounting.footnoteCount, 3);
  assert.equal(academicFidelity.ir.accounting.endnoteCount, 1);
  assert.equal(academicFidelity.ir.accounting.fieldReferenceCount, 3);

  const citationBlock = academicFidelity.ir.blocks.find(
    (b) => b.kind === 'paragraph' && b.fieldReferences.length > 0
  );
  assert.ok(citationBlock && citationBlock.kind === 'paragraph');
  assert.equal(citationBlock.hyperlinks[0]?.target, 'https://doi.org/10.5555/folioweave.2026.01');
  assert.equal(
    citationBlock.fieldReferences.find((f) => f.kind === 'hyperlink')?.classification,
    'supported-text'
  );
  assert.equal(
    citationBlock.fieldReferences.find((f) => f.kind === 'reference')?.classification,
    'review-required'
  );
  assert.equal(
    citationBlock.fieldReferences.find((f) => f.kind === 'page-reference')?.classification,
    'unsupported'
  );

  // 3. Interview with embedded media and Turkish diacritics
  const interview = await parseDocxBuffer(suite.buffers.interviewDocx, {
    articleId: 'art-golden-interview',
    sourceFileId: 'file-golden-interview-docx',
    fileName: 'article-03-interview-media.docx',
    isSampleData: true,
  });
  assert.equal(interview.editorialType, 'interview');
  assert.equal(interview.lossAccounting.embeddedMediaCount, 1);
  assert.equal(interview.images[0]?.targetPath, 'media/atolye_ornek_01.jpg');
});

test('FW-6.1.1 (5): Private-vs-synthetic partition isolation & gitignore enforcement reject cross-contamination', () => {
  const sha = 'a'.repeat(64);
  const baseSynthetic = {
    schemaVersion: SCHEMA_VERSION,
    entryId: 'synth-1',
    fileName: 'synth.idml',
    artifactKind: 'idml' as const,
    rightsStatus: 'synthetic-redistributable' as const,
    publicationEra: 'synthetic-era-2026',
    sourceSha256: sha,
    byteLength: 1024,
    syntheticVsReal: 'synthetic' as const,
    holdoutPartition: 'synthetic-golden' as const,
    storageScope: 'tracked-synthetic' as const,
    locale: 'tr-TR',
    contentRoles: ['essay' as const],
  };

  assert.equal(CorpusManifestEntrySchema.safeParse(baseSynthetic).success, true);

  // Synthetic cannot enter private-holdout, private-dev, or owner-timing-eval
  assert.equal(
    CorpusManifestEntrySchema.safeParse({ ...baseSynthetic, holdoutPartition: 'private-holdout' }).success,
    false
  );
  // Synthetic cannot claim owner-held-restricted or gitignored-local-private or indd
  assert.equal(
    CorpusManifestEntrySchema.safeParse({ ...baseSynthetic, rightsStatus: 'owner-held-restricted' }).success,
    false
  );
  assert.equal(
    CorpusManifestEntrySchema.safeParse({ ...baseSynthetic, storageScope: 'gitignored-local-private' }).success,
    false
  );
  assert.equal(
    CorpusManifestEntrySchema.safeParse({ ...baseSynthetic, artifactKind: 'indd' }).success,
    false
  );

  // Real entry is valid ONLY in private/owner partitions with gitignored-local-private scope
  const validReal = {
    ...baseSynthetic,
    entryId: 'real-holdout-1',
    fileName: 'private-issue-50.idml',
    rightsStatus: 'owner-held-restricted' as const,
    publicationEra: 'era-2020-2026',
    syntheticVsReal: 'real' as const,
    holdoutPartition: 'private-holdout' as const,
    storageScope: 'gitignored-local-private' as const,
  };
  assert.equal(CorpusManifestEntrySchema.safeParse(validReal).success, true);

  // Real entry cannot enter synthetic partitions or tracked-synthetic storage or synthetic-redistributable rights
  assert.equal(
    CorpusManifestEntrySchema.safeParse({ ...validReal, holdoutPartition: 'synthetic-golden' }).success,
    false
  );
  assert.equal(
    CorpusManifestEntrySchema.safeParse({ ...validReal, storageScope: 'tracked-synthetic' }).success,
    false
  );
  assert.equal(
    CorpusManifestEntrySchema.safeParse({ ...validReal, rightsStatus: 'synthetic-redistributable' }).success,
    false
  );
  // Path traversal in fileName is rejected
  assert.equal(
    CorpusManifestEntrySchema.safeParse({ ...baseSynthetic, fileName: '../escape.idml' }).success,
    false
  );

  // Manifest-level isolation: synthetic-only cannot mix real entries and vice versa
  assert.equal(
    CorpusManifestSchema.safeParse({
      schemaVersion: SCHEMA_VERSION,
      manifestId: 'mixed-bad',
      corpusKind: 'synthetic-only',
      generatedAt: '2026-01-01T00:00:00.000Z',
      entries: [baseSynthetic, validReal],
    }).success,
    false
  );

  // DesignerTimingRecordSchema validates strict fields
  assert.equal(
    DesignerTimingRecordSchema.safeParse({
      schemaVersion: SCHEMA_VERSION,
      trialId: 'trial-01',
      issueEra: 'era-2020-2026',
      holdoutEntryId: 'real-holdout-1',
      condition: 'manual-baseline',
      taskScope: 'issue-plan',
      activeMinutes: 42.5,
      editorialProseMismatchCount: 0,
      orphanOrWrongStoryBindCount: 0,
      oversetAndPreflightErrorCount: 1,
      operatorNotes: 'Owner baseline log',
      recordedAt: '2026-01-01T00:00:00.000Z',
    }).success,
    true
  );

  // Gitignore must protect local private corpus paths
  execFileSync('git', ['check-ignore', '-q', 'tests/fixtures/local-private/sample.idml']);
  execFileSync('git', ['check-ignore', '-q', '.local/test-corpus/sample.indd']);
});

test('FW-6.1.1 (6): C:FW-0.4.2>FW-6.1.1 compatibility & Track A canonical baseline harness separate synthetic readiness from real qualification', async () => {
  const report = await evaluateSyntheticCorpusReadiness();

  assert.equal(report.track, 'track-a-synthetic-readiness');
  assert.equal(report.syntheticReadinessPassed, true);
  assert.equal(report.realCorpusQualified, false);
  assert.equal(report.nativeLayoutVerified, false);
  assert.equal(report.verifiedEntryCount, 5);
  assert.equal(report.rendererStatuses.dryRun, 'structurally-validated');
  assert.equal(report.rendererStatuses.uxp, 'not-configured');
  assert.equal(report.pilotProbeEvaluationStatus, 'matched-untrusted-host-report');
  assert.deepEqual(report.blockedGuardAssertions, {
    orphanUc29Blocked: true,
    masterOnlyBlocked: true,
    hiddenLayerBlocked: true,
  });

  // Verify production bundle contents byte-for-byte
  const suite = await buildSyntheticGoldenIssueSuite();
  assert.equal(report.productionOutput.validationStatus, 'structural');
  assert.equal(report.productionOutput.provenance.nativeLayoutVerified, false);
  assert.equal(report.productionOutput.provenance.previewMode, 'approximate-structural-idml');
  assert.equal(report.productionOutput.provenance.sourceLayoutSha256, suite.layoutFile.sha256);

  const zip = await JSZip.loadAsync(report.productionOutput.bytes);
  assert.equal(
    Buffer.compare(await zip.file('sources/layout.idml')!.async('nodebuffer'), suite.buffers.magazineIdml),
    0
  );
  const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
  assert.equal(manifest.format, 'folioweave-issue-production-bundle');
  assert.equal(manifest.formatVersion, 1);
  assert.equal(manifest.validationStatus, 'structural');
  assert.equal(manifest.proofKind, 'approximate-structural-idml');
  assert.equal(manifest.nativeLayoutVerified, false);
  assert.equal(manifest.placements.length, 3);
  for (const placement of manifest.placements) {
    assert.equal(placement.placementStatus, 'confirmed-active-story');
    assert.equal(placement.storyActive, true);
  }

  // Negative checks from C:FW-0.4.2>FW-6.1.1
  await assert.rejects(
    buildIssueProductionOutput({
      projectId: suite.projectId,
      plan: suite.issuePlanTemplate,
      layoutFile: suite.layoutFile,
      layoutBytes: suite.buffers.magazineIdml,
      layoutReport: report.idmlReports.magazine,
      articles: report.articles,
      sourceDocxBytesByFileId: new Map([['file-golden-essay-docx', Buffer.from('tampered')]]),
    }),
    /DOCX source hash mismatch/
  );

  assert.equal(
    UploadedFileRecordSchema.safeParse({ ...suite.layoutFile, proofKind: 'native-app-verified' }).success,
    false
  );
  assert.equal(
    PilotProbeRequestSchema.safeParse({
      ...suite.pilotProbeRequest,
      expiresAt: '2026-01-01T00:05:01.000Z',
    }).success,
    false
  );

  // Pilot probe replay protection blocks duplicate nonce use
  const replayContext: PilotTrustedContext = {
    target: {
      projectId: suite.pilotProbeRequest.projectId,
      sourceArtifactId: suite.pilotProbeRequest.sourceArtifactId,
      sourceSha256: suite.pilotProbeRequest.sourceSha256,
      sourceSizeBytes: suite.pilotProbeRequest.sourceSizeBytes,
      sourceDevice: suite.pilotProbeRequest.sourceDevice,
      sourceInode: suite.pilotProbeRequest.sourceInode,
      derivativeArtifactId: suite.pilotProbeRequest.derivativeArtifactId,
      derivativeSha256: suite.pilotProbeRequest.derivativeSha256,
      derivativeSizeBytes: suite.pilotProbeRequest.derivativeSizeBytes,
      derivativeDevice: suite.pilotProbeRequest.derivativeDevice,
      derivativeInode: suite.pilotProbeRequest.derivativeInode,
      materializationId: suite.pilotProbeRequest.materializationId,
      jobId: suite.pilotProbeRequest.jobId,
      issuePlanId: suite.pilotProbeRequest.issuePlanId,
      issuePlanVersion: suite.pilotProbeRequest.issuePlanVersion,
      issuePlanDigest: suite.pilotProbeRequest.issuePlanDigest,
      expectedPath: suite.pilotProbeRequest.expectedPath,
      expectedProbeSha256: suite.pilotProbeRequest.expectedProbeSha256,
    },
    sessionId: suite.pilotProbeRequest.sessionId,
    nonce: suite.pilotProbeRequest.nonce,
    now: Date.parse('2026-01-01T00:01:00.000Z'),
    currentIssuePlanId: suite.issuePlanTemplate.planId,
    currentIssuePlanVersion: suite.issuePlanTemplate.version,
    currentIssuePlanDigest: suite.pilotProbeRequest.issuePlanDigest,
    consumedNonces: new Set([suite.pilotProbeRequest.nonce]),
  };
  const replayObservation: PilotHostObservation = {
    kind: 'request-correlated-host-observation-untrusted',
    requestId: suite.pilotProbeRequest.requestId,
    sessionId: suite.pilotProbeRequest.sessionId,
    nonce: suite.pilotProbeRequest.nonce,
    probeSha256: suite.pilotProbeRequest.expectedProbeSha256,
    capturedAt: '2026-01-01T00:00:30.000Z',
    host: { name: 'InDesign', version: '20.0.0', uxpVersion: '8.0.0' },
    documents: [
      {
        id: 1,
        fullName: suite.pilotProbeRequest.expectedPath,
        filePath: suite.pilotProbeRequest.expectedPath,
        saved: true,
        modified: false,
      },
    ],
  };
  assert.equal(
    evaluateSyntheticPilotObservation(
      { ...suite.pilotProbeRequest, capabilities: [...PILOT_READ_ONLY_CAPABILITIES] },
      replayObservation,
      replayContext
    ).status,
    'blocked'
  );
  assert.equal(computeSha256('check').length, 64);
});
