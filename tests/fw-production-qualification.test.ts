import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import {
  APPROVAL_CONSUMPTION_CONTRACT_ID,
  APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  buildAdmissionBindingDigestPayload,
  buildAdmissionRequestDigestPayload,
  buildResolvedTargetProjection,
} from '../packages/contracts/src/approval.ts';
import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import { DesignEraSchema, type DesignEra } from '../packages/contracts/src/design-dna.ts';
import type { IdmlInspectionReport } from '../packages/contracts/src/idml.ts';
import type { VersionedIssuePlan } from '../packages/contracts/src/issue-plan.ts';
import type { EditOperation, SemanticDocumentContext } from '../packages/contracts/src/native-authority.ts';
import {
  buildGeometryToleranceManifest,
  calculateStyleDrift,
  evaluateDriftSensitivity,
  evaluateGeometryWithinTolerance,
  extractPublicationLayoutFeatures,
} from '../packages/design-dna/src/index.ts';
import {
  parseDocxBuffer,
} from '../packages/docx-core/src/index.ts';
import {
  buildDocxContentLedger,
} from '../packages/docx-core/src/content-ledger.ts';
import {
  buildAcademicRichObjectInventory,
} from '../packages/docx-core/src/rich-objects.ts';
import {
  assertBookmarkMapSidecarValid,
  buildBookmarkMapSidecar,
  verifyBookmarkMapSidecarIntegrity,
} from '../packages/docx-core/src/bookmark-sidecar.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import {
  buildSyntheticGoldenIssueSuite,
  verifyCorpusManifestIntegrity,
} from '../packages/fixtures/src/corpus-fixtures.ts';
import {
  assertXmlSafeNoEntities,
  inspectIdmlBuffer,
  inspectRawZipCentralDirectory,
} from '../packages/idml-core/src/index.ts';
import {
  composeIdmlStory,
  ComposerRichObjectGuardError,
  rewriteStoryXml,
} from '../packages/idml-core/src/composer/index.ts';
import {
  acquireDurableHostLock,
} from '../packages/native-bridge/src/durable-host-lock.ts';
import {
  runSyntheticNativePublishingPilot,
  SyntheticPilotError,
  type SyntheticPilotApprovalRecord,
} from '../packages/native-bridge/src/native-publishing-engine.ts';
import {
  DurableRecoveryStore,
} from '../packages/native-bridge/src/recovery-engine.ts';
import {
  admitApprovedNativeOperation,
  ApprovalAdmissionError,
  ApprovalClaimJournal,
  computeTargetSafetyFacts,
  sha256Utf8NfcJson,
} from '../src/server/approval-claim-journal.ts';
import { LocalApprovalStore, type ApprovalScope } from '../src/server/approval-store.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { LocalPairing } from '../src/server/local-pairing.ts';
import { IdempotencyConflictError, NativeJobStore } from '../src/server/native-job-store.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeEra(
  eraId: string,
  overrides: {
    trimWidthMm?: number;
    defaultColumns?: number;
    bodyFont?: string;
    bodySizePt?: number;
    leadingPt?: number;
  } = {},
): DesignEra {
  return DesignEraSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    eraId,
    publicationName: 'FolioWeave Qual',
    label: eraId,
    startIssueNumber: 1,
    endIssueNumber: null,
    issueCount: 1,
    contributingIssueHashes: ['a'.repeat(64)],
    baselineGeometry: {
      trimWidthMm: overrides.trimWidthMm ?? 210,
      trimHeightMm: 297,
      defaultColumns: overrides.defaultColumns ?? 2,
      defaultMarginsMm: { top: 12, bottom: 12, inside: 14, outside: 12 },
    },
    baselineTypography: {
      primaryBodyFontFamily: overrides.bodyFont ?? 'Source Serif 4',
      primaryBodySizePt: overrides.bodySizePt ?? 10,
      primaryLeadingPt: overrides.leadingPt ?? 14,
      primaryHeadlineFontFamily: 'Fraunces',
    },
    archetypeIds: [],
    status: 'active-current',
  });
}

function buildSemanticContext(
  report: IdmlInspectionReport,
  sourceSha256: string,
  knownArchetypeIds: ReadonlySet<string>,
): SemanticDocumentContext {
  const resolvedFieldSnapshot = new Map<string, string | number | boolean | null>([
    ['document.fingerprint', report.documentFingerprint],
    ['document.sha256', sourceSha256],
  ]);
  for (const story of report.stories) {
    resolvedFieldSnapshot.set(`story:${story.storyId}.active`, story.isActive);
    resolvedFieldSnapshot.set(`story:${story.storyId}.storyContext`, story.storyContext);
    resolvedFieldSnapshot.set(`story:${story.storyId}.editSafety`, story.editSafety);
  }
  for (const frame of report.textFrames) {
    resolvedFieldSnapshot.set(`frame:${frame.frameId}.parentStoryId`, frame.parentStoryId);
  }
  return {
    fingerprint: report.documentFingerprint,
    sourceSha256,
    activeStoryIds: new Set(report.stories.filter((s) => s.isActive).map((s) => s.storyId)),
    orphanStoryIds: new Set(report.stories.filter((s) => s.storyContext === 'orphan').map((s) => s.storyId)),
    masterOnlyStoryIds: new Set(report.stories.filter((s) => s.storyContext === 'master-spread-only').map((s) => s.storyId)),
    hiddenStoryIds: new Set(report.stories.filter((s) => s.storyContext === 'hidden-only').map((s) => s.storyId)),
    unsupportedStoryIds: new Set(report.stories.filter((s) => s.editSafety === 'unsupported-read-only').map((s) => s.storyId)),
    knownFrameIds: new Set([
      ...report.textFrames.filter((f) => f.spreadType === 'document-spread' && f.isVisible).map((f) => f.frameId),
      ...report.imageFrames.filter((f) => f.spreadType === 'document-spread' && f.isVisible).map((f) => f.frameId),
    ]),
    knownArchetypeIds,
    approvedOperationIds: new Set(),
    resolvedFieldSnapshot,
  };
}

// =============================================================================
// FW-6.2.1 — Integrated Synthetic End-to-End Fault Matrix
// =============================================================================

test('FW-6.2.1 (1): Golden corpus -> DOCX fidelity + rich-object inventory + bookmark sidecar -> IDML AST composer + FW-05-006 guards', async () => {
  const suite = await buildSyntheticGoldenIssueSuite();
  const manifestCheck = verifyCorpusManifestIntegrity(suite.manifest, suite.artifactBytesByEntryId);
  assert.equal(manifestCheck.valid, true);
  assert.equal(manifestCheck.verifiedEntryCount, 5);

  // Tampered corpus artifact fails closed
  const tamperedMap = new Map(suite.artifactBytesByEntryId);
  const tamperedDocx = Buffer.from(suite.buffers.academicDocx);
  tamperedDocx[0] = tamperedDocx[0]! ^ 0xff;
  tamperedMap.set('synth-golden-academic-docx', tamperedDocx);
  assert.throws(() => verifyCorpusManifestIntegrity(suite.manifest, tamperedMap), /CORPUS_SHA256_MISMATCH/);

  // DOCX preservation, rich-object inventory, and bookmark sidecar
  const academicDocx = await parseDocxBuffer(suite.buffers.academicDocx, {
    articleId: 'art-qual-academic',
    sourceFileId: 'file-qual-academic',
    fileName: 'article-02-academic-tables-footnotes-citations.docx',
    isSampleData: true,
  });
  assert.equal(academicDocx.lossAccounting.tablesDetected, 1);
  assert.equal(academicDocx.lossAccounting.footnotesDetected, 3);

  const ledger = await buildDocxContentLedger(suite.buffers.academicDocx, {
    articleId: 'art-qual-academic',
    sourceFileId: 'file-qual-academic',
    fileName: 'article-02-academic-tables-footnotes-citations.docx',
  });
  const inventory = await buildAcademicRichObjectInventory({
    ledger,
    sourceDocxBytes: suite.buffers.academicDocx,
  });
  assert.equal(inventory.sourceSha256, ledger.source.sha256);
  assert.ok(inventory.lossAccounting.tablesCount >= 1);
  assert.ok(inventory.lossAccounting.hyperlinksCount >= 1);

  // Without declaring the referenced bookmark Sec_Yontem, sidecar fails closed on dangling reference
  const incompleteSidecar = buildBookmarkMapSidecar({
    ledger,
    bookmarks: [
      {
        bookmarkId: 'bm_qual_01',
        sourceBlockId: ledger.blocks[0]!.id,
        sourceOrder: ledger.blocks[0]!.sourceOrder,
        label: 'Akademik Giriş',
      },
    ],
  });
  assert.throws(() => assertBookmarkMapSidecarValid(incompleteSidecar), /dangling-bookmark-reference/);

  // With the referenced bookmark Sec_Yontem registered, sidecar passes integrity and validity checks
  const sidecar = buildBookmarkMapSidecar({
    ledger,
    bookmarks: [
      {
        bookmarkId: 'Sec_Yontem',
        sourceBlockId: ledger.blocks[0]!.id,
        sourceOrder: ledger.blocks[0]!.sourceOrder,
        label: 'Yöntem',
      },
    ],
  });
  assert.doesNotThrow(() => assertBookmarkMapSidecarValid(sidecar));
  assert.equal(verifyBookmarkMapSidecarIntegrity(sidecar), true);

  // Sidecar hash tamper fails closed
  assert.equal(
    verifyBookmarkMapSidecarIntegrity({ ...sidecar, integritySha256: '0'.repeat(64) }),
    false,
  );

  // IDML inspection + AST composition on a clean simple active Story
  const simpleIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const composed = await composeIdmlStory({
    source: simpleIdml,
    storyId: 'u201',
    paragraphs: [
      { text: 'Çağdaş Üretim Başlığı', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' },
      { text: 'Iğdır ve İstanbul üzerine doğrulanmış gövde metni.', paragraphStyleId: 'ParagraphStyle/Govde_Metin' },
    ],
  });
  assert.equal(composed.proofLabel, 'approximate-structural-idml');
  assert.equal(composed.nativeLayoutVerified, false);
  assert.equal(composed.changedStoryId, 'u201');
  assert.notEqual(composed.sourceSha256, composed.outputSha256);

  // FW-05-006 fail-closed guard rejects rich markup inside Story XML
  const richStoryXml = `<?xml version="1.0" encoding="UTF-8"?>
<idPkg:Story xmlns:idPkg="http://ns.adobe.com/AdobeInDesign/idml/1.0/packaging">
  <Story Self="u201">
    <ParagraphStyleRange AppliedParagraphStyle="ParagraphStyle/Baslik_Ana">
      <CharacterStyleRange>
        <Content>Metin</Content>
        <Footnote><ParagraphStyleRange><CharacterStyleRange><Content>fn</Content></CharacterStyleRange></ParagraphStyleRange></Footnote>
      </CharacterStyleRange>
    </ParagraphStyleRange>
  </Story>
</idPkg:Story>`;
  assert.throws(
    () => rewriteStoryXml(richStoryXml, [{ text: 'Overwrite attempt', paragraphStyleId: 'ParagraphStyle/Baslik_Ana' }]),
    (err: unknown) => err instanceof ComposerRichObjectGuardError || /FW-05-006|unsupported/i.test(String(err)),
  );

  // Golden multi-spread IDML refuses composing orphan Self="uc29"
  await assert.rejects(
    () =>
      composeIdmlStory({
        source: suite.buffers.magazineIdml,
        storyId: 'uc29',
        text: 'Refuse orphan mutation',
        paragraphStyleId: 'ParagraphStyle/Baslik_Ana',
      }),
    /not an active editable document Story/i,
  );
});

test('FW-6.2.1 (2): Design DNA era-isolated extraction, drift sensitivity & geometry tolerance manifest', async () => {
  const suite = await buildSyntheticGoldenIssueSuite();
  const magReport = await inspectIdmlBuffer(suite.buffers.magazineIdml, {
    fileId: 'qual-mag-idml',
    fileName: 'golden-magazine-multi-spread.idml',
    isSampleData: true,
  });

  const features = extractPublicationLayoutFeatures(magReport);
  assert.equal(features.documentFingerprint, magReport.documentFingerprint);
  assert.equal(features.spreads.length, 3, 'master spread excluded from document spreads');

  const eraBase = makeEra('era-qual-base');
  const eraStable = makeEra('era-qual-stable', { bodySizePt: 10.1, leadingPt: 14.1 });
  const eraBreak = makeEra('era-qual-break', { bodyFont: 'Georgia', trimWidthMm: 195 });

  const driftStable = evaluateDriftSensitivity(calculateStyleDrift(eraBase, eraStable));
  assert.equal(driftStable.band, 'stable');
  assert.equal(driftStable.requiresNewEra, false);

  const driftBreak = evaluateDriftSensitivity(calculateStyleDrift(eraBase, eraBreak));
  assert.equal(driftBreak.band, 'era-boundary-break');
  assert.equal(driftBreak.requiresNewEra, true);

  const manifest = buildGeometryToleranceManifest({
    manifestId: 'tol-qual-v1',
    designEraId: eraBase.eraId,
    calibrationSource: 'synthetic-baseline',
    createdAt: '2026-12-23T19:50:00.000Z',
  });
  const okCheck = evaluateGeometryWithinTolerance(manifest, [
    { metric: 'trimWidthMm', structuralValue: 210.1, referenceValue: 210.0 },
  ]);
  assert.equal(okCheck.allWithinTolerance, true);

  const failCheck = evaluateGeometryWithinTolerance(manifest, [
    { metric: 'trimWidthMm', structuralValue: 220.0, referenceValue: 210.0 },
  ]);
  assert.equal(failCheck.allWithinTolerance, false);
});

test('FW-6.2.1 (3): Synthetic native publishing pilot preserves hashes, zero dispatches, and fails closed on faults', async (t) => {
  const base = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'fw-qual-pilot-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const lockDir = path.join(base, 'locks');
  await mkdir(lockDir, { recursive: true, mode: 0o700 });

  const suite = await buildSyntheticGoldenIssueSuite();
  const idmlPath = path.join(base, 'golden-issue.idml');
  const docxPath = path.join(base, 'golden-essay.docx');
  await writeFile(idmlPath, suite.buffers.magazineIdml, { mode: 0o600 });
  await writeFile(docxPath, suite.buffers.essayDocx, { mode: 0o600 });

  const expectedIdmlSha = sha256Hex(suite.buffers.magazineIdml);
  const expectedDocxSha = sha256Hex(suite.buffers.essayDocx);
  const hostLockPath = path.join(lockDir, 'host.lock');
  const workerLockPath = path.join(lockDir, 'worker.lock');
  const recoveryStore = new DurableRecoveryStore(base);

  const approval: SyntheticPilotApprovalRecord = {
    approvalId: 'appr-qual-001',
    status: 'approved',
    actorId: 'editor-qual-1',
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    projectId: 'proj-qual',
    documentId: 'doc-qual',
    targetStoryId: 'story_essay_lead',
    expectedVersion: 1,
    documentFingerprint: sha256Hex('doc-fp-qual-v1'),
  };

  const evidence = await runSyntheticNativePublishingPilot({
    jobId: 'job-qual-pilot-ok',
    workspaceRoot: base,
    materializationPath: idmlPath,
    materializationId: 'mat-qual-1',
    sourceDocxPath: docxPath,
    projectId: approval.projectId,
    documentId: approval.documentId,
    targetStoryId: approval.targetStoryId,
    issuePlanId: 'plan-qual-1',
    issuePlanVersion: approval.expectedVersion,
    documentFingerprint: approval.documentFingerprint,
    actorId: approval.actorId,
    hostIdentity: 'Adobe InDesign 2026',
    allowedHostIdentities: ['Adobe InDesign 2026'],
    approval,
    hostLockPath,
    workerLockPath,
    recoveryStore,
  });

  assert.equal(evidence.ok, true);
  assert.equal(evidence.evidenceMode, 'synthetic-pilot-only');
  assert.equal(evidence.proofClassification, 'synthetic-mock-receipt');
  assert.equal(evidence.nativeMutationEnabled, false);
  assert.equal(evidence.nativeCommandDispatches, 0);
  assert.equal(evidence.materialization.sha256Before, expectedIdmlSha);
  assert.equal(evidence.materialization.sha256After, expectedIdmlSha);
  assert.equal(evidence.sourceDocx?.sha256Before, expectedDocxSha);
  assert.equal(evidence.sourceDocx?.sha256After, expectedDocxSha);

  // Fault injection: revoked approval fails closed
  await assert.rejects(
    () =>
      runSyntheticNativePublishingPilot({
        jobId: 'job-qual-pilot-revoked',
        workspaceRoot: base,
        materializationPath: idmlPath,
        materializationId: 'mat-qual-1',
        projectId: approval.projectId,
        documentId: approval.documentId,
        targetStoryId: approval.targetStoryId,
        issuePlanId: 'plan-qual-1',
        issuePlanVersion: approval.expectedVersion,
        documentFingerprint: approval.documentFingerprint,
        actorId: approval.actorId,
        hostIdentity: 'Adobe InDesign 2026',
        allowedHostIdentities: ['Adobe InDesign 2026'],
        approval: { ...approval, status: 'revoked' },
        hostLockPath,
        workerLockPath,
        recoveryStore,
      }),
    (err: unknown) => err instanceof SyntheticPilotError && err.code === 'ERR_APPROVAL_NOT_ACTIVE',
  );
});

// =============================================================================
// FW-6.3.1 — Security & Reliability Qualification Matrix
// =============================================================================

test('FW-6.3.1 (1): LocalPairing enforces rate-limiting, lockout, malformed-input safety, and actor provenance', () => {
  let now = 5_000_000;
  const secret = 'fw-qual-pairing-secret-min-32-chars-ok';
  const pairing = new LocalPairing(secret, {
    now: () => now,
    maxAttempts: 3,
    attemptWindowMs: 10_000,
    lockoutMs: 30_000,
    maxCandidateLength: 128,
  });

  // Malformed / oversized candidates fail closed and count toward rate limit
  assert.equal(pairing.pair(null as unknown as string), null);
  assert.equal(pairing.pair(`${secret}\0`), null);
  assert.equal(pairing.pair('x'.repeat(200)), null);
  // Locked out even for valid secret
  assert.equal(pairing.pair(secret), null);

  // After full lockout elapses, valid pairing succeeds and yields deterministic actor provenance
  now += 30_000;
  const sessionA = pairing.pair(secret);
  const sessionB = pairing.pair(secret);
  assert.ok(sessionA && sessionB);
  assert.ok(sessionA.identity.actorId.length > 0);
  assert.equal(pairing.authenticate(sessionA.sessionToken)?.actorId, sessionA.identity.actorId);
  assert.notEqual(sessionA.sessionToken, sessionB.sessionToken);
});

test('FW-6.3.1 (2): ApprovalClaimJournal rejects cross-actor replay (403), idempotency conflict (409), concurrent races, and corrupt poisoning', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-qual-journal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nowMs = Date.parse('2026-12-23T20:00:00.000Z');
  const now = () => nowMs;

  const repository = await createLeasedTestProjectRepository(root);
  t.after(async () => releaseLeasedTestProjectRepository(repository));
  await repository.ensureInitialized();
  const project = repository.listProjects()[0]!;
  const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const idmlBytes = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const ingested = await repository.ingestBuffer(project.projectId, 'qual-race.idml', idmlBytes, true);
  const file = ingested.file;
  const report = repository.getIdmlReport(file.fileId)!;
  const activeStory = report.stories.find((s) => s.isActive && s.editSafety === 'safe-editable')!;
  const activeFrame = report.textFrames.find((f) => f.parentStoryId === activeStory.storyId && f.isVisible)!;

  const basePlan = snapshot.issuePlans[0]!;
  const article = basePlan.articles[0]!;
  const confirmedPlan: VersionedIssuePlan = {
    ...basePlan,
    version: basePlan.version + 1,
    articles: basePlan.articles.map((item) =>
      item.articleId === article.articleId
        ? { ...item, targetIssueFileId: file.fileId, targetStoryId: activeStory.storyId, bindingStatus: 'confirmed' as const }
        : item,
    ),
  };
  repository.saveIssuePlan(confirmedPlan);

  const artifactStore = new LocalArtifactStore(path.join(root, 'artifacts-v1'), { now });
  await artifactStore.load();
  const sourceArtifact = await artifactStore.putSource({ projectId: project.projectId, bytes: idmlBytes });

  const approvalStorePath = path.join(root, 'approval-records-v1.json');
  const approvalStore = new LocalApprovalStore(approvalStorePath, { now });
  await approvalStore.load();

  const jobStore = new NativeJobStore(path.join(root, 'native-jobs-v1'), { now });
  await jobStore.load();

  const journalRoot = path.join(root, 'approval-claims-v1');
  const claimJournal = new ApprovalClaimJournal(journalRoot, { now, approvalStorePath });
  await claimJournal.load();

  const pairing = new LocalPairing('fw-qual-journal-secret-at-least-32-chars', { now });
  const ownerIdentity = pairing.pair('fw-qual-journal-secret-at-least-32-chars')!.identity;
  const attackerIdentity = { ...ownerIdentity, actorId: 'attacker-actor-999', sessionId: 'sess-attacker' };

  const operation: EditOperation = {
    schemaVersion: SCHEMA_VERSION,
    operationId: 'op-qual-01',
    documentFingerprint: report.documentFingerprint,
    operation: 'replace_story_content',
    target: { storyId: activeStory.storyId, frameId: activeFrame.frameId },
    sourceArticleId: article.articleId,
    bindingState: 'confirmed',
    preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: file.sha256 }],
    preserve: [],
    requiresApproval: true,
  };

  const operationDigest = sha256Utf8NfcJson(operation);
  const targetSafetyFacts = computeTargetSafetyFacts(report, confirmedPlan, operation);
  const resolvedTargetDigest = sha256Utf8NfcJson(
    buildResolvedTargetProjection({
      projectId: project.projectId,
      documentId: file.fileId,
      documentFingerprint: report.documentFingerprint,
      sourceArtifactId: sourceArtifact.artifactId,
      sourceSha256: file.sha256,
      planId: confirmedPlan.planId,
      planVersion: confirmedPlan.version,
      operationDigest,
      operation: operation.operation,
      target: operation.target,
      sourceArticleId: operation.sourceArticleId,
      bindingState: operation.bindingState,
      targetSafetyFacts,
    }),
  );

  const scope: ApprovalScope = {
    projectId: project.projectId,
    documentId: file.fileId,
    sourceSha256: file.sha256,
    documentFingerprint: report.documentFingerprint,
    operationDigest,
    planId: confirmedPlan.planId,
    planVersion: confirmedPlan.version,
    capabilities: ['replace-story-content'],
    sourceArtifactId: sourceArtifact.artifactId,
    resolvedTargetDigest,
  };

  const approval = await approvalStore.create(scope, ownerIdentity.actorId, new Date(nowMs + 300_000).toISOString());
  const requestDigest = sha256Utf8NfcJson(
    buildAdmissionRequestDigestPayload({
      projectId: project.projectId,
      mode: 'mutate',
      documentId: file.fileId,
      sourceArtifactId: sourceArtifact.artifactId,
      sourceSha256: file.sha256,
      issuePlanId: confirmedPlan.planId,
      issuePlanVersion: confirmedPlan.version,
      operationDigest,
      resolvedTargetDigest,
      approvalId: approval.approvalId,
    }),
  );

  const semanticContext = buildSemanticContext(report, file.sha256, new Set());
  const admit = (identity: typeof ownerIdentity, idempotencyKey: string) =>
    admitApprovedNativeOperation({
      claimJournal,
      approvalStore,
      jobStore,
      sessionIdentity: identity,
      contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
      contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
      schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      projectId: project.projectId,
      fileId: file.fileId,
      planId: confirmedPlan.planId,
      expectedVersion: confirmedPlan.version,
      approvalId: approval.approvalId,
      idempotencyKey,
      mode: 'mutate',
      operation,
      expectedBindingDigest: sha256Utf8NfcJson(
        buildAdmissionBindingDigestPayload({
          approvalId: approval.approvalId,
          actorId: identity.actorId,
          projectId: project.projectId,
          documentId: file.fileId,
          sourceArtifactId: sourceArtifact.artifactId,
          sourceSha256: file.sha256,
          documentFingerprint: report.documentFingerprint,
          planId: confirmedPlan.planId,
          planVersion: confirmedPlan.version,
          capabilities: scope.capabilities,
          operationDigest,
          resolvedTargetDigest,
          idempotencyKey,
          requestDigest,
          expiresAt: approval.expiresAt,
        }),
      ),
      expectedOperationDigest: operationDigest,
      expectedResolvedTargetDigest: resolvedTargetDigest,
      expectedSourceSha256: file.sha256,
      expectedSourceArtifactId: sourceArtifact.artifactId,
      expectedDocumentFingerprint: report.documentFingerprint,
      resolveCurrentState: async () => ({
        file,
        report,
        plan: confirmedPlan,
        sourceArtifact,
        semanticContext,
      }),
      now,
    });

  // 1. Cross-actor replay rejected with HTTP 403
  await assert.rejects(
    () => admit(attackerIdentity, 'idem-qual-race-1'),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.httpStatus === 403,
  );

  // 2. Concurrent admission race with same approval & idempotency key -> zero duplicate jobs created
  const raceResults = await Promise.allSettled([
    admit(ownerIdentity, 'idem-qual-race-1'),
    admit(ownerIdentity, 'idem-qual-race-1'),
    admit(ownerIdentity, 'idem-qual-race-1'),
    admit(ownerIdentity, 'idem-qual-race-1'),
  ]);
  const fulfilled = raceResults.filter(
    (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof admit>>> => r.status === 'fulfilled',
  );
  assert.ok(fulfilled.length >= 1, 'at least one concurrent caller should succeed');
  const uniqueJobIds = new Set(fulfilled.map((r) => r.value.job?.jobId).filter(Boolean));
  assert.equal(uniqueJobIds.size, 1, 'concurrent admission must never create duplicate job dispatches');

  // 3. Reusing consumed approval with a different idempotency key fails closed (422 APPROVAL_ALREADY_CONSUMED)
  await assert.rejects(
    () => admit(ownerIdentity, 'idem-qual-reused-approval-2'),
    (err: unknown) =>
      err instanceof ApprovalAdmissionError &&
      err.httpStatus === 422 &&
      err.code === 'ERR_APPROVAL_NOT_ACTIVE',
  );

  // 4. Idempotency conflict: reusing the same idempotency key with a different approval/binding -> HTTP 409
  const secondApproval = await approvalStore.create(scope, ownerIdentity.actorId, new Date(nowMs + 300_000).toISOString());
  const secondRequestDigest = sha256Utf8NfcJson(
    buildAdmissionRequestDigestPayload({
      projectId: project.projectId,
      mode: 'mutate',
      documentId: file.fileId,
      sourceArtifactId: sourceArtifact.artifactId,
      sourceSha256: file.sha256,
      issuePlanId: confirmedPlan.planId,
      issuePlanVersion: confirmedPlan.version,
      operationDigest,
      resolvedTargetDigest,
      approvalId: secondApproval.approvalId,
    }),
  );
  await assert.rejects(
    () =>
      admitApprovedNativeOperation({
        claimJournal,
        approvalStore,
        jobStore,
        sessionIdentity: ownerIdentity,
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        projectId: project.projectId,
        fileId: file.fileId,
        planId: confirmedPlan.planId,
        expectedVersion: confirmedPlan.version,
        approvalId: secondApproval.approvalId,
        idempotencyKey: 'idem-qual-race-1',
        mode: 'mutate',
        operation,
        expectedBindingDigest: sha256Utf8NfcJson(
          buildAdmissionBindingDigestPayload({
            approvalId: secondApproval.approvalId,
            actorId: ownerIdentity.actorId,
            projectId: project.projectId,
            documentId: file.fileId,
            sourceArtifactId: sourceArtifact.artifactId,
            sourceSha256: file.sha256,
            documentFingerprint: report.documentFingerprint,
            planId: confirmedPlan.planId,
            planVersion: confirmedPlan.version,
            capabilities: scope.capabilities,
            operationDigest,
            resolvedTargetDigest,
            idempotencyKey: 'idem-qual-race-1',
            requestDigest: secondRequestDigest,
            expiresAt: secondApproval.expiresAt,
          }),
        ),
        expectedOperationDigest: operationDigest,
        expectedResolvedTargetDigest: resolvedTargetDigest,
        expectedSourceSha256: file.sha256,
        expectedSourceArtifactId: sourceArtifact.artifactId,
        expectedDocumentFingerprint: report.documentFingerprint,
        resolveCurrentState: async () => ({
          file,
          report,
          plan: confirmedPlan,
          sourceArtifact,
          semanticContext,
        }),
        now,
      }),
    (err: unknown) =>
      err instanceof IdempotencyConflictError ||
      (err instanceof ApprovalAdmissionError && err.httpStatus === 409),
  );

  // 5. Corrupt claim journal poisons further admissions fail-closed
  const journalFile = path.join(journalRoot, 'approval-claims.journal');
  await appendFile(journalFile, '{corrupt-ndjson-line\n', 'utf8');
  const reloadedJournal = new ApprovalClaimJournal(journalRoot, { now, approvalStorePath });
  await assert.rejects(
    () => reloadedJournal.load(),
    (err: unknown) => err instanceof ApprovalAdmissionError && err.code === 'JOURNAL_CORRUPT_RECONCILIATION_REQUIRED',
  );
});

test('FW-6.3.1 (3): Corrupt durable host lock, DOCTYPE/XXE XML, and ZIP path traversal all fail closed', async (t) => {
  const dir = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'fw-qual-sec-')));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Corrupt durable host lock
  const corruptLock = path.join(dir, 'host.lock');
  await writeFile(corruptLock, '{truncated-lock', { mode: 0o600 });
  await assert.rejects(
    () => acquireDurableHostLock('job-qual-corrupt', { lockFilePath: corruptLock, heartbeatIntervalMs: 0 }),
    /CORRUPT_HOST_LOCK_FILE/,
  );
  assert.equal(await readFile(corruptLock, 'utf8'), '{truncated-lock');

  // DOCTYPE / XXE rejection in IDML inspection and direct XML check
  const xxeIdml = await buildSyntheticIdmlBuffer('xxe-attack');
  await assert.rejects(() => inspectIdmlBuffer(xxeIdml, { fileId: 'xxe', fileName: 'xxe.idml' }), /XXE|DOCTYPE|ENTITY/i);
  assert.throws(() => assertXmlSafeNoEntities('<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><root/>', 'test.xml'), /XXE|DOCTYPE|ENTITY/i);

  // ZIP path traversal rejection in raw central directory inspection
  const traversalZip = new JSZip();
  traversalZip.file('../escape.xml', '<evil/>');
  const traversalBytes = await traversalZip.generateAsync({ type: 'nodebuffer' });
  assert.throws(
    () =>
      inspectRawZipCentralDirectory(traversalBytes, {
        archiveLabel: 'IDML',
        maxCompressedBytes: 1024 * 1024,
        maxUncompressedBytes: 1024 * 1024,
        maxSingleEntryUncompressedBytes: 1024 * 1024,
        maxEntries: 10,
        maxCompressionRatio: 20,
      }),
    /path|traversal|dizin|guvenlik/i,
  );
});
