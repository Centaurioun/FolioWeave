import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { constants as fsConstants, existsSync } from 'node:fs';
import { access, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import {
  APPROVAL_CONSUMPTION_CONTRACT_ID,
  APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  canonicalizeUtf8NfcJson,
  SCHEMA_VERSION,
  type EditOperation,
  type IdmlInspectionReport,
  type SemanticDocumentContext,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
  buildTurkishMultiPageSyntheticPair,
  type SyntheticDocxVariant,
  type SyntheticIdmlVariant,
} from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import {
  ComposedIdmlVerificationError,
  verifyNativeStoryTextFidelity,
} from '../packages/native-bridge/src/composed-idml-verification.ts';
import { runComposedIdmlPreDispatchGate } from '../packages/native-bridge/src/composed-idml-pre-dispatch.ts';
import {
  buildDocxContentLedger,
  buildProjectedOverflowBlocksContract,
  compileDocxFidelity,
  parseDocxBuffer,
} from '../packages/docx-core/src/index.ts';
import {
  composeOverflowSafeV1,
  OVERFLOW_SAFE_V1_PROFILE_CONTENT,
  OVERFLOW_SAFE_V1_PROFILE_REF,
} from '../src/server/overflow-composition-profile.ts';
import { computeDocxLossReportDigest } from '../src/server/compiled-manuscript-composition.ts';
import { digestIssueCompositionProposal } from '../packages/contracts/src/index.ts';
import {
  executeSyntheticNativePublishingPipeline as syntheticPipeline,
  type AdmissionClaimBinding,
  type NativePublishingApproval,
  type NativePublishingEngineReceipt,
} from '../packages/native-bridge/src/native-publishing-engine.ts';
import {
  assertLivePdfQualificationAcceptance,
  exportNativePdfProof,
  inspectExportedPdfFile,
  PDF_EXTRACTION_NORMALIZATION_CONTRACT,
  PdfProofExportError,
  verifyOrderedPdfTextCoverage,
  type NativePdfProofReceipt,
  type PdfFileInspector,
} from '../packages/native-bridge/src/pdf-proof-service.ts';
import { DurableRecoveryStore } from '../packages/native-bridge/src/recovery-engine.ts';
import { DocxPlacementError } from '../packages/native-bridge/src/story-placement-service.ts';
import { analyzeStoryFlows, solveOverflowLayout } from '../packages/story-flow/src/index.ts';
import { createAppServer } from '../server.ts';
import { ApprovalClaimJournal } from '../src/server/approval-claim-journal.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import {
  createDurableAdmissionClaimVerifier,
  createDurableJobLifecycleHooks,
} from '../src/server/native-admission-verifier.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';
import {
  DEFAULT_COMPOSED_STYLE_METRICS,
  PILOT_REQUIRED_INDESIGN_HOST_IDENTITY,
  runSyntheticNativePublishingCli as runNativePublishingCliImpl,
} from '../tools/native-inspector/run-native-publishing-engine.ts';
import {
  createMockExtendScriptHost,
  type MockExtendScriptFaultInjection,
} from './helpers/extendscript-vm-harness.ts';


// Validation-only cases receive a runner that fails closed if reached.
const executeNativePublishingPipeline = (request: Parameters<typeof syntheticPipeline>[0]) =>
  syntheticPipeline({
    ...request,
    options: {
      ...request.options,
      runner: request.options?.runner ?? (async () => { throw new Error('SYNTHETIC_TEST_RUNNER_NOT_CONFIGURED'); }),
    },
  });

const PAIRING_SECRET = 'r13-qual-synthetic-pairing-secret-0123456789abcdef';
const APPROVAL_KEY = 'r13-qual-synthetic-approval-hmac-key';

// This suite drives only the mock ExtendScript VM. Durable native approval
// issuance and claim verification are independently covered by the server and
// approval-consumption suites. Keep the synthetic boundary explicit here.
const verifySyntheticNativeClaim: NonNullable<Parameters<typeof runNativePublishingCliImpl>[1]>['admissionClaimVerifier'] = (binding, context) => {
  const scope = binding.nativePublishScope;
  if (
    binding.state !== 'job_admitted' || binding.jobId !== context.jobId ||
    binding.actorId !== context.actorId || binding.operationId !== context.operationId ||
    binding.sourceDocxSha256 !== context.sourceDocxSha256 ||
    binding.composedIdmlSha256 !== context.composedIdmlSha256 ||
    binding.documentFingerprint !== context.documentFingerprint ||
    binding.targetStoryId !== context.targetStoryId ||
    binding.expectedVersion !== context.expectedVersion || binding.planVersion !== context.planVersion ||
    binding.outputScope !== context.outputScope || !scope ||
    scope.sourceDocxSha256 !== context.sourceDocxSha256 ||
    scope.composedIdmlSha256 !== context.composedIdmlSha256 ||
    scope.runId !== path.basename(context.outputScope) ||
    scope.pdfExportPreset !== '[High Quality Print]'
  ) throw new Error('SYNTHETIC_NATIVE_CLAIM_SCOPE_MISMATCH');
};

type CliOptions = NonNullable<Parameters<typeof runNativePublishingCliImpl>[1]>;
const runNativePublishingCli = async (args: string[], options: CliOptions) => {
  const valueAfter = (flag: string) => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };
  let jobLifecycleHooks = options.jobLifecycleHooks;
  if (!jobLifecycleHooks) {
    const jobsDir = valueAfter('--jobs-dir') ?? (valueAfter('--data-root')
      ? path.join(valueAfter('--data-root')!, 'native-jobs-v1')
      : undefined);
    if (jobsDir) {
      const jobs = new NativeJobStore(jobsDir);
      await jobs.load();
      jobLifecycleHooks = createDurableJobLifecycleHooks(jobs);
    }
  }
  return runNativePublishingCliImpl(args, {
    ...options,
    runner: options.runner ?? (async () => { throw new Error('SYNTHETIC_TEST_RUNNER_NOT_CONFIGURED'); }),
    admissionClaimVerifier: verifySyntheticNativeClaim,
    ...(jobLifecycleHooks ? { jobLifecycleHooks } : {}),
  });
};

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function hasSystemPoppler(): Promise<boolean> {
  const dirs = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
  const checkBin = async (name: string): Promise<boolean> => {
    for (const dir of dirs) {
      try {
        await access(path.join(dir, name), fsConstants.X_OK);
        return true;
      } catch {
        // try next
      }
    }
    return false;
  };
  return (await checkBin('pdfinfo')) && (await checkBin('pdftotext'));
}

function createCiPopplerEquivalentInspector(): PdfFileInspector {
  return async (pdfPath: string) => {
    const res = await inspectExportedPdfFile(pdfPath, {
      searchDirs: [],
      allowDiagnosticFallback: true,
    });
    return {
      ...res,
      extractionMethod: 'ci-poppler-equivalent-inspector',
    };
  };
}

async function createPipelineStoresHelpers(h: {
  approvalStorePath: string;
  claimJournalRoot: string;
  jobStoreRoot: string;
  workspaceRoot: string;
}) {
  const approvalStore = new LocalApprovalStore(h.approvalStorePath);
  await approvalStore.load();
  const jobStore = new NativeJobStore(h.jobStoreRoot);
  await jobStore.load();
  const claimJournal = new ApprovalClaimJournal(h.claimJournalRoot, { approvalStorePath: h.approvalStorePath });
  await claimJournal.load();
  return {
    admissionClaimVerifier: createDurableAdmissionClaimVerifier({
      claimJournal,
      approvalStore,
      jobStore,
      authorizedOutputRoot: path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing'),
    }),
    jobLifecycleHooks: createDurableJobLifecycleHooks(jobStore),
  };
}

function toNativePdfProofReceipt(engineReceipt: NativePublishingEngineReceipt): NativePdfProofReceipt {
  const p = engineReceipt.pdfProof;
  const rawPf = p.preflightSummary as Record<string, unknown>;
  return {
    ok: true,
    pdfPath: p.path,
    pdfSha256: p.sha256,
    pdfSizeBytes: p.sizeBytes,
    pdfInode: 1,
    pdfDevice: 1,
    ...(p.pageCount !== undefined ? { pageCount: p.pageCount } : {}),
    pdfTextStatus: p.pdfTextStatus ?? 'PDF_TEXT_UNVERIFIED',
    ...(p.extractorTrust !== undefined ? { extractorTrust: p.extractorTrust } : {}),
    ...(p.pdfInspection !== undefined ? { pdfInspection: p.pdfInspection } : {}),
    proofClassification: p.classification,
    pdfExportPreset: p.exportPreset,
    preflightSummary: {
      hasOverset: Boolean(rawPf.hasOverset),
      oversetStoryIds: Array.isArray(rawPf.oversetStoryIds) ? rawPf.oversetStoryIds.map(String) : [],
      oversetFrameIds: Array.isArray(rawPf.oversetFrameIds) ? rawPf.oversetFrameIds.map(String) : [],
      unmeasurableOversetStoryIds: Array.isArray(rawPf.unmeasurableOversetStoryIds)
        ? rawPf.unmeasurableOversetStoryIds.map(String)
        : [],
      unmeasurableOversetFrameIds: Array.isArray(rawPf.unmeasurableOversetFrameIds)
        ? rawPf.unmeasurableOversetFrameIds.map(String)
        : [],
      hasMissingFonts: Boolean(rawPf.hasMissingFonts),
      missingFonts: Array.isArray(rawPf.missingFonts) ? rawPf.missingFonts.map(String) : [],
    },
    provenance: {
      jobId: engineReceipt.jobId,
      hostVersion: `${engineReceipt.host.name} ${engineReceipt.host.version}`,
      sourceSha256: engineReceipt.sourceDocx.sha256,
      derivativeSha256: engineReceipt.derivativeIndd.sha256,
      pdfSha256: p.sha256,
      exportPreset: p.exportPreset,
      proofClassification: p.classification,
      timestamp: engineReceipt.capturedAt,
      receiptDigest: engineReceipt.provenanceDigest,
    },
    durationMs: engineReceipt.timingsMs.pdfExportMs,
    capturedAt: engineReceipt.capturedAt,
  };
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

function signComposedApproval(params: {
  jobId: string;
  actorId: string;
  operationId: string;
  sourceDocxSha256: string;
  sourceIdmlSha256: string;
  composedIdmlSha256: string | null;
  templateInddSha256?: string | null;
  documentFingerprint: string;
  targetStoryId: string;
  expectedVersion: number;
  planVersion: number;
  outputScope: string;
}): NativePublishingApproval {
  const ts = Date.now();
  const approvalScope = {
    jobId: params.jobId,
    actorId: params.actorId,
    operationId: params.operationId,
    operation: 'native-publish',
    sourceDocxSha256: params.sourceDocxSha256,
    sourceIdmlSha256: params.sourceIdmlSha256,
    templateInddSha256: params.templateInddSha256 ?? null,
    ...(params.composedIdmlSha256 !== undefined ? { composedIdmlSha256: params.composedIdmlSha256 } : {}),
    documentFingerprint: params.documentFingerprint,
    targetStoryId: params.targetStoryId,
    expectedVersion: params.expectedVersion,
    planVersion: params.planVersion,
    outputScope: params.outputScope,
    pdfExportPreset: '[High Quality Print]',
    approvedAt: new Date(ts - 1_000).toISOString(),
    expiresAt: new Date(ts + 10 * 60_000).toISOString(),
  };
  return {
    ...approvalScope,
    signature: createHmac('sha256', APPROVAL_KEY)
      .update(canonicalizeUtf8NfcJson(approvalScope))
      .digest('hex'),
  };
}

async function setupR13QualificationHarness(
  t: test.TestContext,
  options?: {
    faults?: MockExtendScriptFaultInjection;
    composedIdmlOverride?: Buffer;
    docxOverride?: Buffer;
  },
) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-r13-qual-')));
  const dataRoot = path.join(root, 'server-data');
  const workspaceRoot = path.join(root, 'workspace');
  const lockPath = path.join(root, 'machine.lock');
  await mkdir(workspaceRoot, { recursive: true, mode: 0o700 });

  const host = createMockExtendScriptHost([], false, {
    appName: PILOT_REQUIRED_INDESIGN_HOST_IDENTITY,
    appVersion: '22.0.0.1',
    faults: options?.faults,
  });

  const prevLockEnv = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  const prevHmacEnv = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = lockPath;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = APPROVAL_KEY;

  t.after(async () => {
    host.cleanup();
    if (prevLockEnv === undefined) delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    else process.env.FOLIOWEAVE_HOST_LOCK_PATH = prevLockEnv;
    if (prevHmacEnv === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = prevHmacEnv;
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  });

  const pair = await buildTurkishMultiPageSyntheticPair({ planRevision: 2 });
  const composedIdmlBytes = options?.composedIdmlOverride ?? pair.composedIdmlBuffer;
  const docxBytes = options?.docxOverride ?? pair.docxBuffer;
  const composedIdmlSha256 = sha256Hex(composedIdmlBytes);
  const docxSha256 = sha256Hex(docxBytes);

  const composedIdmlPath = path.join(root, 'turkish-multipage-composed.idml');
  const docxPath = path.join(root, 'turkish-multipage-article.docx');
  const overflowLayoutPath = path.join(root, 'overflow-layout.json');
  await writeFile(composedIdmlPath, composedIdmlBytes);
  await writeFile(docxPath, docxBytes);
  await writeFile(overflowLayoutPath, JSON.stringify(pair.overflowLayout, null, 2), 'utf8');

  const now = () => Date.now();
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();
  const project = repository.listProjects()[0]!;
  const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const ingested = await repository.ingestBuffer(project.projectId, 'turkish-multipage-composed.idml', composedIdmlBytes, true);
  const file = ingested.file;
  const report = repository.getIdmlReport(file.fileId)!;
  const targetStory = report.stories.find((s) => s.storyId === pair.targetStoryId && s.isActive && s.editSafety === 'safe-editable')!;
  assert.ok(targetStory, 'target story u201 must be active and safe-editable');
  const firstFrame = report.textFrames.find((f) => f.parentStoryId === targetStory.storyId && f.isVisible)!;

  const basePlan = snapshot.issuePlans[0]!;
  const article = basePlan.articles[0]!;
  const confirmedPlan: VersionedIssuePlan = {
    ...basePlan,
    version: basePlan.version + 1, // 2, matches pair.overflowLayout.binding.planRevision
    articles: basePlan.articles.map((item) =>
      item.articleId === article.articleId
        ? {
            ...item,
            targetIssueFileId: file.fileId,
            targetStoryId: targetStory.storyId,
            bindingStatus: 'confirmed' as const,
          }
        : item,
    ),
  };
  repository.saveIssuePlan(confirmedPlan);

  const artifactStore = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'), { now });
  await artifactStore.load();
  await artifactStore.putSource({ projectId: project.projectId, bytes: composedIdmlBytes });

  const approvalStorePath = path.join(dataRoot, 'approval-records-v1.json');
  const approvalStore = new LocalApprovalStore(approvalStorePath, { now });
  await approvalStore.load();

  const jobStoreRoot = path.join(dataRoot, 'native-jobs-v1');
  const jobStore = new NativeJobStore(jobStoreRoot, { now });
  await jobStore.load();

  const claimJournalRoot = path.join(dataRoot, 'approval-claims-v1');
  const claimJournal = new ApprovalClaimJournal(claimJournalRoot, { now, approvalStorePath });
  await claimJournal.load();

  const app = await createAppServer({
    dataRoot,
    projectRepository: repository,
    approvalStore,
    jobStore,
    artifactStore,
    claimJournal,
    pairingSecret: PAIRING_SECRET,
    now,
  });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  const post = async (route: string, body: unknown, cookie?: string) => {
    const response = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
        'X-FolioWeave-Local-Token': String(app.locals.localApiToken),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify(body),
    });
    return { response, body: (await response.json()) as Record<string, any> };
  };

  const pairedRes = await post('/api/local-identity/pair', { pairingSecret: PAIRING_SECRET });
  assert.equal(pairedRes.response.status, 200);
  const cookie = pairedRes.response.headers.get('set-cookie')!.split(';', 1)[0]!;

  const admitViaHttp = async (opId: string, idemKey: string, outputScope: string) => {
    const operation: EditOperation = {
      schemaVersion: SCHEMA_VERSION,
      operationId: opId,
      documentFingerprint: report.documentFingerprint,
      operation: 'replace_story_content',
      target: { storyId: targetStory.storyId, frameId: firstFrame.frameId },
      sourceArticleId: article.articleId,
      bindingState: 'confirmed',
      preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: file.sha256 }],
      preserve: [],
      requiresApproval: true,
    };
    const created = await post(
      '/api/operations/approvals',
      {
        fileId: file.fileId,
        operation,
        planId: confirmedPlan.planId,
        expectedVersion: confirmedPlan.version,
      },
      cookie,
    );
    assert.equal(created.response.status, 201);
    const approvalId = created.body.approval.approvalId as string;

    const admitted = await post(
      '/api/operations/admit',
      {
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        fileId: file.fileId,
        planId: confirmedPlan.planId,
        expectedVersion: confirmedPlan.version,
        approvalId,
        idempotencyKey: idemKey,
        operation,
      },
      cookie,
    );
    assert.equal(admitted.response.status, 201);
    const job = admitted.body.job as { jobId: string; sourceSha256: string; approvalId: string; state: string };
    const claim = admitted.body.claim as {
      claimId: string;
      actorId: string;
      requestDigest: string;
      bindingDigest: string;
      operationDigest: string;
      resolvedTargetDigest: string;
      sourceArtifactId: string;
    };

    const claimBinding: AdmissionClaimBinding = {
      claimId: claim.claimId,
      jobId: job.jobId,
      approvalId: job.approvalId,
      actorId: claim.actorId,
      operationId: operation.operationId,
      requestDigest: claim.requestDigest,
      bindingDigest: claim.bindingDigest,
      operationDigest: claim.operationDigest,
      resolvedTargetDigest: claim.resolvedTargetDigest,
      sourceArtifactId: claim.sourceArtifactId,
      sourceSha256: job.sourceSha256,
      sourceDocxSha256: docxSha256,
      composedIdmlSha256,
      documentFingerprint: report.documentFingerprint,
      targetStoryId: targetStory.storyId,
      expectedVersion: confirmedPlan.version,
      planVersion: confirmedPlan.version,
      outputScope,
      nativePublishScope: {
        compositionId: `synthetic-${idemKey}`,
        sourceDocxSha256: docxSha256,
        composedIdmlSha256,
        runId: path.basename(outputScope),
        pdfExportPreset: '[High Quality Print]',
      },
      state: 'job_admitted',
    };

    const signingApproval = signComposedApproval({
      jobId: job.jobId,
      actorId: claim.actorId,
      operationId: operation.operationId,
      sourceDocxSha256: docxSha256,
      sourceIdmlSha256: job.sourceSha256,
      composedIdmlSha256,
      documentFingerprint: report.documentFingerprint,
      targetStoryId: targetStory.storyId,
      expectedVersion: confirmedPlan.version,
      planVersion: confirmedPlan.version,
      outputScope,
    });

    return { job, claimBinding, signingApproval, operation };
  };

  const semanticContext = buildSemanticContext(
    report,
    file.sha256,
    new Set(snapshot.archetypes.map((a) => a.archetypeId)),
  );

  return {
    root,
    dataRoot,
    workspaceRoot,
    lockPath,
    host,
    pair,
    report,
    composedIdmlPath,
    composedIdmlSha256,
    docxPath,
    docxSha256,
    overflowLayoutPath,
    targetStory,
    confirmedPlan,
    semanticContext,
    jobStoreRoot,
    approvalStorePath,
    claimJournalRoot,
    admitViaHttp,
  };
}

test('R13 M5 Test 1: buildTurkishMultiPageSyntheticPair determinism, 3-page layout fidelity, Georgia/Arial Fonts + Preferences, and existing fixture invariance', async () => {
  const pair1 = await buildTurkishMultiPageSyntheticPair({ planRevision: 1 });
  const pair2 = await buildTurkishMultiPageSyntheticPair({ planRevision: 1 });

  // Determinism across repeated runs
  assert.equal(pair1.baseIdmlSha256, pair2.baseIdmlSha256);
  assert.equal(pair1.docxSha256, pair2.docxSha256);
  assert.equal(pair1.composedIdmlSha256, pair2.composedIdmlSha256);
  assert.equal(pair1.composedIdmlBuffer.equals(pair2.composedIdmlBuffer), true);

  // 3-page overflow layout fidelity
  assert.equal(pair1.overflowLayout.status, 'fit');
  assert.equal(pair1.overflowLayout.hasOverset, false);
  assert.equal(pair1.overflowLayout.totalPagesUsed, 3);
  assert.equal(pair1.overflowLayout.frameAssignments.length, 3);
  assert.equal(pair1.blocks.length, 20);
  assert.deepEqual(pair1.expectedFontFamilies, ['Georgia', 'Arial']);

  const composedReport = await inspectIdmlBuffer(pair1.composedIdmlBuffer, {
    fileId: 'r13-test1-composed',
    fileName: 'composed.idml',
  });
  assert.equal(composedReport.counts.pages, 3);
  const flows = analyzeStoryFlows(composedReport);
  const u201Flow = flows.find((f) => f.storyId === 'u201');
  assert.ok(u201Flow);
  assert.equal(u201Flow.status, 'verified-structural-chain');
  assert.deepEqual(
    u201Flow.orderedFrameIds,
    pair1.overflowLayout.frameAssignments.map((a) => a.frameId),
  );
  assert.deepEqual(u201Flow.orderedFrameIds, ['tf_article_1', 'cont-frame-1', 'cont-frame-2']);

  // Fonts.xml & Preferences.xml registration + Georgia/Arial only
  const zip = await JSZip.loadAsync(pair1.composedIdmlBuffer);
  const designmapXml = await zip.file('designmap.xml')!.async('string');
  const fontsXml = await zip.file('Resources/Fonts.xml')!.async('string');
  const prefsXml = await zip.file('Resources/Preferences.xml')!.async('string');
  assert.match(designmapXml, /<idPkg:Preferences\s+src="Resources\/Preferences\.xml"\s*\/>/);
  assert.match(prefsXml, /HorizontalMeasurementUnits="Points"/);
  assert.match(prefsXml, /VerticalMeasurementUnits="Points"/);
  assert.match(prefsXml, /PageWidth="595\.28"\s+PageHeight="841\.89"/);
  assert.match(fontsXml, /Name="Georgia"/);
  assert.match(fontsXml, /Name="Arial"/);
  assert.match(fontsXml, /Status="Installed"/);
  assert.equal(/Fraunces|Source Serif 4|Plus Jakarta Sans/.test(fontsXml), false);

  // Verbatim Turkish text + style IDs round-trip
  assert.equal(pair1.composedResult.extractedParagraphs.length, pair1.docxLedger.blocks.length);
  for (let i = 0; i < pair1.docxLedger.blocks.length; i += 1) {
    assert.equal(
      pair1.composedResult.extractedParagraphs[i]!.text,
      pair1.docxLedger.blocks[i]!.text.replace(/\r\n?|\n/g, '\u2028'),
    );
  }
  assert.equal(pair1.composedResult.extractedParagraphs[0]!.paragraphStyleId, 'ParagraphStyle/Baslik_Ana');
  assert.equal(pair1.composedResult.extractedParagraphs[1]!.paragraphStyleId, 'ParagraphStyle/Spot_Giris');
  assert.equal(pair1.composedResult.extractedParagraphs[5]!.paragraphStyleId, 'ParagraphStyle/Govde_Metin');
  assert.deepEqual(DEFAULT_COMPOSED_STYLE_METRICS, {
    Baslik_Ana: { pointSize: 16, leading: 20 },
    Spot_Giris: { pointSize: 11, leading: 15 },
    Govde_Metin: { pointSize: 10, leading: 14 },
  });

  // Existing fixture variants remain deterministic and untouched by turkish-multipage additions
  const existingIdmlVariants: SyntheticIdmlVariant[] = [
    'minimal-valid',
    'two-stories-with-orphan',
    'threaded-story',
    'nested-groups-and-master',
    'three-active-stories',
  ];
  for (const variant of existingIdmlVariants) {
    const a = await buildSyntheticIdmlBuffer(variant);
    const b = await buildSyntheticIdmlBuffer(variant);
    assert.equal(sha256Hex(a), sha256Hex(b), `${variant} must be deterministic`);
    const vZip = await JSZip.loadAsync(a);
    assert.equal(vZip.file('Resources/Preferences.xml'), null, `${variant} must stay byte-invariant without Preferences.xml`);
    const vFonts = await vZip.file('Resources/Fonts.xml')?.async('string');
    if (vFonts) {
      assert.match(vFonts, /Fraunces/, `${variant} Fonts.xml must remain unchanged`);
    }
  }

  const existingDocxVariants: SyntheticDocxVariant[] = [
    'plain-article',
    'simple-article',
    'complex-article',
    'revisions-and-formatting',
    'fidelity-ledger',
  ];
  for (const variant of existingDocxVariants) {
    const a = await buildSyntheticDocxBuffer(variant);
    const b = await buildSyntheticDocxBuffer(variant);
    assert.equal(sha256Hex(a), sha256Hex(b), `${variant} DOCX must be deterministic`);
  }
});

test('R13 M5 Test 2: Full 12-step Ruling 13 workflow via HTTP admission -> CLI --composed-idml against VM harness (Adobe InDesign 2027, remapped IDs)', async (t) => {
  const popplerInstalled = await hasSystemPoppler();
  const h = await setupR13QualificationHarness(t);
  const runId = 'r13-happy-01';
  const outputScope = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', runId);

  const dispatchedSteps: string[] = [];
  const docIdsByStep = new Map<string, number>();
  const spyRunner: typeof h.host.runDispatch = async (input) => {
    dispatchedSteps.push(input.stepName);
    const out = await h.host.runDispatch(input);
    const docId = Number(out.parsedResult?.documentId ?? out.parsedResult?.document?.id);
    if (Number.isFinite(docId)) {
      docIdsByStep.set(input.stepName, docId);
    }
    return out;
  };

  let job: { jobId: string; sourceSha256: string; approvalId: string; state: string };
  let claimBinding: AdmissionClaimBinding;
  let signingApproval: NativePublishingApproval;
  let receipt: Awaited<ReturnType<typeof runNativePublishingCli>>['receipt'];

  if (popplerInstalled) {
    ({ job, claimBinding, signingApproval } = await h.admitViaHttp('op-r13-happy', 'idem-r13-happy', outputScope));
    const cliOut = await runNativePublishingCli(
      [
        '--docx', h.docxPath,
        '--composed-idml', h.composedIdmlPath,
        '--overflow-layout', h.overflowLayoutPath,
        '--story', h.targetStory.storyId,
        '--run-id', runId,
        '--job-id', job.jobId,
        '--data-root', h.dataRoot,
        '--host-identity', PILOT_REQUIRED_INDESIGN_HOST_IDENTITY,
      ],
      {
        workspaceRoot: h.workspaceRoot,
        approval: signingApproval,
        admissionClaim: claimBinding,
        semanticContext: h.semanticContext,
        runner: spyRunner,
        printStdout: false,
      },
    );
    receipt = cliOut.receipt;
    assert.equal(receipt.pdfProof.extractorTrust, 'full-capability-poppler');
  } else {
    // On CI without poppler-utils, first prove omitting pdfInspector fails closed with PDF_EXTRACTOR_UNAVAILABLE
    const failScope = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', 'r13-ci-no-poppler');
    const noPopplerAdm = await h.admitViaHttp('op-r13-nopop', 'idem-r13-nopop', failScope);
    await assert.rejects(
      () =>
        runNativePublishingCli(
          [
            '--docx', h.docxPath,
            '--composed-idml', h.composedIdmlPath,
            '--overflow-layout', h.overflowLayoutPath,
            '--story', h.targetStory.storyId,
            '--run-id', 'r13-ci-no-poppler',
            '--job-id', noPopplerAdm.job.jobId,
            '--data-root', h.dataRoot,
            '--host-identity', PILOT_REQUIRED_INDESIGN_HOST_IDENTITY,
          ],
          {
            workspaceRoot: h.workspaceRoot,
            approval: noPopplerAdm.signingApproval,
            admissionClaim: noPopplerAdm.claimBinding,
            semanticContext: h.semanticContext,
            runner: h.host.runDispatch,
            printStdout: false,
          },
        ),
      (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_EXTRACTOR_UNAVAILABLE',
    );
    // Clean up lock/docs from that fail-closed sub-run before running the qualified run with CI Poppler-equivalent inspector
    await rm(h.lockPath, { force: true });
    while (h.host.app.documents.length > 0) {
      h.host.app.documents.item(0).close();
    }
    dispatchedSteps.length = 0;
    docIdsByStep.clear();

    ({ job, claimBinding, signingApproval } = await h.admitViaHttp('op-r13-happy', 'idem-r13-happy', outputScope));
    const stores = await createPipelineStoresHelpers(h);
    receipt = await executeNativePublishingPipeline({
      jobId: job.jobId,
      docxPath: h.docxPath,
      composedIdmlPath: h.composedIdmlPath,
      overflowLayout: h.pair.overflowLayout,
      targetStoryId: h.targetStory.storyId,
      semanticContext: h.semanticContext,
      expectedVersion: h.confirmedPlan.version,
      currentPlanVersion: h.confirmedPlan.version,
      approvedOperationId: signingApproval.operationId,
      approval: signingApproval,
      admissionClaim: claimBinding,
      options: {
        workspaceRoot: h.workspaceRoot,
        runId,
        runner: spyRunner,
        admissionClaimVerifier: verifySyntheticNativeClaim,
        jobLifecycleHooks: stores.jobLifecycleHooks,
        composedVerificationMode: 'synthetic-harness',
        pdfInspector: createCiPopplerEquivalentInspector(),
        durableLockOptions: { hostIdentity: PILOT_REQUIRED_INDESIGN_HOST_IDENTITY },
      },
    });
    assert.equal(receipt.pdfProof.extractorTrust, 'custom-pdf-inspector');
  }
  assert.equal(receipt.ok, true);
  assert.equal(receipt.host.name, 'Adobe InDesign 2027');
  assert.equal(receipt.host.preflightDocumentCount, 0);
  assert.equal(receipt.host.postCloseDocumentCount, 0);
  assert.equal(h.host.app.documents.length, 0);

  // place-docx-target-story MUST NEVER be dispatched in composed-IDML mode
  assert.equal(dispatchedSteps.includes('place-docx-target-story'), false);
  assert.deepEqual(dispatchedSteps, [
    'preflight-idle-check', // after lock acquisition
    'preflight-dispatch-check', // fresh check after durable hook, before dispatch
    '02-open-composed-idml',
    '03-inspect-composed-pre-save',
    'save-indd-derivative',
    'close-before-reopen-indd',
    'reopen-indd-derivative',
    '06-inspect-composed-post-reopen',
    'export-pdf-proof',
    'safe-close-target-document',
  ]);

  // Genuine close-before-reopen produced a fresh native documentId
  const preSaveDocId = docIdsByStep.get('02-open-composed-idml');
  const postReopenDocId = docIdsByStep.get('reopen-indd-derivative');
  assert.ok(preSaveDocId && postReopenDocId);
  assert.notEqual(preSaveDocId, postReopenDocId);

  // Composed IDML qualification summary
  const qual = receipt.composedIdmlQualification!;
  assert.ok(qual);
  assert.equal(qual.storyOverwriteBypassed, true);
  assert.equal(qual.composedIdmlSha256Before, h.composedIdmlSha256);
  assert.equal(qual.composedIdmlSha256After, h.composedIdmlSha256);
  assert.equal(qual.sourceDocxSha256Before, h.docxSha256);
  assert.equal(qual.sourceDocxSha256After, h.docxSha256);

  for (const mapping of [qual.preSaveMapping, qual.postReopenMapping]) {
    assert.equal(mapping.idmlStoryId, 'u201');
    assert.notEqual(mapping.nativeStoryId, 'u201'); // renumbered numeric ID
    assert.match(mapping.nativeStoryId, /^\d+$/);
    assert.equal(mapping.nativePageCount, 3);
    assert.equal(mapping.allFramesNonOverset, true);
    assert.equal(mapping.boundsVerified, true);
    assert.equal(mapping.frameMappings.length, 3);
    assert.deepEqual(
      mapping.frameMappings.map((m) => m.idmlFrameId),
      ['tf_article_1', 'cont-frame-1', 'cont-frame-2'],
    );
    assert.deepEqual(
      mapping.frameMappings.map((m) => m.nativePageIndex),
      [0, 1, 2],
    );
    for (const fm of mapping.frameMappings) {
      assert.notEqual(fm.nativeFrameId, fm.idmlFrameId);
      assert.match(fm.nativeFrameId, /^\d+$/);
      assert.equal(fm.visible, true);
      assert.equal(fm.overset, false);
      assert.ok(fm.maxBoundsDeltaPt <= 1.0);
    }
  }

  // Verbatim Turkish text fidelity & typography & fonts
  assert.equal(qual.preSaveTextFidelity.paragraphCount, 20);
  assert.equal(qual.postReopenTextFidelity.paragraphCount, 20);
  assert.equal(qual.preSaveTextFidelity.nativeSha256, qual.preSaveTextFidelity.expectedSha256);
  assert.equal(qual.postReopenTextFidelity.nativeSha256, qual.postReopenTextFidelity.expectedSha256);
  assert.equal(qual.preSaveTypography.zeroOversetVerified, true);
  assert.equal(qual.preSaveTypography.zeroMissingFontsVerified, true);
  assert.deepEqual(qual.preSaveTypography.verifiedFontFamilies, ['Georgia', 'Arial']);
  assert.equal(qual.postReopenTypography.zeroOversetVerified, true);
  assert.equal(qual.postReopenTypography.zeroMissingFontsVerified, true);
  assert.deepEqual(qual.postReopenTypography.verifiedFontFamilies, ['Georgia', 'Arial']);

  // PDF proof >= 2 pages (3 pages) with ordered page-aware text coverage & R15 trust boundary
  const expectedParagraphs = h.pair.blocks.map((b) => b.text);
  assert.equal(receipt.pdfProof.classification, 'native-produced-unreviewed');
  assert.notEqual(receipt.pdfProof.extractorTrust, 'diagnostic-node-fallback');
  assert.equal(receipt.pdfProof.pageCount, 3);
  assert.equal(qual.pdfPageCount, 3);
  assert.equal(receipt.pdfProof.preflightSummary.hasOverset, false);
  assert.equal(receipt.pdfProof.preflightSummary.hasMissingFonts, false);
  assert.ok(receipt.pdfProof.pdfInspection);
  assert.equal(receipt.pdfProof.pdfInspection.normalizationContract, PDF_EXTRACTION_NORMALIZATION_CONTRACT);
  assert.equal(receipt.pdfProof.pdfInspection.pageCount, 3);
  assert.equal(receipt.pdfProof.pdfInspection.nonEmptyPageCount, 3);
  assert.equal(receipt.pdfProof.pdfInspection.orderedCoveragePassed, true);
  if (popplerInstalled) {
    assert.equal(receipt.pdfProof.extractorTrust, 'full-capability-poppler');
    assert.equal(receipt.pdfProof.pdfTextStatus, 'PDF_TEXT_VERIFIED');
    assert.equal(receipt.pdfProof.pdfInspection.pdfTextStatus, 'PDF_TEXT_VERIFIED');
    assert.equal(receipt.pdfProof.pdfInspection.textCoverageVerified, true);
    assert.equal(qual.qualificationEvidenceMode, 'live-poppler-verified');
    assert.equal(qual.liveQualificationAccepted, true);
    assertLivePdfQualificationAcceptance(toNativePdfProofReceipt(receipt), expectedParagraphs);
  } else {
    assert.equal(receipt.pdfProof.extractorTrust, 'custom-pdf-inspector');
    assert.equal(receipt.pdfProof.pdfTextStatus, 'PDF_TEXT_UNVERIFIED');
    assert.equal(receipt.pdfProof.pdfInspection.pdfTextStatus, 'PDF_TEXT_UNVERIFIED');
    assert.equal(receipt.pdfProof.pdfInspection.textCoverageVerified, false);
    assert.equal(qual.qualificationEvidenceMode, 'synthetic-harness-non-qualification');
    assert.equal(qual.liveQualificationAccepted, false);
    assert.throws(
      () => assertLivePdfQualificationAcceptance(toNativePdfProofReceipt(receipt), expectedParagraphs),
      (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_QUALIFICATION_UNVERIFIED',
    );
  }
  assert.deepEqual(receipt.pdfProof.pdfInspection.missingParagraphIndices, []);
  assert.deepEqual(receipt.pdfProof.pdfInspection.reorderedParagraphIndices, []);
  assert.deepEqual(receipt.pdfProof.pdfInspection.duplicatedParagraphIndices, []);
  assert.deepEqual(receipt.pdfProof.pdfInspection.unexpectedTextSegments, []);
  assert.deepEqual(receipt.pdfProof.pdfInspection.ambiguousMatches, []);
  assert.equal(receipt.pdfProof.pdfInspection.perBlockPageIndices.length, 20);
  assert.ok(receipt.pdfProof.pdfInspection.perBlockPageIndices.every((pages) => pages.length >= 1));
  assert.equal(receipt.pdfProof.pdfInspection.perPageBlockIndices.length, 3);
  assert.ok(receipt.pdfProof.pdfInspection.perPageBlockIndices.every((blocks) => blocks.length >= 1));

  // R14-02 & R15-02: omitting Poppler without allowDiagnosticFallback fails closed; explicit diagnostic fallback remains PDF_TEXT_UNVERIFIED
  await assert.rejects(
    () => inspectExportedPdfFile(receipt.pdfProof.path, { searchDirs: [] }),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_EXTRACTOR_UNAVAILABLE',
  );
  const fallbackInspection = await inspectExportedPdfFile(receipt.pdfProof.path, {
    searchDirs: [],
    allowDiagnosticFallback: true,
  });
  assert.equal(fallbackInspection.extractionMethod, 'node-pdf-structural-fallback');
  assert.equal(fallbackInspection.pageCount, 3);
  assert.equal(fallbackInspection.pagesText.filter((txt) => txt.trim().length > 0).length, 3);

  const stubPdfRunner = async (input: { params: Record<string, unknown> }) => {
    const target = String(input.params.destinationPath);
    await writeFile(target, await readFile(receipt.pdfProof.path));
    return {
      stdout: '',
      resultJson: '{}',
      parsedResult: {
        ok: true,
        operation: 'export-pdf-proof',
        pageCount: 3,
        spreadCount: 3,
        preflightSummary: {
          hasOverset: false,
          oversetStoryIds: [],
          oversetFrameIds: [],
          unmeasurableOversetStoryIds: [],
          unmeasurableOversetFrameIds: [],
          hasMissingFonts: false,
          missingFonts: [],
        },
      },
      durationMs: 1,
      paramsPath: '',
      resultPath: '',
      bootstrapPath: '',
      heartbeatPath: '',
    };
  };

  // Fallback disallowed for qualification when allowDiagnosticFallback is omitted/false
  await assert.rejects(
    () =>
      exportNativePdfProof({
        runDir: receipt.runDir,
        targetDocument: { nativeDocumentId: 998, filePath: receipt.derivativeIndd.path },
        destinationPdfPath: path.join(receipt.runDir, 'disallowed-fallback-proof.pdf'),
        allowedFolder: receipt.runDir,
        jobId: 'job-disallowed-fallback',
        sourceSha256: h.docxSha256,
        derivativeSha256: receipt.derivativeIndd.sha256,
        minPageCount: 2,
        expectedTextParagraphs: expectedParagraphs,
        runner: stubPdfRunner,
        pdfInspector: (pdfPath) => inspectExportedPdfFile(pdfPath, { searchDirs: [], allowDiagnosticFallback: true }),
      }),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_FALLBACK_DISALLOWED_FOR_QUALIFICATION',
  );

  // Explicit allowDiagnosticFallback: true succeeds ONLY as 'diagnostic-node-fallback' with PDF_TEXT_UNVERIFIED & orderedCoveragePassed: true
  const pureNodePdfProofRes = await exportNativePdfProof({
    runDir: receipt.runDir,
    targetDocument: {
      nativeDocumentId: 998,
      filePath: receipt.derivativeIndd.path,
    },
    destinationPdfPath: path.join(receipt.runDir, 'pure-node-fallback-proof.pdf'),
    allowedFolder: receipt.runDir,
    jobId: 'job-pure-node-fallback-coverage',
    sourceSha256: h.docxSha256,
    derivativeSha256: receipt.derivativeIndd.sha256,
    minPageCount: 2,
    allowDiagnosticFallback: true,
    expectedTextParagraphs: expectedParagraphs,
    runner: stubPdfRunner,
    pdfInspector: (pdfPath) => inspectExportedPdfFile(pdfPath, { searchDirs: [], allowDiagnosticFallback: true }),
  });
  assert.equal(pureNodePdfProofRes.extractorTrust, 'diagnostic-node-fallback');
  assert.equal(pureNodePdfProofRes.pdfTextStatus, 'PDF_TEXT_UNVERIFIED');
  assert.equal(pureNodePdfProofRes.proofClassification, 'native-produced-unreviewed');
  assert.equal(pureNodePdfProofRes.pdfInspection?.extractionMethod, 'node-pdf-structural-fallback');
  assert.equal(pureNodePdfProofRes.pdfInspection?.pageCount, 3);
  assert.equal(pureNodePdfProofRes.pdfInspection?.nonEmptyPageCount, 3);
  assert.equal(pureNodePdfProofRes.pdfInspection?.orderedCoveragePassed, true);
  assert.equal(pureNodePdfProofRes.pdfInspection?.textCoverageVerified, false);
  assert.deepEqual(pureNodePdfProofRes.pdfInspection?.missingParagraphIndices, []);
  assert.throws(
    () => assertLivePdfQualificationAcceptance(pureNodePdfProofRes, expectedParagraphs),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_QUALIFICATION_UNVERIFIED',
  );

  // Also verify custom pdfInspector path: orderedCoveragePassed === true, but pdfTextStatus === PDF_TEXT_UNVERIFIED & textCoverageVerified === false
  const customInspectorRes = await exportNativePdfProof({
    runDir: receipt.runDir,
    targetDocument: {
      nativeDocumentId: 999,
      filePath: receipt.derivativeIndd.path,
    },
    destinationPdfPath: path.join(receipt.runDir, 'custom-inspector-proof.pdf'),
    allowedFolder: receipt.runDir,
    jobId: 'job-custom-inspector',
    sourceSha256: h.docxSha256,
    derivativeSha256: receipt.derivativeIndd.sha256,
    minPageCount: 2,
    expectedTextParagraphs: expectedParagraphs,
    runner: async (input) => {
      const target = String(input.params.destinationPath);
      await writeFile(target, await readFile(receipt.pdfProof.path));
      return {
        stdout: '',
        resultJson: '{}',
        parsedResult: {
          ok: true,
          operation: 'export-pdf-proof',
          pageCount: 3,
          spreadCount: 3,
          preflightSummary: { hasOverset: false, oversetStoryIds: [], hasMissingFonts: false, missingFonts: [] },
        },
        durationMs: 1,
        paramsPath: '',
        resultPath: '',
        bootstrapPath: '',
        heartbeatPath: '',
      };
    },
    pdfInspector: async () => ({
      pageCount: 3,
      pagesText: [
        h.pair.blocks.slice(0, 7).map((b) => b.text).join('\n'),
        h.pair.blocks.slice(7, 14).map((b) => b.text).join('\n'),
        h.pair.blocks.slice(14).map((b) => b.text).join('\n'),
      ],
      extractionMethod: 'custom-test-inspector',
    }),
  });
  assert.equal(customInspectorRes.extractorTrust, 'custom-pdf-inspector');
  assert.equal(customInspectorRes.pdfTextStatus, 'PDF_TEXT_UNVERIFIED');
  assert.equal(customInspectorRes.pdfInspection?.extractionMethod, 'custom-test-inspector');
  assert.equal(customInspectorRes.pdfInspection?.orderedCoveragePassed, true);
  assert.equal(customInspectorRes.pdfInspection?.textCoverageVerified, false);
  assert.throws(
    () => assertLivePdfQualificationAcceptance(customInspectorRes, expectedParagraphs),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_QUALIFICATION_UNVERIFIED',
  );

  // Durable job succeeded, host lock cleanly released, replay refused
  const freshJobs = new NativeJobStore(h.jobStoreRoot);
  await freshJobs.load();
  assert.equal((await freshJobs.get(job.jobId))?.state, 'succeeded');
  assert.equal(existsSync(h.lockPath), false, 'host lock must be released on success');

  const replayDispatches: string[] = [];
  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', h.docxPath,
          '--composed-idml', h.composedIdmlPath,
          '--overflow-layout', h.overflowLayoutPath,
          '--story', h.targetStory.storyId,
          '--run-id', 'r13-happy-replay',
          '--job-id', job.jobId,
          '--data-root', h.dataRoot,
        ],
        {
          workspaceRoot: h.workspaceRoot,
          approval: signingApproval,
          admissionClaim: { ...claimBinding, outputScope: path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', 'r13-happy-replay') },
          semanticContext: h.semanticContext,
          runner: async (input) => {
            replayDispatches.push(input.stepName);
            return h.host.runDispatch(input);
          },
          printStdout: false,
        },
      ),
    /ONAY_GEREKLI|ERR_DURABLE_JOB_NOT_ADMITTED|NATIVE_JOB_REPLAY_REFUSED/,
  );
  assert.equal(replayDispatches.length, 0);
});

for (const oversetStage of ['pre-save', 'post-reopen'] as const) {
  test(`R13 M5 Adversarial: native overset (${oversetStage}) fails closed with NATIVE_OVERSET_DETECTED, preserves recovery barrier & lock, and refuses replay`, async (t) => {
    const h = await setupR13QualificationHarness(t, {
      faults: { oversetStage },
    });
    const runId = `r13-overset-${oversetStage}`;
    const outputScope = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', runId);
    const { job, claimBinding, signingApproval } = await h.admitViaHttp(`op-overset-${oversetStage}`, `idem-overset-${oversetStage}`, outputScope);

    const dispatched: string[] = [];
    await assert.rejects(
      () =>
        runNativePublishingCli(
          [
            '--docx', h.docxPath,
            '--composed-idml', h.composedIdmlPath,
            '--overflow-layout', h.overflowLayoutPath,
            '--story', h.targetStory.storyId,
            '--run-id', runId,
            '--job-id', job.jobId,
            '--data-root', h.dataRoot,
          ],
          {
            workspaceRoot: h.workspaceRoot,
            approval: signingApproval,
            admissionClaim: claimBinding,
            semanticContext: h.semanticContext,
            runner: async (input) => {
              dispatched.push(input.stepName);
              return h.host.runDispatch(input);
            },
            printStdout: false,
          },
        ),
      /NATIVE_OVERSET_DETECTED/,
    );

    if (oversetStage === 'pre-save') {
      assert.equal(dispatched.includes('save-indd-derivative'), false);
    } else {
      assert.equal(dispatched.includes('03-inspect-composed-pre-save'), true);
      assert.equal(dispatched.includes('reopen-indd-derivative'), true);
      assert.equal(dispatched.includes('export-pdf-proof'), false);
    }

    assert.equal(existsSync(h.lockPath), true, 'host lock must remain preserved on post-dispatch recovery barrier');
    const recovery = new DurableRecoveryStore(h.workspaceRoot);
    const rec = await recovery.getJobRecord(job.jobId);
    assert.equal(rec?.state, 'UNKNOWN_RECOVERY_BARRIER');

    const freshJobs = new NativeJobStore(h.jobStoreRoot);
    await freshJobs.load();
    assert.equal((await freshJobs.get(job.jobId))?.state, 'unknown-outcome');

    // Replay / auto-retry must be refused with zero dispatches
    const replayDispatches: string[] = [];
    await assert.rejects(
      () =>
        runNativePublishingCli(
          [
            '--docx', h.docxPath,
            '--composed-idml', h.composedIdmlPath,
            '--story', h.targetStory.storyId,
            '--run-id', runId,
            '--job-id', job.jobId,
            '--data-root', h.dataRoot,
          ],
          {
            workspaceRoot: h.workspaceRoot,
            approval: signingApproval,
            admissionClaim: claimBinding,
            semanticContext: h.semanticContext,
            runner: async (input) => {
              replayDispatches.push(input.stepName);
              return h.host.runDispatch(input);
            },
            printStdout: false,
          },
        ),
      /ERR_DURABLE_JOB_NOT_ADMITTED|NATIVE_JOB_REPLAY_REFUSED/,
    );
    assert.equal(replayDispatches.length, 0);
  });
}

test('R13 M5 Adversarial: missing font fails closed with NATIVE_MISSING_FONTS', async (t) => {
  const h = await setupR13QualificationHarness(t, {
    faults: { missingFonts: ['Georgia'] },
  });
  const runId = 'r13-missing-font';
  const outputScope = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', runId);
  const { job, claimBinding, signingApproval } = await h.admitViaHttp('op-font', 'idem-font', outputScope);

  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', h.docxPath,
          '--composed-idml', h.composedIdmlPath,
          '--story', h.targetStory.storyId,
          '--run-id', runId,
          '--job-id', job.jobId,
          '--data-root', h.dataRoot,
        ],
        {
          workspaceRoot: h.workspaceRoot,
          approval: signingApproval,
          admissionClaim: claimBinding,
          semanticContext: h.semanticContext,
          runner: h.host.runDispatch,
          printStdout: false,
        },
      ),
    /NATIVE_MISSING_FONTS/,
  );
  assert.equal(existsSync(h.lockPath), true);
});

test('R13 M5 Adversarial: story text drift (pre-dispatch METIN_UYUSMAZLIGI + native VM text drift) fails closed', async (t) => {
  const pair = await buildTurkishMultiPageSyntheticPair({ planRevision: 2 });

  // 1. Direct verification catches single-character Turkish diacritic drift with METIN_UYUSMAZLIGI
  const mutatedContents = pair.blocks.map((b) => b.text).join('\r').replace('İstanbul', 'Istanbul');
  assert.throws(
    () =>
      verifyNativeStoryTextFidelity({
        expectedBlocks: pair.blocks,
        nativeStoryContents: mutatedContents,
      }),
    (err: unknown) => err instanceof DocxPlacementError && err.code === 'METIN_UYUSMAZLIGI',
  );

  // 2. Pre-dispatch gate catches IDML-vs-DOCX text mismatch with METIN_UYUSMAZLIGI and 0 host dispatches
  const zip = await JSZip.loadAsync(pair.composedIdmlBuffer);
  const storyXml = await zip.file('Stories/Story_u201.xml')!.async('string');
  zip.file('Stories/Story_u201.xml', storyXml.replace('İstanbul', 'Istanbul'));
  const driftedIdml = await zip.generateAsync({
    type: 'nodebuffer',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
  });

  const hPre = await setupR13QualificationHarness(t, { composedIdmlOverride: driftedIdml });
  const preRunId = 'r13-drift-predispatch';
  const preScope = path.join(hPre.workspaceRoot, '.local', 'artifacts', 'publishing', preRunId);
  const preAdm = await hPre.admitViaHttp('op-drift-pre', 'idem-drift-pre', preScope);
  const preDispatches: string[] = [];

  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', hPre.docxPath,
          '--composed-idml', hPre.composedIdmlPath,
          '--story', hPre.targetStory.storyId,
          '--run-id', preRunId,
          '--job-id', preAdm.job.jobId,
          '--data-root', hPre.dataRoot,
        ],
        {
          workspaceRoot: hPre.workspaceRoot,
          approval: preAdm.signingApproval,
          admissionClaim: preAdm.claimBinding,
          semanticContext: hPre.semanticContext,
          runner: async (input) => {
            preDispatches.push(input.stepName);
            return hPre.host.runDispatch(input);
          },
          printStdout: false,
        },
      ),
    (err: unknown) => err instanceof DocxPlacementError && err.code === 'METIN_UYUSMAZLIGI',
  );
  assert.equal(preDispatches.length, 0);

  // 3. Native VM runtime text mutation fails closed post-dispatch
  const hVm = await setupR13QualificationHarness(t, {
    faults: { storyTextMutation: { stage: 'pre-save', append: ' UNEXPECTED_DRIFT' } },
  });
  const vmRunId = 'r13-drift-vm';
  const vmScope = path.join(hVm.workspaceRoot, '.local', 'artifacts', 'publishing', vmRunId);
  const vmAdm = await hVm.admitViaHttp('op-drift-vm', 'idem-drift-vm', vmScope);
  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', hVm.docxPath,
          '--composed-idml', hVm.composedIdmlPath,
          '--story', hVm.targetStory.storyId,
          '--run-id', vmRunId,
          '--job-id', vmAdm.job.jobId,
          '--data-root', hVm.dataRoot,
        ],
        {
          workspaceRoot: hVm.workspaceRoot,
          approval: vmAdm.signingApproval,
          admissionClaim: vmAdm.claimBinding,
          semanticContext: hVm.semanticContext,
          runner: hVm.host.runDispatch,
          printStdout: false,
        },
      ),
    (err: unknown) =>
      err instanceof ComposedIdmlVerificationError && err.code === 'NATIVE_STORY_IDENTITY_MISMATCH',
  );
});

for (const [label, fault] of [
  ['broken frame chain', { breakFrameChain: { stage: 'pre-save' as const, frameIndex: 0 } }],
  ['frame bounds drift', { frameBoundsDrift: { stage: 'pre-save' as const, frameIndex: 1, deltaPt: 6 } }],
] as const) {
  test(`R13 M5 Adversarial: ${label} fails closed with NATIVE_STORY_IDENTITY_MISMATCH`, async (t) => {
    const h = await setupR13QualificationHarness(t, { faults: fault });
    const runId = `r13-${label.replace(/\s+/g, '-')}`;
    const outputScope = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', runId);
    const { job, claimBinding, signingApproval } = await h.admitViaHttp(`op-${runId}`, `idem-${runId}`, outputScope);

    await assert.rejects(
      () =>
        runNativePublishingCli(
          [
            '--docx', h.docxPath,
            '--composed-idml', h.composedIdmlPath,
            '--overflow-layout', h.overflowLayoutPath,
            '--story', h.targetStory.storyId,
            '--run-id', runId,
            '--job-id', job.jobId,
            '--data-root', h.dataRoot,
          ],
          {
            workspaceRoot: h.workspaceRoot,
            approval: signingApproval,
            admissionClaim: claimBinding,
            semanticContext: h.semanticContext,
            runner: h.host.runDispatch,
            printStdout: false,
          },
        ),
      (err: unknown) =>
        err instanceof ComposedIdmlVerificationError && err.code === 'NATIVE_STORY_IDENTITY_MISMATCH',
    );
  });
}

test('R13 M5 Adversarial: PDF < 2 pages (PDF_INSUFFICIENT_PAGES) and missing PDF paragraph (PDF_TEXT_COVERAGE_FAILED) fail closed', async (t) => {
  const popplerInstalled = await hasSystemPoppler();
  const ciInspector = popplerInstalled ? undefined : createCiPopplerEquivalentInspector();

  // 1. < 2 pages
  const h1 = await setupR13QualificationHarness(t, { faults: { pdfPageCountOverride: 1 } });
  const run1 = 'r13-pdf-1page';
  const scope1 = path.join(h1.workspaceRoot, '.local', 'artifacts', 'publishing', run1);
  const adm1 = await h1.admitViaHttp('op-pdf1', 'idem-pdf1', scope1);
  if (popplerInstalled) {
    await assert.rejects(
      () =>
        runNativePublishingCli(
          [
            '--docx', h1.docxPath,
            '--composed-idml', h1.composedIdmlPath,
            '--story', h1.targetStory.storyId,
            '--run-id', run1,
            '--job-id', adm1.job.jobId,
            '--data-root', h1.dataRoot,
          ],
          {
            workspaceRoot: h1.workspaceRoot,
            approval: adm1.signingApproval,
            admissionClaim: adm1.claimBinding,
            semanticContext: h1.semanticContext,
            runner: h1.host.runDispatch,
            printStdout: false,
          },
        ),
      (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_INSUFFICIENT_PAGES',
    );
  } else {
    const stores1 = await createPipelineStoresHelpers(h1);
    await assert.rejects(
      () =>
        executeNativePublishingPipeline({
          jobId: adm1.job.jobId,
          docxPath: h1.docxPath,
          composedIdmlPath: h1.composedIdmlPath,
          targetStoryId: h1.targetStory.storyId,
          semanticContext: h1.semanticContext,
          expectedVersion: h1.confirmedPlan.version,
          currentPlanVersion: h1.confirmedPlan.version,
          approvedOperationId: adm1.signingApproval.operationId,
          approval: adm1.signingApproval,
          admissionClaim: adm1.claimBinding,
          options: {
            workspaceRoot: h1.workspaceRoot,
            runId: run1,
            runner: h1.host.runDispatch,
            admissionClaimVerifier: verifySyntheticNativeClaim,
            jobLifecycleHooks: stores1.jobLifecycleHooks,
            composedVerificationMode: 'synthetic-harness',
            pdfInspector: ciInspector,
          },
        }),
      (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_INSUFFICIENT_PAGES',
    );
  }

  // 2. Missing paragraph in PDF text coverage
  const h2 = await setupR13QualificationHarness(t, { faults: { omitPdfParagraphIndices: [10] } });
  const run2 = 'r13-pdf-missing-para';
  const scope2 = path.join(h2.workspaceRoot, '.local', 'artifacts', 'publishing', run2);
  const adm2 = await h2.admitViaHttp('op-pdf2', 'idem-pdf2', scope2);
  if (popplerInstalled) {
    await assert.rejects(
      () =>
        runNativePublishingCli(
          [
            '--docx', h2.docxPath,
            '--composed-idml', h2.composedIdmlPath,
            '--story', h2.targetStory.storyId,
            '--run-id', run2,
            '--job-id', adm2.job.jobId,
            '--data-root', h2.dataRoot,
          ],
          {
            workspaceRoot: h2.workspaceRoot,
            approval: adm2.signingApproval,
            admissionClaim: adm2.claimBinding,
            semanticContext: h2.semanticContext,
            runner: h2.host.runDispatch,
            printStdout: false,
          },
        ),
      (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_TEXT_COVERAGE_FAILED',
    );
  } else {
    const stores2 = await createPipelineStoresHelpers(h2);
    await assert.rejects(
      () =>
        executeNativePublishingPipeline({
          jobId: adm2.job.jobId,
          docxPath: h2.docxPath,
          composedIdmlPath: h2.composedIdmlPath,
          targetStoryId: h2.targetStory.storyId,
          semanticContext: h2.semanticContext,
          expectedVersion: h2.confirmedPlan.version,
          currentPlanVersion: h2.confirmedPlan.version,
          approvedOperationId: adm2.signingApproval.operationId,
          approval: adm2.signingApproval,
          admissionClaim: adm2.claimBinding,
          options: {
            workspaceRoot: h2.workspaceRoot,
            runId: run2,
            runner: h2.host.runDispatch,
            admissionClaimVerifier: verifySyntheticNativeClaim,
            jobLifecycleHooks: stores2.jobLifecycleHooks,
            composedVerificationMode: 'synthetic-harness',
            pdfInspector: ciInspector,
          },
        }),
      (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_TEXT_COVERAGE_FAILED',
    );
  }
});

test('R13 M5 Adversarial: Poppler non-zero exit fails closed with PDF_INSPECTION_FAILED (no silent regex fallback)', async (t) => {
  const popplerInstalled = await hasSystemPoppler();
  // 1. Corrupt PDF via pipeline (triggers real Poppler non-zero exit when installed, or PDF_EXTRACTOR_UNAVAILABLE when absent)
  const h = await setupR13QualificationHarness(t, {
    faults: { corruptPdfBytes: 'NOT-A-VALID-PDF-HEADER-AND-CORRUPT' },
  });
  const runId = 'r13-poppler-fail';
  const scope = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', runId);
  const adm = await h.admitViaHttp('op-poppler', 'idem-poppler', scope);
  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', h.docxPath,
          '--composed-idml', h.composedIdmlPath,
          '--story', h.targetStory.storyId,
          '--run-id', runId,
          '--job-id', adm.job.jobId,
          '--data-root', h.dataRoot,
        ],
        {
          workspaceRoot: h.workspaceRoot,
          approval: adm.signingApproval,
          admissionClaim: adm.claimBinding,
          semanticContext: h.semanticContext,
          runner: h.host.runDispatch,
          printStdout: false,
        },
      ),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === (popplerInstalled ? 'PDF_INSPECTION_FAILED' : 'PDF_EXTRACTOR_UNAVAILABLE'),
  );

  // 2. Even on a valid %PDF-1.4 file, if Poppler binary exists and exits non-zero, MUST fail closed (never fall back to pure-Node)
  const binDir = path.join(h.root, 'fake-poppler-bin');
  await mkdir(binDir, { recursive: true });
  const failingScript = '#!/bin/sh\necho "simulated poppler error" >&2\nexit 2\n';
  for (const toolName of ['pdfinfo', 'pdftotext']) {
    const toolPath = path.join(binDir, toolName);
    await writeFile(toolPath, failingScript, 'utf8');
    await chmod(toolPath, 0o755);
  }
  const validLookingPdf = path.join(h.root, 'valid-looking.pdf');
  await writeFile(
    validLookingPdf,
    '%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n2 0 obj\n<< /Type /Page >>\nendobj\n%%EOF',
    'utf8',
  );
  await assert.rejects(
    () => inspectExportedPdfFile(validLookingPdf, { searchDirs: [binDir] }),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_INSPECTION_FAILED',
  );
});

test('R13 M5 Adversarial: pre-dispatch rejections (IDML SHA mismatch, targetStoryId=auto, conflicting inputs) create 0 .local dirs and 0 dispatches', async (t) => {
  const h = await setupR13QualificationHarness(t);
  const dispatches: string[] = [];
  const spyRunner: typeof h.host.runDispatch = async (input) => {
    dispatches.push(input.stepName);
    return h.host.runDispatch(input);
  };

  // 1. IDML SHA mismatch with admission claim & approval
  const runMismatch = 'r13-idml-sha-mismatch';
  const scopeMismatch = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', runMismatch);
  const adm1 = await h.admitViaHttp('op-sha-mismatch', 'idem-sha-mismatch', scopeMismatch);
  const otherIdmlPath = path.join(h.root, 'other.idml');
  await writeFile(otherIdmlPath, await buildSyntheticIdmlBuffer('turkish-multipage-base'));

  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', h.docxPath,
          '--composed-idml', otherIdmlPath,
          '--story', h.targetStory.storyId,
          '--run-id', runMismatch,
          '--job-id', adm1.job.jobId,
          '--data-root', h.dataRoot,
        ],
        {
          workspaceRoot: h.workspaceRoot,
          approval: adm1.signingApproval,
          admissionClaim: adm1.claimBinding,
          semanticContext: h.semanticContext,
          runner: spyRunner,
          printStdout: false,
        },
      ),
    /ONAY_GEREKLI|ERR_ADMISSION_CLAIM_MISMATCH|ERR_DURABLE_CLAIM_STATE_INVALID/,
  );

  // 2. targetStoryId === 'auto' rejected pre-dispatch
  await assert.rejects(
    () =>
      executeNativePublishingPipeline({
        jobId: adm1.job.jobId,
        docxPath: h.docxPath,
        composedIdmlPath: h.composedIdmlPath,
        targetStoryId: 'auto',
        semanticContext: h.semanticContext,
        expectedVersion: h.confirmedPlan.version,
        currentPlanVersion: h.confirmedPlan.version,
        approvedOperationId: adm1.signingApproval.operationId,
        approval: adm1.signingApproval,
        admissionClaim: adm1.claimBinding,
        options: {
          workspaceRoot: h.workspaceRoot,
          runId: runMismatch,
          runner: spyRunner,
        },
      }),
    /ERR_EXPLICIT_STORY_REQUIRED/,
  );

  // 3. Conflicting templateInddPath + composedIdmlPath rejected pre-dispatch
  const dummyTemplate = path.join(h.root, 'template.indd');
  await writeFile(dummyTemplate, 'MOCK-TEMPLATE', 'utf8');
  await assert.rejects(
    () =>
      executeNativePublishingPipeline({
        jobId: adm1.job.jobId,
        docxPath: h.docxPath,
        templateInddPath: dummyTemplate,
        composedIdmlPath: h.composedIdmlPath,
        targetStoryId: h.targetStory.storyId,
        semanticContext: h.semanticContext,
        expectedVersion: h.confirmedPlan.version,
        currentPlanVersion: h.confirmedPlan.version,
        approvedOperationId: adm1.signingApproval.operationId,
        approval: adm1.signingApproval,
        admissionClaim: adm1.claimBinding,
        options: {
          workspaceRoot: h.workspaceRoot,
          runId: runMismatch,
          runner: spyRunner,
        },
      }),
    /ERR_CONFLICTING_DOCUMENT_INPUTS/,
  );

  assert.equal(dispatches.length, 0);
  assert.deepEqual(await readdir(h.workspaceRoot), [], 'no .local directory may be created on pre-dispatch rejections');
});

test('R13 M5 Adversarial: post-dispatch unknown-outcome preserves recovery barrier & lock and blocks replay', async (t) => {
  const h = await setupR13QualificationHarness(t);
  const runId = 'r13-unknown-outcome';
  const scope = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', runId);
  const { job, claimBinding, signingApproval } = await h.admitViaHttp('op-unknown', 'idem-unknown', scope);

  const failingRunner: typeof h.host.runDispatch = async (input) => {
    const out = await h.host.runDispatch(input);
    if (input.stepName === '02-open-composed-idml') {
      throw new Error('SIMULATED_POST_DISPATCH_HOST_TIMEOUT');
    }
    return out;
  };

  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', h.docxPath,
          '--composed-idml', h.composedIdmlPath,
          '--overflow-layout', h.overflowLayoutPath,
          '--story', h.targetStory.storyId,
          '--run-id', runId,
          '--job-id', job.jobId,
          '--data-root', h.dataRoot,
        ],
        {
          workspaceRoot: h.workspaceRoot,
          approval: signingApproval,
          admissionClaim: claimBinding,
          semanticContext: h.semanticContext,
          runner: failingRunner,
          printStdout: false,
        },
      ),
    /SIMULATED_POST_DISPATCH_HOST_TIMEOUT/,
  );

  assert.equal(existsSync(h.lockPath), true, 'host lock must remain preserved');
  const recovery = new DurableRecoveryStore(h.workspaceRoot);
  assert.equal((await recovery.getJobRecord(job.jobId))?.state, 'UNKNOWN_RECOVERY_BARRIER');

  const freshJobs = new NativeJobStore(h.jobStoreRoot);
  await freshJobs.load();
  assert.equal((await freshJobs.get(job.jobId))?.state, 'unknown-outcome');

  const replayDispatches: string[] = [];
  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', h.docxPath,
          '--composed-idml', h.composedIdmlPath,
          '--story', h.targetStory.storyId,
          '--run-id', runId,
          '--job-id', job.jobId,
          '--data-root', h.dataRoot,
        ],
        {
          workspaceRoot: h.workspaceRoot,
          approval: signingApproval,
          admissionClaim: claimBinding,
          semanticContext: h.semanticContext,
          runner: async (input) => {
            replayDispatches.push(input.stepName);
            return h.host.runDispatch(input);
          },
          printStdout: false,
        },
      ),
    /ERR_DURABLE_JOB_NOT_ADMITTED|NATIVE_JOB_REPLAY_REFUSED/,
  );
  assert.equal(replayDispatches.length, 0);
});

test('R13 M5 Regression (P3): runNativePublishingCli --composed-idml derives style metrics from Resources/Styles.xml when expectedStyleMetrics is omitted', async (t) => {
  const popplerInstalled = await hasSystemPoppler();
  const pair = await buildTurkishMultiPageSyntheticPair({ planRevision: 2 });
  const zip = await JSZip.loadAsync(pair.composedIdmlBuffer);
  const origStylesXml = await zip.file('Resources/Styles.xml')!.async('string');
  const customStylesXml = origStylesXml
    .replace('Name="Baslik_Ana" PointSize="16"', 'Name="Baslik_Ana" PointSize="18"')
    .replace('<Leading type="unit">20</Leading>', '<Leading type="unit">22</Leading>')
    .replace('Name="Spot_Giris" PointSize="11"', 'Name="Spot_Giris" PointSize="12"')
    .replace('<Leading type="unit">15</Leading>', '<Leading type="unit">16</Leading>');
  assert.notEqual(customStylesXml, origStylesXml);
  zip.file('Resources/Styles.xml', customStylesXml);
  const customStyledIdml = await zip.generateAsync({
    type: 'nodebuffer',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
  });

  const h = await setupR13QualificationHarness(t, { composedIdmlOverride: customStyledIdml });
  const runId = 'r13-p3-dynamic-styles';
  const scope = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', runId);
  const { job, claimBinding, signingApproval } = await h.admitViaHttp('op-p3-styles', 'idem-p3-styles', scope);

  if (popplerInstalled) {
    const result = await runNativePublishingCli(
      [
        '--docx', h.docxPath,
        '--composed-idml', h.composedIdmlPath,
        '--overflow-layout', h.overflowLayoutPath,
        '--story', h.targetStory.storyId,
        '--run-id', runId,
        '--job-id', job.jobId,
        '--data-root', h.dataRoot,
        '--host-identity', PILOT_REQUIRED_INDESIGN_HOST_IDENTITY,
      ],
      {
        workspaceRoot: h.workspaceRoot,
        approval: signingApproval,
        admissionClaim: claimBinding,
        semanticContext: h.semanticContext,
        runner: h.host.runDispatch,
        printStdout: false,
      },
    );
    assert.equal(result.receipt.ok, true);
    assert.equal(result.receipt.composedIdmlQualification?.preSaveTypography.zeroOversetVerified, true);
    assert.equal(result.receipt.composedIdmlQualification?.postReopenTypography.zeroMissingFontsVerified, true);
  } else {
    const stores = await createPipelineStoresHelpers(h);
    const receipt = await executeNativePublishingPipeline({
      jobId: job.jobId,
      docxPath: h.docxPath,
      composedIdmlPath: h.composedIdmlPath,
      overflowLayout: h.pair.overflowLayout,
      targetStoryId: h.targetStory.storyId,
      semanticContext: h.semanticContext,
      expectedVersion: h.confirmedPlan.version,
      currentPlanVersion: h.confirmedPlan.version,
      approvedOperationId: signingApproval.operationId,
      approval: signingApproval,
      admissionClaim: claimBinding,
      options: {
        workspaceRoot: h.workspaceRoot,
        runId,
        runner: h.host.runDispatch,
        admissionClaimVerifier: verifySyntheticNativeClaim,
        jobLifecycleHooks: stores.jobLifecycleHooks,
        composedVerificationMode: 'synthetic-harness',
        pdfInspector: createCiPopplerEquivalentInspector(),
        durableLockOptions: { hostIdentity: PILOT_REQUIRED_INDESIGN_HOST_IDENTITY },
      },
    });
    assert.equal(receipt.ok, true);
    assert.equal(receipt.composedIdmlQualification?.preSaveTypography.zeroOversetVerified, true);
    assert.equal(receipt.composedIdmlQualification?.postReopenTypography.zeroMissingFontsVerified, true);
  }
});

// =============================================================================
// Ruling 14 Adversarial & Qualification Tests (R14-01 .. R14-04)
// =============================================================================

test('R14-01: verifyOrderedPdfTextCoverage & exportNativePdfProof fail closed on reordering, missing, duplication, truncation, unexpected text, ambiguity, and pass cross-page continuation', async (t) => {
  const expected = [
    'Birinci paragraf İstanbul kıyılarından başlar.',
    'İkinci paragraf uzun devam cümlesi olarak sonraki sayfaya geçer.',
    'Üçüncü paragraf kapanış değerlendirmesidir.',
  ];

  // 1. Legitimate cross-page paragraph continuation (paragraph 1 spans pages 0 and 1)
  const crossPage = verifyOrderedPdfTextCoverage({
    pagesText: [
      'Birinci paragraf İstanbul kıyılarından başlar.\nİkinci paragraf uzun devam',
      'cümlesi olarak sonraki sayfaya geçer.\nÜçüncü paragraf kapanış değerlendirmesidir.',
    ],
    expectedTextParagraphs: expected,
  });
  assert.equal(crossPage.normalizationContract, PDF_EXTRACTION_NORMALIZATION_CONTRACT);
  assert.equal(crossPage.matchedParagraphCount, 3);
  assert.deepEqual(crossPage.perBlockPageIndices, [[0], [0, 1], [1]]);
  assert.deepEqual(crossPage.perPageBlockIndices, [[0, 1], [1, 2]]);
  assert.deepEqual(crossPage.missingParagraphIndices, []);
  assert.deepEqual(crossPage.reorderedParagraphIndices, []);
  assert.deepEqual(crossPage.duplicatedParagraphIndices, []);
  assert.deepEqual(crossPage.unexpectedTextSegments, []);
  assert.deepEqual(crossPage.ambiguousMatches, []);

  // 2. Reordered paragraphs -> PDF_TEXT_COVERAGE_FAILED
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: [
          'Birinci paragraf İstanbul kıyılarından başlar.',
          'Üçüncü paragraf kapanış değerlendirmesidir.\nİkinci paragraf uzun devam cümlesi olarak sonraki sayfaya geçer.',
        ],
        expectedTextParagraphs: expected,
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message.includes('reordered=['),
  );

  // 3. Missing paragraph -> PDF_TEXT_COVERAGE_FAILED
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: [
          'Birinci paragraf İstanbul kıyılarından başlar.',
          'Üçüncü paragraf kapanış değerlendirmesidir.',
        ],
        expectedTextParagraphs: expected,
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message.includes('missing=[1]'),
  );

  // 4. Duplicated paragraph -> PDF_TEXT_COVERAGE_FAILED
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: [
          'Birinci paragraf İstanbul kıyılarından başlar.\nİkinci paragraf uzun devam cümlesi olarak sonraki sayfaya geçer.',
          'İkinci paragraf uzun devam cümlesi olarak sonraki sayfaya geçer.\nÜçüncü paragraf kapanış değerlendirmesidir.',
        ],
        expectedTextParagraphs: expected,
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message.includes('duplicated=[1]'),
  );

  // 5. Partially truncated paragraph -> PDF_TEXT_COVERAGE_FAILED
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: [
          'Birinci paragraf İstanbul kıyılarından başlar.',
          'İkinci paragraf uzun devam cümlesi olarak\nÜçüncü paragraf kapanış değerlendirmesidir.',
        ],
        expectedTextParagraphs: expected,
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message.includes('missing=[1]'),
  );

  // 6. Unexpected extra article text -> PDF_TEXT_COVERAGE_FAILED
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: [
          'Birinci paragraf İstanbul kıyılarından başlar.\nSAHTE EK METİN BURADA.',
          'İkinci paragraf uzun devam cümlesi olarak sonraki sayfaya geçer.\nÜçüncü paragraf kapanış değerlendirmesidir.',
        ],
        expectedTextParagraphs: expected,
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message.includes('unexpectedCount=1'),
  );

  // 7. Ambiguous correspondence (multiple candidate alignments with non-whitespace interior gap, or empty expected paragraph)
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: [
          'Başlangıç bloğu. Ara beklenmedik metin. Tekrarlayan blok. Tekrarlayan blok.',
        ],
        expectedTextParagraphs: ['Başlangıç bloğu.', 'Tekrarlayan blok.'],
        rejectUnexpectedText: false,
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message.includes('ambiguousCount=1'),
  );

  // 7b. Gate 2 Challenger regression: short heading appearing legitimately inside a later body paragraph must PASS,
  // while an actual extra duplicate (even with rejectUnexpectedText: false) must STILL fail closed.
  const headingPlusBody = ['Giriş', 'Bu bölümde Giriş kısmındaki iddialar tartışılır.'];
  const legitSubstringCoverage = verifyOrderedPdfTextCoverage({
    pagesText: ['Giriş\nBu bölümde Giriş kısmındaki iddialar tartışılır.'],
    expectedTextParagraphs: headingPlusBody,
  });
  assert.equal(legitSubstringCoverage.matchedParagraphCount, 2);
  assert.deepEqual(legitSubstringCoverage.duplicatedParagraphIndices, []);
  assert.deepEqual(legitSubstringCoverage.unexpectedTextSegments, []);

  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['Giriş\nGiriş\nBu bölümde Giriş kısmındaki iddialar tartışılır.'],
        expectedTextParagraphs: headingPlusBody,
        rejectUnexpectedText: false,
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message.includes('duplicated=[0]'),
  );

  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['Birinci paragraf.'],
        expectedTextParagraphs: ['Birinci paragraf.', '   '],
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message.includes('ambiguousCount=1'),
  );

  // 8. Integration through exportNativePdfProof: rejects unexpected text when rejectUnexpectedText defaults true
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-r14-01-')));
  t.after(async () => rm(root, { recursive: true, force: true }).catch(() => undefined));
  const pdfFile = path.join(root, 'unexpected-text.pdf');
  await assert.rejects(
    () =>
      exportNativePdfProof({
        runDir: root,
        targetDocument: { nativeDocumentId: 101, filePath: path.join(root, 'doc.indd') },
        destinationPdfPath: pdfFile,
        allowedFolder: root,
        jobId: 'job-r14-01-export',
        sourceSha256: 'a'.repeat(64),
        derivativeSha256: 'b'.repeat(64),
        minPageCount: 2,
        expectedTextParagraphs: expected,
        runner: async (input) => {
          await writeFile(String(input.params.destinationPath), '%PDF-1.4\n%stub\n%%EOF', 'utf8');
          return {
            stdout: '',
            resultJson: '{}',
            parsedResult: {
              ok: true,
              operation: 'export-pdf-proof',
              pageCount: 2,
              spreadCount: 2,
              preflightSummary: {
                hasOverset: false,
                oversetStoryIds: [],
                oversetFrameIds: [],
                unmeasurableOversetStoryIds: [],
                unmeasurableOversetFrameIds: [],
                hasMissingFonts: false,
                missingFonts: [],
              },
            },
            durationMs: 1,
            paramsPath: '',
            resultPath: '',
            bootstrapPath: '',
            heartbeatPath: '',
          };
        },
        pdfInspector: async () => ({
          pageCount: 2,
          pagesText: [
            'Birinci paragraf İstanbul kıyılarından başlar.\nİkinci paragraf uzun devam cümlesi olarak sonraki sayfaya geçer.',
            'Üçüncü paragraf kapanış değerlendirmesidir.\nUNEXPECTED_ORPHAN_LEAK',
          ],
          extractionMethod: 'custom-r14-01-test',
        }),
      }),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_TEXT_COVERAGE_FAILED',
  );
});

test('R14-02: pdfTextStatus vs proofClassification distinction and extractorTrust enforcement', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-r14-02-')));
  t.after(async () => rm(root, { recursive: true, force: true }).catch(() => undefined));

  const stubRunner = async (input: { params: Record<string, unknown> }) => {
    await writeFile(String(input.params.destinationPath), '%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n2 0 obj\n<< /Type /Page >>\nendobj\n%%EOF', 'utf8');
    return {
      stdout: '',
      resultJson: '{}',
      parsedResult: {
        ok: true,
        operation: 'export-pdf-proof',
        pageCount: 2,
        spreadCount: 2,
        preflightSummary: {
          hasOverset: false,
          oversetStoryIds: [],
          oversetFrameIds: [],
          unmeasurableOversetStoryIds: [],
          unmeasurableOversetFrameIds: [],
          hasMissingFonts: false,
          missingFonts: [],
        },
      },
      durationMs: 1,
      paramsPath: '',
      resultPath: '',
      bootstrapPath: '',
      heartbeatPath: '',
    };
  };

  // Without expectedTextParagraphs, pdfTextStatus is PDF_TEXT_UNVERIFIED while proofClassification remains native-produced-unreviewed
  const unverifiedTextReceipt = await exportNativePdfProof({
    runDir: root,
    targetDocument: { nativeDocumentId: 102, filePath: path.join(root, 'doc.indd') },
    destinationPdfPath: path.join(root, 'min-pages-only.pdf'),
    allowedFolder: root,
    jobId: 'job-r14-02-unverified-text',
    sourceSha256: 'c'.repeat(64),
    derivativeSha256: 'd'.repeat(64),
    minPageCount: 2,
    runner: stubRunner,
    pdfInspector: async () => ({
      pageCount: 2,
      pagesText: ['Sayfa 1', 'Sayfa 2'],
      extractionMethod: 'custom-pages-only',
    }),
  });
  assert.equal(unverifiedTextReceipt.proofClassification, 'native-produced-unreviewed');
  assert.equal(unverifiedTextReceipt.pdfTextStatus, 'PDF_TEXT_UNVERIFIED');
  assert.equal(unverifiedTextReceipt.extractorTrust, 'custom-pdf-inspector');
  assert.equal(unverifiedTextReceipt.pdfInspection?.textCoverageVerified, false);
});

test('R14-03: pre-dispatch COMPOSED_IDML_STYLE_METRICS_UNAVAILABLE and pre-save/post-reopen NATIVE_TYPOGRAPHY_MISMATCH fail closed', async (t) => {
  // 1. Pre-dispatch fails closed when Styles.xml lacks numeric leading/pointSize for an expected block style
  const pair = await buildTurkishMultiPageSyntheticPair({ planRevision: 2 });
  const zip = await JSZip.loadAsync(pair.composedIdmlBuffer);
  const origStyles = await zip.file('Resources/Styles.xml')!.async('string');
  const noLeadingStyles = origStyles.replace('<Leading type="unit">20</Leading>', '<Leading type="enumeration">Auto</Leading>');
  assert.notEqual(noLeadingStyles, origStyles);
  zip.file('Resources/Styles.xml', noLeadingStyles);
  const badStylesIdml = await zip.generateAsync({
    type: 'nodebuffer',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
  });

  const hPre = await setupR13QualificationHarness(t, { composedIdmlOverride: badStylesIdml });
  const preRun = 'r14-03-missing-style-metrics';
  const preScope = path.join(hPre.workspaceRoot, '.local', 'artifacts', 'publishing', preRun);
  const preAdm = await hPre.admitViaHttp('op-r14-03-pre', 'idem-r14-03-pre', preScope);
  const preDispatches: string[] = [];
  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', hPre.docxPath,
          '--composed-idml', hPre.composedIdmlPath,
          '--story', hPre.targetStory.storyId,
          '--run-id', preRun,
          '--job-id', preAdm.job.jobId,
          '--data-root', hPre.dataRoot,
        ],
        {
          workspaceRoot: hPre.workspaceRoot,
          approval: preAdm.signingApproval,
          admissionClaim: preAdm.claimBinding,
          semanticContext: hPre.semanticContext,
          runner: async (input) => {
            preDispatches.push(input.stepName);
            return hPre.host.runDispatch(input);
          },
          printStdout: false,
        },
      ),
    /COMPOSED_IDML_STYLE_METRICS_UNAVAILABLE/,
  );
  assert.equal(preDispatches.length, 0);

  // 2. Native typography faults at BOTH pre-save and post-reopen fail closed with NATIVE_TYPOGRAPHY_MISMATCH
  const faultSpecs: Array<{ label: string; patch: MockExtendScriptFaultInjection }> = [
    { label: 'null styleName', patch: { nullParagraphStyleIndex: 0 } },
    { label: 'null pointSize', patch: { nullPointSizeIndex: 1 } },
    { label: 'null leading', patch: { nullLeadingIndex: 5 } },
    { label: 'altered pointSize', patch: { alteredPointSize: { index: 5, pointSize: 9.0 } } },
  ];

  for (const stage of ['pre-save', 'post-reopen'] as const) {
    for (const spec of faultSpecs) {
      const h = await setupR13QualificationHarness(t, {
        faults: { faultStage: stage, ...spec.patch },
      });
      const slug = spec.label.replace(/\s+/g, '-');
      const runId = `r14-03-${stage}-${slug}`;
      const scope = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', runId);
      const adm = await h.admitViaHttp(`op-${runId}`, `idem-${runId}`, scope);
      const steps: string[] = [];

      await assert.rejects(
        () =>
          runNativePublishingCli(
            [
              '--docx', h.docxPath,
              '--composed-idml', h.composedIdmlPath,
              '--overflow-layout', h.overflowLayoutPath,
              '--story', h.targetStory.storyId,
              '--run-id', runId,
              '--job-id', adm.job.jobId,
              '--data-root', h.dataRoot,
            ],
            {
              workspaceRoot: h.workspaceRoot,
              approval: adm.signingApproval,
              admissionClaim: adm.claimBinding,
              semanticContext: h.semanticContext,
              runner: async (input) => {
                steps.push(input.stepName);
                return h.host.runDispatch(input);
              },
              printStdout: false,
            },
          ),
        (err: unknown) =>
          err instanceof ComposedIdmlVerificationError && err.code === 'NATIVE_TYPOGRAPHY_MISMATCH',
        `Expected NATIVE_TYPOGRAPHY_MISMATCH for ${spec.label} at ${stage}`,
      );

      if (stage === 'pre-save') {
        assert.equal(steps.includes('save-indd-derivative'), false);
      } else {
        assert.equal(steps.includes('03-inspect-composed-pre-save'), true);
        assert.equal(steps.includes('reopen-indd-derivative'), true);
        assert.equal(steps.includes('export-pdf-proof'), false);
      }
      assert.equal(existsSync(h.lockPath), true);
    }
  }
});

test('R14-04: unmeasurable story/frame overset, containerFrameOrderMismatch, and PDF_OVERSET_UNMEASURABLE fail closed', async (t) => {
  // 1. Non-boolean story.overset -> NATIVE_OVERSET_MEASUREMENT_UNAVAILABLE
  const hStory = await setupR13QualificationHarness(t, {
    faults: { faultStage: 'pre-save', nonBooleanStoryOverset: true },
  });
  const scope1 = path.join(hStory.workspaceRoot, '.local', 'artifacts', 'publishing', 'r14-04-null-story-overset');
  const adm1 = await hStory.admitViaHttp('op-r14-04-story', 'idem-r14-04-story', scope1);
  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', hStory.docxPath,
          '--composed-idml', hStory.composedIdmlPath,
          '--story', hStory.targetStory.storyId,
          '--run-id', 'r14-04-null-story-overset',
          '--job-id', adm1.job.jobId,
          '--data-root', hStory.dataRoot,
        ],
        {
          workspaceRoot: hStory.workspaceRoot,
          approval: adm1.signingApproval,
          admissionClaim: adm1.claimBinding,
          semanticContext: hStory.semanticContext,
          runner: hStory.host.runDispatch,
          printStdout: false,
        },
      ),
    (err: unknown) =>
      err instanceof ComposedIdmlVerificationError && err.code === 'NATIVE_OVERSET_MEASUREMENT_UNAVAILABLE',
  );
  assert.equal(existsSync(hStory.lockPath), true);

  // 2. Non-boolean frame.overset -> NATIVE_OVERSET_MEASUREMENT_UNAVAILABLE
  const hFrame = await setupR13QualificationHarness(t, {
    faults: { faultStage: 'post-reopen', nonBooleanFrameOversetIndex: 1 },
  });
  const scope2 = path.join(hFrame.workspaceRoot, '.local', 'artifacts', 'publishing', 'r14-04-null-frame-overset');
  const adm2 = await hFrame.admitViaHttp('op-r14-04-frame', 'idem-r14-04-frame', scope2);
  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', hFrame.docxPath,
          '--composed-idml', hFrame.composedIdmlPath,
          '--story', hFrame.targetStory.storyId,
          '--run-id', 'r14-04-null-frame-overset',
          '--job-id', adm2.job.jobId,
          '--data-root', hFrame.dataRoot,
        ],
        {
          workspaceRoot: hFrame.workspaceRoot,
          approval: adm2.signingApproval,
          admissionClaim: adm2.claimBinding,
          semanticContext: hFrame.semanticContext,
          runner: hFrame.host.runDispatch,
          printStdout: false,
        },
      ),
    (err: unknown) =>
      err instanceof ComposedIdmlVerificationError && err.code === 'NATIVE_OVERSET_MEASUREMENT_UNAVAILABLE',
  );
  assert.equal(existsSync(hFrame.lockPath), true);

  // 3. story.containerFrameIds order mismatch vs linked frame chain -> NATIVE_STORY_IDENTITY_MISMATCH
  const hOrder = await setupR13QualificationHarness(t, {
    faults: { faultStage: 'pre-save', containerFrameOrderMismatch: true },
  });
  const scope3 = path.join(hOrder.workspaceRoot, '.local', 'artifacts', 'publishing', 'r14-04-container-order');
  const adm3 = await hOrder.admitViaHttp('op-r14-04-order', 'idem-r14-04-order', scope3);
  await assert.rejects(
    () =>
      runNativePublishingCli(
        [
          '--docx', hOrder.docxPath,
          '--composed-idml', hOrder.composedIdmlPath,
          '--story', hOrder.targetStory.storyId,
          '--run-id', 'r14-04-container-order',
          '--job-id', adm3.job.jobId,
          '--data-root', hOrder.dataRoot,
        ],
        {
          workspaceRoot: hOrder.workspaceRoot,
          approval: adm3.signingApproval,
          admissionClaim: adm3.claimBinding,
          semanticContext: hOrder.semanticContext,
          runner: hOrder.host.runDispatch,
          printStdout: false,
        },
      ),
    (err: unknown) =>
      err instanceof ComposedIdmlVerificationError && err.code === 'NATIVE_STORY_IDENTITY_MISMATCH',
  );

  // 4. Non-boolean Story.overflows / TextFrame.overflows during export-pdf-proof (real JSX in node:vm) -> PDF_OVERSET_UNMEASURABLE
  for (const kind of ['story', 'frame'] as const) {
    const host = createMockExtendScriptHost();
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), `fw-r14-04-pdf-${kind}-`)));
    t.after(async () => {
      host.cleanup();
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    });

    const doc = host.app.documents.add();
    doc.save({ fsName: path.join(tmpDir, 'unmeasurable.indd') });
    if (kind === 'story') {
      doc.stories.item(0).overflows = undefined;
    } else {
      doc.textFrames.item(0).overflows = undefined;
    }

    await assert.rejects(
      () =>
        exportNativePdfProof({
          runDir: tmpDir,
          targetDocument: { nativeDocumentId: doc.id, filePath: doc.fullName.fsName },
          destinationPdfPath: path.join(tmpDir, 'out.pdf'),
          allowedFolder: tmpDir,
          jobId: `job-r14-04-pdf-${kind}`,
          sourceSha256: 'e'.repeat(64),
          derivativeSha256: 'f'.repeat(64),
          runner: host.runDispatch,
        }),
      (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_OVERSET_UNMEASURABLE',
    );
  }
});

// =============================================================================
// Ruling 15 Final PDF Evidence Trust Boundary Tests (Cases 1 .. 5)
// =============================================================================

test('R15 Case 1: forged custom inspector or untrusted popplerSearchDirs claiming Poppler identity is rejected for live qualification', async (t) => {
  const h = await setupR13QualificationHarness(t);
  const expectedParagraphs = h.pair.blocks.map((b) => b.text);
  const forgedPopplerInspector: PdfFileInspector = async () => ({
    pageCount: 3,
    pagesText: [
      expectedParagraphs.slice(0, 7).join('\n'),
      expectedParagraphs.slice(7, 14).join('\n'),
      expectedParagraphs.slice(14).join('\n'),
    ],
    extractionMethod: 'poppler-pdfinfo-pdftotext',
  });

  // 1a. Default 'live-qualification' in executeNativePublishingPipeline rejects forged pdfInspector pre-dispatch (0 dispatches, 0 .local dirs)
  const runId = 'r15-case1-forged-live';
  const scope = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', runId);
  const adm = await h.admitViaHttp('op-r15-case1', 'idem-r15-case1', scope);
  const stores = await createPipelineStoresHelpers(h);
  const liveDispatches: string[] = [];

  await assert.rejects(
    () =>
      executeNativePublishingPipeline({
        jobId: adm.job.jobId,
        docxPath: h.docxPath,
        composedIdmlPath: h.composedIdmlPath,
        overflowLayout: h.pair.overflowLayout,
        targetStoryId: h.targetStory.storyId,
        semanticContext: h.semanticContext,
        expectedVersion: h.confirmedPlan.version,
        currentPlanVersion: h.confirmedPlan.version,
        approvedOperationId: adm.signingApproval.operationId,
        approval: adm.signingApproval,
        admissionClaim: adm.claimBinding,
        options: {
          workspaceRoot: h.workspaceRoot,
          runId,
          runner: async (input) => {
            liveDispatches.push(input.stepName);
            return h.host.runDispatch(input);
          },
          admissionClaimVerifier: verifySyntheticNativeClaim,
          jobLifecycleHooks: stores.jobLifecycleHooks,
          pdfInspector: forgedPopplerInspector,
        },
      }),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_INSPECTOR_INJECTION_FORBIDDEN',
  );
  assert.equal(liveDispatches.length, 0);
  assert.deepEqual(await readdir(h.workspaceRoot), [], 'zero .local directories created when forged inspector rejected pre-dispatch');

  // 1b. exportNativePdfProof({ prohibitCustomInspector: true }) rejects forged pdfInspector pre-dispatch (0 runner dispatches)
  const tmpRunDir = path.join(h.root, 'r15-case1-pdf');
  await mkdir(tmpRunDir, { recursive: true, mode: 0o700 });
  let runnerCalls = 0;
  const stubPdfRunner = async (input: { params: Record<string, unknown> }) => {
    runnerCalls += 1;
    await writeFile(
      String(input.params.destinationPath),
      '%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n2 0 obj\n<< /Type /Page >>\nendobj\n3 0 obj\n<< /Type /Page >>\nendobj\n%%EOF',
      'utf8',
    );
    return {
      stdout: '',
      resultJson: '{}',
      parsedResult: {
        ok: true,
        operation: 'export-pdf-proof',
        pageCount: 3,
        spreadCount: 3,
        preflightSummary: {
          hasOverset: false,
          oversetStoryIds: [],
          oversetFrameIds: [],
          unmeasurableOversetStoryIds: [],
          unmeasurableOversetFrameIds: [],
          hasMissingFonts: false,
          missingFonts: [],
        },
      },
      durationMs: 1,
      paramsPath: '',
      resultPath: '',
      bootstrapPath: '',
      heartbeatPath: '',
    };
  };

  await assert.rejects(
    () =>
      exportNativePdfProof({
        runDir: tmpRunDir,
        targetDocument: { nativeDocumentId: 301, filePath: path.join(tmpRunDir, 'doc.indd') },
        destinationPdfPath: path.join(tmpRunDir, 'forged-prohibited.pdf'),
        allowedFolder: tmpRunDir,
        jobId: 'job-r15-case1-prohibited',
        sourceSha256: 'a'.repeat(64),
        derivativeSha256: 'b'.repeat(64),
        prohibitCustomInspector: true,
        minPageCount: 2,
        expectedTextParagraphs: expectedParagraphs,
        pdfInspector: forgedPopplerInspector,
        runner: stubPdfRunner,
      }),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_INSPECTOR_INJECTION_FORBIDDEN',
  );
  assert.equal(runnerCalls, 0);

  // 1c. Same forged pdfInspector with prohibitCustomInspector: false NEVER gets 'full-capability-poppler' or 'PDF_TEXT_VERIFIED'
  const unverifiedForgedReceipt = await exportNativePdfProof({
    runDir: tmpRunDir,
    targetDocument: { nativeDocumentId: 301, filePath: path.join(tmpRunDir, 'doc.indd') },
    destinationPdfPath: path.join(tmpRunDir, 'forged-permitted-nonqual.pdf'),
    allowedFolder: tmpRunDir,
    jobId: 'job-r15-case1-nonqual',
    sourceSha256: 'a'.repeat(64),
    derivativeSha256: 'b'.repeat(64),
    prohibitCustomInspector: false,
    minPageCount: 2,
    expectedTextParagraphs: expectedParagraphs,
    pdfInspector: forgedPopplerInspector,
    runner: stubPdfRunner,
  });
  assert.equal(unverifiedForgedReceipt.extractorTrust, 'custom-pdf-inspector');
  assert.equal(unverifiedForgedReceipt.pdfTextStatus, 'PDF_TEXT_UNVERIFIED');
  assert.equal(unverifiedForgedReceipt.pdfInspection?.extractorTrust, 'custom-pdf-inspector');
  assert.equal(unverifiedForgedReceipt.pdfInspection?.pdfTextStatus, 'PDF_TEXT_UNVERIFIED');
  assert.equal(unverifiedForgedReceipt.pdfInspection?.orderedCoveragePassed, true);
  assert.equal(unverifiedForgedReceipt.pdfInspection?.textCoverageVerified, false);
  assert.throws(
    () => assertLivePdfQualificationAcceptance(unverifiedForgedReceipt, expectedParagraphs),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_QUALIFICATION_UNVERIFIED',
  );

  // 1d. Custom popplerSearchDirs pointing to fake pdfinfo/pdftotext binaries exiting 0 ALSO withholds AUTHENTICATED_POPPLER_BRAND
  const fakeBinDir = path.join(h.root, 'fake-poppler-ok');
  await mkdir(fakeBinDir, { recursive: true, mode: 0o700 });
  const fakePagesTxtPath = path.join(h.root, 'fake-pages.txt');
  await writeFile(
    fakePagesTxtPath,
    [
      expectedParagraphs.slice(0, 7).join('\n'),
      expectedParagraphs.slice(7, 14).join('\n'),
      expectedParagraphs.slice(14).join('\n'),
    ].join('\f'),
    'utf8',
  );
  const fakePdfInfo = path.join(fakeBinDir, 'pdfinfo');
  const fakePdfToText = path.join(fakeBinDir, 'pdftotext');
  await writeFile(fakePdfInfo, '#!/bin/sh\necho "Pages:          3"\nexit 0\n', 'utf8');
  await writeFile(fakePdfToText, `#!/bin/sh\ncat "${fakePagesTxtPath}"\nexit 0\n`, 'utf8');
  await chmod(fakePdfInfo, 0o755);
  await chmod(fakePdfToText, 0o755);

  const untrustedDirReceipt = await exportNativePdfProof({
    runDir: tmpRunDir,
    targetDocument: { nativeDocumentId: 302, filePath: path.join(tmpRunDir, 'doc.indd') },
    destinationPdfPath: path.join(tmpRunDir, 'fake-search-dir.pdf'),
    allowedFolder: tmpRunDir,
    jobId: 'job-r15-case1-fakedir',
    sourceSha256: 'a'.repeat(64),
    derivativeSha256: 'b'.repeat(64),
    prohibitCustomInspector: false,
    popplerSearchDirs: [fakeBinDir],
    minPageCount: 2,
    expectedTextParagraphs: expectedParagraphs,
    runner: stubPdfRunner,
  });
  assert.equal(untrustedDirReceipt.pdfInspection?.extractionMethod, 'poppler-pdfinfo-pdftotext');
  assert.equal(untrustedDirReceipt.extractorTrust, 'custom-pdf-inspector');
  assert.equal(untrustedDirReceipt.pdfTextStatus, 'PDF_TEXT_UNVERIFIED');
  assert.equal(untrustedDirReceipt.pdfInspection?.orderedCoveragePassed, true);
  assert.equal(untrustedDirReceipt.pdfInspection?.textCoverageVerified, false);
  assert.throws(
    () => assertLivePdfQualificationAcceptance(untrustedDirReceipt, expectedParagraphs),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_QUALIFICATION_UNVERIFIED',
  );
});

test('R15 Case 2: diagnostic pure-Node fallback with 20/20 ordered coverage remains PDF_TEXT_UNVERIFIED and rejected by live gate', async (t) => {
  const h = await setupR13QualificationHarness(t);
  const expectedParagraphs = h.pair.blocks.map((b) => b.text);
  const runDir = path.join(h.root, 'r15-case2-diag');
  await mkdir(runDir, { recursive: true, mode: 0o700 });

  // Open composed IDML in VM harness and export a real 3-page Unicode PDF via JSX runtime
  const workingIdml = path.join(runDir, 'working.idml');
  await writeFile(workingIdml, h.pair.composedIdmlBuffer);
  const openRes = await h.host.runDispatch({
    runDir,
    stepName: 'open-idml',
    params: { operation: 'open-target-document', filePath: workingIdml, allowedFolder: runDir, allowUnsaved: true },
  });
  assert.equal(openRes.parsedResult.ok, true);
  const savedIndd = path.join(runDir, 'saved.indd');
  const saveRes = await h.host.runDispatch({
    runDir,
    stepName: 'save-indd',
    params: {
      operation: 'save-indd-derivative',
      expectedNativeDocumentId: openRes.parsedResult.documentId,
      destinationPath: savedIndd,
      allowedFolder: runDir,
      allowUnsaved: true,
    },
  });
  assert.equal(saveRes.parsedResult.ok, true);

  const diagReceipt = await exportNativePdfProof({
    runDir,
    targetDocument: { nativeDocumentId: Number(openRes.parsedResult.documentId), filePath: savedIndd },
    destinationPdfPath: path.join(runDir, 'diag-proof.pdf'),
    allowedFolder: runDir,
    jobId: 'job-r15-case2-diag',
    sourceSha256: h.docxSha256,
    derivativeSha256: 'c'.repeat(64),
    popplerSearchDirs: [],
    allowDiagnosticFallback: true,
    minPageCount: 2,
    expectedTextParagraphs: expectedParagraphs,
    runner: h.host.runDispatch,
  });

  assert.equal(diagReceipt.extractorTrust, 'diagnostic-node-fallback');
  assert.equal(diagReceipt.pdfTextStatus, 'PDF_TEXT_UNVERIFIED');
  assert.equal(diagReceipt.proofClassification, 'native-produced-unreviewed');
  assert.equal(diagReceipt.pdfInspection?.extractorTrust, 'diagnostic-node-fallback');
  assert.equal(diagReceipt.pdfInspection?.pdfTextStatus, 'PDF_TEXT_UNVERIFIED');
  assert.equal(diagReceipt.pdfInspection?.orderedCoveragePassed, true);
  assert.equal(diagReceipt.pdfInspection?.textCoverageVerified, false);
  assert.equal(diagReceipt.pdfInspection?.perBlockPageIndices.length, 20);
  assert.throws(
    () => assertLivePdfQualificationAcceptance(diagReceipt, expectedParagraphs),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_QUALIFICATION_UNVERIFIED',
  );
});

test('R15 Case 3: missing Poppler, disallowed fallback in live-qualification, and failed PDF extraction refuse qualification', async (t) => {
  const h = await setupR13QualificationHarness(t);
  const expectedParagraphs = h.pair.blocks.map((b) => b.text);
  const runDir = path.join(h.root, 'r15-case3');
  await mkdir(runDir, { recursive: true, mode: 0o700 });

  const stubRunner = async (input: { params: Record<string, unknown> }) => {
    await writeFile(
      String(input.params.destinationPath),
      '%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n2 0 obj\n<< /Type /Page >>\nendobj\n%%EOF',
      'utf8',
    );
    return {
      stdout: '',
      resultJson: '{}',
      parsedResult: {
        ok: true,
        operation: 'export-pdf-proof',
        pageCount: 2,
        spreadCount: 2,
        preflightSummary: {
          hasOverset: false,
          oversetStoryIds: [],
          oversetFrameIds: [],
          unmeasurableOversetStoryIds: [],
          unmeasurableOversetFrameIds: [],
          hasMissingFonts: false,
          missingFonts: [],
        },
      },
      durationMs: 1,
      paramsPath: '',
      resultPath: '',
      bootstrapPath: '',
      heartbeatPath: '',
    };
  };

  // 3a. Missing Poppler (popplerSearchDirs: [], deterministic on all OSes) -> PDF_EXTRACTOR_UNAVAILABLE
  await assert.rejects(
    () =>
      exportNativePdfProof({
        runDir,
        targetDocument: { nativeDocumentId: 401, filePath: path.join(runDir, 'doc.indd') },
        destinationPdfPath: path.join(runDir, 'missing-poppler.pdf'),
        allowedFolder: runDir,
        jobId: 'job-r15-case3-missing-poppler',
        sourceSha256: 'a'.repeat(64),
        derivativeSha256: 'b'.repeat(64),
        popplerSearchDirs: [],
        minPageCount: 2,
        expectedTextParagraphs: expectedParagraphs,
        runner: stubRunner,
      }),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_EXTRACTOR_UNAVAILABLE',
  );

  // 3b. executeNativePublishingPipeline with allowDiagnosticFallback: true in default 'live-qualification' fails pre-dispatch (0 dispatches, 0 .local dirs)
  const scope = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', 'r15-case3-fallback-live');
  const adm = await h.admitViaHttp('op-r15-case3', 'idem-r15-case3', scope);
  const stores = await createPipelineStoresHelpers(h);
  const dispatches: string[] = [];

  await assert.rejects(
    () =>
      executeNativePublishingPipeline({
        jobId: adm.job.jobId,
        docxPath: h.docxPath,
        composedIdmlPath: h.composedIdmlPath,
        overflowLayout: h.pair.overflowLayout,
        targetStoryId: h.targetStory.storyId,
        semanticContext: h.semanticContext,
        expectedVersion: h.confirmedPlan.version,
        currentPlanVersion: h.confirmedPlan.version,
        approvedOperationId: adm.signingApproval.operationId,
        approval: adm.signingApproval,
        admissionClaim: adm.claimBinding,
        options: {
          workspaceRoot: h.workspaceRoot,
          runId: 'r15-case3-fallback-live',
          runner: async (input) => {
            dispatches.push(input.stepName);
            return h.host.runDispatch(input);
          },
          admissionClaimVerifier: verifySyntheticNativeClaim,
          jobLifecycleHooks: stores.jobLifecycleHooks,
          allowDiagnosticFallback: true,
        },
      }),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_FALLBACK_DISALLOWED_FOR_QUALIFICATION',
  );
  assert.equal(dispatches.length, 0);
  assert.deepEqual(await readdir(h.workspaceRoot), []);

  // 3c. Corrupt PDF / failing Poppler extraction -> PDF_INSPECTION_FAILED
  const failingPopplerDir = path.join(h.root, 'failing-poppler');
  await mkdir(failingPopplerDir, { recursive: true, mode: 0o700 });
  for (const bin of ['pdfinfo', 'pdftotext']) {
    const p = path.join(failingPopplerDir, bin);
    await writeFile(p, '#!/bin/sh\necho "Syntax Error: corrupt PDF" >&2\nexit 1\n', 'utf8');
    await chmod(p, 0o755);
  }
  await assert.rejects(
    () =>
      exportNativePdfProof({
        runDir,
        targetDocument: { nativeDocumentId: 402, filePath: path.join(runDir, 'doc.indd') },
        destinationPdfPath: path.join(runDir, 'corrupt.pdf'),
        allowedFolder: runDir,
        jobId: 'job-r15-case3-corrupt',
        sourceSha256: 'a'.repeat(64),
        derivativeSha256: 'b'.repeat(64),
        popplerSearchDirs: [failingPopplerDir],
        minPageCount: 2,
        expectedTextParagraphs: expectedParagraphs,
        runner: stubRunner,
      }),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_INSPECTION_FAILED',
  );
});

test('R15 Case 4: real system Poppler-backed extraction accepted for live qualification when available (or refuses fail-closed when absent)', async (t) => {
  const popplerInstalled = await hasSystemPoppler();
  const h = await setupR13QualificationHarness(t);
  const expectedParagraphs = h.pair.blocks.map((b) => b.text);
  const runId = 'r15-case4-real-poppler';
  const scope = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', runId);
  const { job, claimBinding, signingApproval } = await h.admitViaHttp('op-r15-case4', 'idem-r15-case4', scope);

  if (popplerInstalled) {
    const cliRes = await runNativePublishingCli(
      [
        '--docx', h.docxPath,
        '--composed-idml', h.composedIdmlPath,
        '--overflow-layout', h.overflowLayoutPath,
        '--story', h.targetStory.storyId,
        '--run-id', runId,
        '--job-id', job.jobId,
        '--data-root', h.dataRoot,
        '--host-identity', PILOT_REQUIRED_INDESIGN_HOST_IDENTITY,
      ],
      {
        workspaceRoot: h.workspaceRoot,
        approval: signingApproval,
        admissionClaim: claimBinding,
        semanticContext: h.semanticContext,
        runner: h.host.runDispatch,
        printStdout: false,
      },
    );

    const { receipt } = cliRes;
    assert.equal(receipt.pdfProof.classification, 'native-produced-unreviewed');
    assert.equal(receipt.pdfProof.extractorTrust, 'full-capability-poppler');
    assert.equal(receipt.pdfProof.pdfTextStatus, 'PDF_TEXT_VERIFIED');
    assert.equal(receipt.pdfProof.pdfInspection?.extractorTrust, 'full-capability-poppler');
    assert.equal(receipt.pdfProof.pdfInspection?.pdfTextStatus, 'PDF_TEXT_VERIFIED');
    assert.equal(receipt.pdfProof.pdfInspection?.textCoverageVerified, true);
    assert.equal(receipt.pdfProof.pdfInspection?.orderedCoveragePassed, true);
    assert.equal(receipt.composedIdmlQualification?.qualificationEvidenceMode, 'live-poppler-verified');
    assert.equal(receipt.composedIdmlQualification?.liveQualificationAccepted, true);

    // Also verify direct exportNativePdfProof with real system Poppler + assertLivePdfQualificationAcceptance
    const directPdfDir = path.join(h.root, 'r15-case4-direct');
    await mkdir(directPdfDir, { recursive: true, mode: 0o700 });
    const directReceipt = await exportNativePdfProof({
      runDir: directPdfDir,
      targetDocument: { nativeDocumentId: 501, filePath: receipt.derivativeIndd.path },
      destinationPdfPath: path.join(directPdfDir, 'real-poppler-direct.pdf'),
      allowedFolder: directPdfDir,
      jobId: 'job-r15-case4-direct',
      sourceSha256: h.docxSha256,
      derivativeSha256: receipt.derivativeIndd.sha256,
      prohibitCustomInspector: true,
      minPageCount: 2,
      expectedTextParagraphs: expectedParagraphs,
      runner: async (input) => {
        await writeFile(String(input.params.destinationPath), await readFile(receipt.pdfProof.path));
        return {
          stdout: '',
          resultJson: '{}',
          parsedResult: {
            ok: true,
            operation: 'export-pdf-proof',
            pageCount: 3,
            spreadCount: 3,
            preflightSummary: {
              hasOverset: false,
              oversetStoryIds: [],
              oversetFrameIds: [],
              unmeasurableOversetStoryIds: [],
              unmeasurableOversetFrameIds: [],
              hasMissingFonts: false,
              missingFonts: [],
            },
          },
          durationMs: 1,
          paramsPath: '',
          resultPath: '',
          bootstrapPath: '',
          heartbeatPath: '',
        };
      },
    });
    assertLivePdfQualificationAcceptance(directReceipt, expectedParagraphs);
    assert.equal(directReceipt.extractorTrust, 'full-capability-poppler');
    assert.equal(directReceipt.pdfTextStatus, 'PDF_TEXT_VERIFIED');
  } else {
    await assert.rejects(
      () =>
        runNativePublishingCli(
          [
            '--docx', h.docxPath,
            '--composed-idml', h.composedIdmlPath,
            '--overflow-layout', h.overflowLayoutPath,
            '--story', h.targetStory.storyId,
            '--run-id', runId,
            '--job-id', job.jobId,
            '--data-root', h.dataRoot,
            '--host-identity', PILOT_REQUIRED_INDESIGN_HOST_IDENTITY,
          ],
          {
            workspaceRoot: h.workspaceRoot,
            approval: signingApproval,
            admissionClaim: claimBinding,
            semanticContext: h.semanticContext,
            runner: h.host.runDispatch,
            printStdout: false,
          },
        ),
      (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_EXTRACTOR_UNAVAILABLE',
    );
  }
});

test('R15 Case 5: synthetic-harness mode requires mock runner and completes all 12 steps without masquerading as real Poppler qualification', async (t) => {
  const h = await setupR13QualificationHarness(t);
  const expectedParagraphs = h.pair.blocks.map((b) => b.text);
  const runId = 'r15-case5-syn-harness';
  const scope = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', runId);
  const { job, claimBinding, signingApproval } = await h.admitViaHttp('op-r15-case5', 'idem-r15-case5', scope);
  const stores = await createPipelineStoresHelpers(h);

  // 5a. Omitting mock runner in synthetic-harness mode fails pre-dispatch (never invokes live osascript)
  await assert.rejects(
    () =>
      syntheticPipeline({
        jobId: job.jobId,
        docxPath: h.docxPath,
        composedIdmlPath: h.composedIdmlPath,
        overflowLayout: h.pair.overflowLayout,
        targetStoryId: h.targetStory.storyId,
        semanticContext: h.semanticContext,
        expectedVersion: h.confirmedPlan.version,
        currentPlanVersion: h.confirmedPlan.version,
        approvedOperationId: signingApproval.operationId,
        approval: signingApproval,
        admissionClaim: claimBinding,
        options: {
          workspaceRoot: h.workspaceRoot,
          runId,
          runner: undefined,
          composedVerificationMode: 'synthetic-harness',
          admissionClaimVerifier: verifySyntheticNativeClaim,
          jobLifecycleHooks: stores.jobLifecycleHooks,
        },
      }),
    /ERR_SYNTHETIC_NATIVE_TEST_RUNNER_REQUIRED/,
  );
  assert.deepEqual(await readdir(h.workspaceRoot), []);

  // 5b. Run full 12-step VM workflow unconditionally with popplerSearchDirs: [] + allowDiagnosticFallback: true
  const receipt = await executeNativePublishingPipeline({
    jobId: job.jobId,
    docxPath: h.docxPath,
    composedIdmlPath: h.composedIdmlPath,
    overflowLayout: h.pair.overflowLayout,
    targetStoryId: h.targetStory.storyId,
    semanticContext: h.semanticContext,
    expectedVersion: h.confirmedPlan.version,
    currentPlanVersion: h.confirmedPlan.version,
    approvedOperationId: signingApproval.operationId,
    approval: signingApproval,
    admissionClaim: claimBinding,
    options: {
      workspaceRoot: h.workspaceRoot,
      runId,
      runner: h.host.runDispatch,
      composedVerificationMode: 'synthetic-harness',
      popplerSearchDirs: [],
      allowDiagnosticFallback: true,
      admissionClaimVerifier: verifySyntheticNativeClaim,
      jobLifecycleHooks: stores.jobLifecycleHooks,
      durableLockOptions: { hostIdentity: PILOT_REQUIRED_INDESIGN_HOST_IDENTITY },
    },
  });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.composedIdmlQualification?.qualificationEvidenceMode, 'synthetic-harness-non-qualification');
  assert.equal(receipt.composedIdmlQualification?.liveQualificationAccepted, false);
  assert.equal(receipt.pdfProof.classification, 'native-produced-unreviewed');
  assert.equal(receipt.pdfProof.extractorTrust, 'diagnostic-node-fallback');
  assert.notEqual(receipt.pdfProof.extractorTrust, 'full-capability-poppler');
  assert.equal(receipt.pdfProof.pdfTextStatus, 'PDF_TEXT_UNVERIFIED');
  assert.equal(receipt.pdfProof.pdfInspection?.orderedCoveragePassed, true);
  assert.equal(receipt.pdfProof.pdfInspection?.textCoverageVerified, false);
  assert.throws(
    () => assertLivePdfQualificationAcceptance(toNativePdfProofReceipt(receipt), expectedParagraphs),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_QUALIFICATION_UNVERIFIED',
  );

  // 5c. Also verify custom pdfInspector in synthetic-harness mode unconditionally (both macOS & Linux CI)
  const runIdCustom = 'r15-case5-syn-custom-inspector';
  const scopeCustom = path.join(h.workspaceRoot, '.local', 'artifacts', 'publishing', runIdCustom);
  const admCustom = await h.admitViaHttp('op-r15-case5-custom', 'idem-r15-case5-custom', scopeCustom);
  const storesCustom = await createPipelineStoresHelpers(h);
  const customHarnessReceipt = await executeNativePublishingPipeline({
    jobId: admCustom.job.jobId,
    docxPath: h.docxPath,
    composedIdmlPath: h.composedIdmlPath,
    overflowLayout: h.pair.overflowLayout,
    targetStoryId: h.targetStory.storyId,
    semanticContext: h.semanticContext,
    expectedVersion: h.confirmedPlan.version,
    currentPlanVersion: h.confirmedPlan.version,
    approvedOperationId: admCustom.signingApproval.operationId,
    approval: admCustom.signingApproval,
    admissionClaim: admCustom.claimBinding,
    options: {
      workspaceRoot: h.workspaceRoot,
      runId: runIdCustom,
      runner: h.host.runDispatch,
      composedVerificationMode: 'synthetic-harness',
      pdfInspector: createCiPopplerEquivalentInspector(),
      admissionClaimVerifier: verifySyntheticNativeClaim,
      jobLifecycleHooks: storesCustom.jobLifecycleHooks,
      durableLockOptions: { hostIdentity: PILOT_REQUIRED_INDESIGN_HOST_IDENTITY },
    },
  });
  assert.equal(customHarnessReceipt.ok, true);
  assert.equal(customHarnessReceipt.composedIdmlQualification?.qualificationEvidenceMode, 'synthetic-harness-non-qualification');
  assert.equal(customHarnessReceipt.composedIdmlQualification?.liveQualificationAccepted, false);
  assert.equal(customHarnessReceipt.pdfProof.extractorTrust, 'custom-pdf-inspector');
  assert.equal(customHarnessReceipt.pdfProof.pdfTextStatus, 'PDF_TEXT_UNVERIFIED');
  assert.equal(customHarnessReceipt.pdfProof.pdfInspection?.orderedCoveragePassed, true);
  assert.equal(customHarnessReceipt.pdfProof.pdfInspection?.textCoverageVerified, false);
  assert.throws(
    () => assertLivePdfQualificationAcceptance(toNativePdfProofReceipt(customHarnessReceipt), expectedParagraphs),
    (err: unknown) => err instanceof PdfProofExportError && err.code === 'PDF_QUALIFICATION_UNVERIFIED',
  );
});

test('R14-05: verifyOrderedPdfTextCoverage linear-scan scale and semantic equivalence (96-page Turkish document, cross-page continuations, empty paragraphs, ambiguity, uncovered duplicates, exact error messages)', () => {
  // 1. Large Turkish document scale test: 2,400 paragraphs across 96 pages with both
  //    consecutive same-page paragraphs and cross-page continuations.
  const pageCount = 96;
  const paragraphsPerPage = 25;
  const totalParagraphs = pageCount * paragraphsPerPage; // 2,400
  const expectedLarge: string[] = [];
  const pageChunks: string[][] = Array.from({ length: pageCount }, () => []);

  for (let p = 0; p < pageCount; p += 1) {
    for (let j = 0; j < paragraphsPerPage; j += 1) {
      const idx = p * paragraphsPerPage + j;
      if (j === paragraphsPerPage - 1 && p < pageCount - 1) {
        const firstHalf = `Bölüm ${p + 1} Paragraf ${idx + 1}: İstanbul kıyılarından başlayan geçiş cümlesi`;
        const secondHalf = `sonraki sayfa ${p + 2} başlangıcında devam eder (İıŞşĞğÜüÖöÇç).`;
        expectedLarge.push(`${firstHalf} ${secondHalf}`);
        pageChunks[p]!.push(firstHalf);
        pageChunks[p + 1]!.push(secondHalf);
      } else {
        const para = `Bölüm ${p + 1} Paragraf ${idx + 1}: Çağdaş yayıncılık ve Türkçe tipografi doğrulama kaydı (${p + 1}-${j + 1}).`;
        expectedLarge.push(para);
        pageChunks[p]!.push(para);
      }
    }
  }

  const largePagesText = pageChunks.map((lines) => lines.join('\n'));
  const largeResult = verifyOrderedPdfTextCoverage({
    pagesText: largePagesText,
    expectedTextParagraphs: expectedLarge,
  });

  assert.equal(largeResult.normalizationContract, PDF_EXTRACTION_NORMALIZATION_CONTRACT);
  assert.equal(largeResult.matchedParagraphCount, totalParagraphs);
  assert.deepEqual(largeResult.missingParagraphIndices, []);
  assert.deepEqual(largeResult.reorderedParagraphIndices, []);
  assert.deepEqual(largeResult.duplicatedParagraphIndices, []);
  assert.deepEqual(largeResult.unexpectedTextSegments, []);
  assert.deepEqual(largeResult.ambiguousMatches, []);
  // Verify same-page consecutive paragraphs stay on their page and cross-page continuations span [p, p+1]
  assert.deepEqual(largeResult.perBlockPageIndices[0], [0]);
  assert.deepEqual(largeResult.perBlockPageIndices[1], [0]);
  assert.deepEqual(largeResult.perBlockPageIndices[paragraphsPerPage - 1], [0, 1]);
  assert.deepEqual(largeResult.perBlockPageIndices[totalParagraphs - 1], [pageCount - 1]);
  assert.equal(largeResult.perPageBlockIndices[0]!.length, paragraphsPerPage);
  assert.equal(largeResult.perPageBlockIndices[1]![0], paragraphsPerPage - 1);
  assert.equal(largeResult.perPageBlockIndices[pageCount - 1]!.at(-1), totalParagraphs - 1);

  // 2. Multi-page continuation spanning 3 pages with an empty page interspersed
  const multiSpan = verifyOrderedPdfTextCoverage({
    pagesText: [
      'Giriş başlığı.\nÜç sayfaya yayılan',
      'uzun Türkçe paragrafın orta bölümü',
      '',
      've son sayfada tamamlanan kapanış kısmı.\nSonuç paragrafı.',
    ],
    expectedTextParagraphs: [
      'Giriş başlığı.',
      'Üç sayfaya yayılan uzun Türkçe paragrafın orta bölümü ve son sayfada tamamlanan kapanış kısmı.',
      'Sonuç paragrafı.',
    ],
  });
  assert.equal(multiSpan.matchedParagraphCount, 3);
  assert.deepEqual(multiSpan.perBlockPageIndices, [[0], [0, 1, 3], [3]]);
  assert.deepEqual(multiSpan.perPageBlockIndices, [[0, 1], [1], [], [1, 2]]);

  // 3. Empty / whitespace-only expected paragraph produces exact error message
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['Birinci paragraf.\nİkinci paragraf.'],
        expectedTextParagraphs: ['Birinci paragraf.', ' \t\n ', 'İkinci paragraf.'],
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message ===
        'PDF_TEXT_COVERAGE_FAILED: Exported PDF ordered text coverage failed: missing=[1], reordered=[], duplicated=[], unexpectedCount=0, ambiguousCount=1.',
  );

  // 4. Interior-gap ambiguity with later candidate vs non-ambiguous interior gap without later candidate
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['İlk blok. Beklenmeyen ara metin. Tekrar blok. Tekrar blok.'],
        expectedTextParagraphs: ['İlk blok.', 'Tekrar blok.'],
        rejectUnexpectedText: false,
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message ===
        'PDF_TEXT_COVERAGE_FAILED: Exported PDF ordered text coverage failed: missing=[], reordered=[], duplicated=[1], unexpectedCount=0, ambiguousCount=1.',
  );

  // When rejectUnexpectedText=false and there is an interior gap with NO later candidate and NO duplicate, it passes
  const nonAmbiguousGap = verifyOrderedPdfTextCoverage({
    pagesText: ['İlk blok. Beklenmeyen ara metin. Benzersiz son blok.'],
    expectedTextParagraphs: ['İlk blok.', 'Benzersiz son blok.'],
    rejectUnexpectedText: false,
  });
  assert.equal(nonAmbiguousGap.matchedParagraphCount, 2);
  assert.deepEqual(nonAmbiguousGap.ambiguousMatches, []);
  assert.deepEqual(nonAmbiguousGap.duplicatedParagraphIndices, []);

  // 5. Duplicate substring in an uncovered trailing gap fails closed with exact indices and error message
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['Başlık\nAna metin içinde Başlık geçer.\nEkstra kuyruk: Başlık'],
        expectedTextParagraphs: ['Başlık', 'Ana metin içinde Başlık geçer.'],
        rejectUnexpectedText: false,
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message ===
        'PDF_TEXT_COVERAGE_FAILED: Exported PDF ordered text coverage failed: missing=[], reordered=[], duplicated=[0], unexpectedCount=0, ambiguousCount=0.',
  );

  // 6. Missing vs reordered separation with cursor-first indexOf and exact error message
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['Üçüncü blok.\nBirinci blok.'],
        expectedTextParagraphs: ['Birinci blok.', 'Eksik blok.', 'Üçüncü blok.'],
        rejectUnexpectedText: false,
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message ===
        'PDF_TEXT_COVERAGE_FAILED: Exported PDF ordered text coverage failed: missing=[1], reordered=[2], duplicated=[2], unexpectedCount=0, ambiguousCount=0.',
  );

  // 7. Leading, interior, and trailing unexpected text segments are all counted accurately
  assert.throws(
    () =>
      verifyOrderedPdfTextCoverage({
        pagesText: ['Ön ek. Birinci blok. Ara ek. İkinci blok. Son ek.'],
        expectedTextParagraphs: ['Birinci blok.', 'İkinci blok.'],
        rejectUnexpectedText: true,
      }),
    (err: unknown) =>
      err instanceof PdfProofExportError &&
      err.code === 'PDF_TEXT_COVERAGE_FAILED' &&
      err.message ===
        'PDF_TEXT_COVERAGE_FAILED: Exported PDF ordered text coverage failed: missing=[], reordered=[], duplicated=[], unexpectedCount=3, ambiguousCount=0.',
  );
});

test('composed IDML pre-dispatch gate accepts Turkish manuscript with empty spacer paragraphs via versioned projection contract, rejects version mismatch, and accepts legacy layouts', async () => {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
  );
  const longTurkishParagraph =
    'İstanbul matbaa arşivlerinde ğ, ş, ı, İ, ö, ü ve ç harfleriyle dizilen uzun editoryal metin, çok sayfalı akış doğrulamasını tetiklemek için tekrar edilmektedir. '.repeat(28);
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p/>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Şehir ve Tipografi</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Normal"/></w:pPr></w:p>
    <w:p><w:r><w:t>${longTurkishParagraph}</w:t></w:r></w:p>
    <w:p/>
    <w:p><w:r><w:t>${longTurkishParagraph}</w:t></w:r></w:p>
    <w:p/>
    <w:sectPr/>
  </w:body>
</w:document>`,
  );
  const docxBuffer = await zip.generateAsync({ type: 'nodebuffer' });
  const docxSha256 = createHash('sha256').update(docxBuffer).digest('hex');
  const sourceIdmlBytes = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const sourceIdmlSha256 = createHash('sha256').update(sourceIdmlBytes).digest('hex');

  const article = await parseDocxBuffer(docxBuffer, {
    articleId: 'art-r13-spacers',
    sourceFileId: 'file-r13-spacers',
    fileName: 'r13-spacers.docx',
  });
  const compiled = await compileDocxFidelity(docxBuffer, {
    articleId: article.articleId,
    sourceFileId: article.sourceFileId,
    fileName: article.sourceFileName,
  });
  const roles = [...new Set(article.segments.map((s) => s.role))];
  const unsignedReq = {
    schemaVersion: SCHEMA_VERSION,
    projectId: 'proj-r13-spacers',
    idmlSourceFileId: 'file-idml-r13-spacers',
    idmlSourceSha256: sourceIdmlSha256,
    planId: 'plan-r13-spacers',
    planVersion: 1,
    mode: 'single' as const,
    producer: 'overflow-safe-v1' as const,
    profileRef: OVERFLOW_SAFE_V1_PROFILE_REF,
    articles: [
      {
        articleId: article.articleId,
        docxFileId: article.sourceFileId,
        docxSha256: article.sourceSha256,
        targetStoryId: 'u201',
        lossReportDigest: computeDocxLossReportDigest(compiled.lossReport),
        roleStyleMappings: roles.map((role) => ({
          role,
          paragraphStyleId: role === 'headline' ? 'ParagraphStyle/Baslik_Ana' : 'ParagraphStyle/Govde_Metin',
        })),
        blocks: article.segments.map((seg, orderIndex) => ({
          sourceBlockId: seg.sourceBlockId,
          orderIndex,
          role: seg.role,
          preservationStatus: seg.preservationStatus,
        })),
      },
    ],
    idempotencyKey: 'r13-spacers-1',
  };
  const composedResult = await composeOverflowSafeV1({
    request: {
      ...unsignedReq,
      proposalDigest: await digestIssueCompositionProposal(unsignedReq),
    },
    sourceIdmlBytes,
    article,
    sourceDocxBytes: docxBuffer,
  });
  assert.ok(composedResult.totalPagesUsed >= 2, 'Expected multi-page composed IDML');

  // Build matching OverflowLayoutResult using the same contract + source IDML geometry
  const sourceReport = await inspectIdmlBuffer(sourceIdmlBytes, {
    fileId: 'src-r13',
    fileName: 'src-r13.idml',
  });
  const initialFrame = sourceReport.textFrames.find(
    (f) => f.parentStoryId === 'u201' && f.isVisible && f.spreadType === 'document-spread',
  )!;
  const spread = sourceReport.spreads.find((s) => s.spreadId === initialFrame.spreadId)!;
  const page = spread.pages.find((p) => p.pageId === initialFrame.pageId)!;
  const frameWidthPt = Number((initialFrame.bounds!.right - initialFrame.bounds!.left).toFixed(4));
  const frameHeightPt = Number((initialFrame.bounds!.bottom - initialFrame.bounds!.top).toFixed(4));
  const pageWidthPt = Number((page.rawBounds!.right - page.rawBounds!.left).toFixed(4));
  const pageHeightPt = Number((page.rawBounds!.bottom - page.rawBounds!.top).toFixed(4));

  const ledger = await buildDocxContentLedger(docxBuffer, {
    articleId: 'art-u201',
    sourceFileId: `file-${docxSha256.slice(0, 12)}`,
    fileName: 'r13-spacers.docx',
  });
  const contract = buildProjectedOverflowBlocksContract(ledger.blocks);
  assert.equal(contract.rawBlockCount, 7);
  assert.equal(contract.omittedEmptyParagraphCount, 4);
  assert.equal(contract.blocks.length, 3);

  const profile = OVERFLOW_SAFE_V1_PROFILE_CONTENT;
  const typography = {
    ...profile.typography,
    marginsPt: { ...profile.typography.marginsPt },
    insetPt: { ...profile.typography.insetPt },
  };
  const buildLayout = (withMetadata: boolean) =>
    solveOverflowLayout({
      storyId: 'u201',
      blocks: contract.flowBlocks,
      initialFrames: [
        {
          frameId: initialFrame.frameId,
          pageIndex: 0,
          pageId: initialFrame.pageId!,
          spreadId: initialFrame.spreadId!,
          widthPt: frameWidthPt,
          heightPt: frameHeightPt,
          columnCount: initialFrame.columnCount ?? 1,
          columnGutterPt: profile.geometry.columnGutterPt,
          topPt: initialFrame.bounds!.top,
          leftPt: initialFrame.bounds!.left,
          pageBoundsPt: page.rawBounds!,
        },
      ],
      typography,
      existingTotalPageCount: sourceReport.counts.pages,
      pageBoundsPt: page.rawBounds!,
      planRevision: 1,
      sourceDocumentSha256: sourceIdmlSha256,
      ...(withMetadata
        ? {
            projectionVersion: contract.projectionVersion,
            omittedEmptyParagraphCount: contract.omittedEmptyParagraphCount,
          }
        : {}),
      policy: {
        allowFrameExpansion: profile.geometry.allowFrameExpansion,
        allowPageExpansion: profile.geometry.allowPageExpansion,
        maxContinuationFrames: profile.geometry.maxContinuationFrames,
        maxContinuationPages: profile.geometry.maxContinuationPages,
        targetPageBudget: profile.geometry.targetPageBudget,
        templatePageGeometry: {
          pageWidthPt,
          pageHeightPt,
          frameWidthPt,
          frameHeightPt,
          columnCount: initialFrame.columnCount ?? 1,
          columnGutterPt: profile.geometry.columnGutterPt,
        },
      },
    });

  const versionedLayout = buildLayout(true);
  const legacyLayout = buildLayout(false);
  const mismatchedLayout = {
    ...versionedLayout,
    binding: { ...versionedLayout.binding, projectionVersion: 'v2' },
  };

  const composedReport = await inspectIdmlBuffer(composedResult.buffer, {
    fileId: 'composed-r13',
    fileName: 'composed-r13.idml',
  });
  const composedSha256 = createHash('sha256').update(composedResult.buffer).digest('hex');
  const opId = 'op-r13-spacers-u201';
  const effectiveContext: SemanticDocumentContext = {
    fingerprint: composedReport.documentFingerprint,
    activeStoryIds: new Set(['u201']),
    orphanStoryIds: new Set(),
    knownFrameIds: new Set(composedReport.textFrames.map((f) => f.frameId)),
    knownArchetypeIds: new Set(),
    approvedOperationIds: new Set([opId]),
  };
  const baseGateInput = {
    request: {
      jobId: 'job-r13-spacers',
      docxPath: '/tmp/r13-spacers.docx',
      composedIdmlPath: '/tmp/composed-r13.idml',
      targetStoryId: 'u201',
      semanticContext: effectiveContext,
      expectedVersion: 1,
      currentPlanVersion: 1,
      approvedOperationId: opId,
    } as Parameters<typeof runComposedIdmlPreDispatchGate>[0]['request'],
    docxBuffer,
    docxStat: {
      canonicalPath: '/tmp/r13-spacers.docx',
      sha256: docxSha256,
      sizeBytes: docxBuffer.byteLength,
      mtimeMs: 0,
      device: 1,
      inode: 1,
      links: 1,
    },
    composedIdmlBuffer: composedResult.buffer,
    composedIdmlStat: {
      canonicalPath: '/tmp/composed-r13.idml',
      sha256: composedSha256,
      sizeBytes: composedResult.buffer.byteLength,
      mtimeMs: 0,
      device: 1,
      inode: 2,
      links: 1,
    },
    fingerprint: composedReport.documentFingerprint,
    effectiveContext,
  };

  // 1. Versioned layout with empty spacers passes pre-dispatch gate and aligns with text fidelity verification
  const gateResult = await runComposedIdmlPreDispatchGate({
    ...baseGateInput,
    guards: {
      expectedVersion: 1,
      currentPlanVersion: 1,
      expectedDocumentFingerprint: composedReport.documentFingerprint,
      overflowLayout: versionedLayout,
      expectedOverflowPlanRevision: 1,
      expectedOverflowFrameAssignmentsHash: versionedLayout.binding.frameAssignmentsHash,
    },
  });
  assert.equal(gateResult.expectedBlocks.length, 3);
  assert.deepEqual(
    gateResult.expectedBlocks.map((b) => b.text),
    contract.blocks.map((b) => b.text),
  );
  const fidelity = verifyNativeStoryTextFidelity({
    expectedBlocks: gateResult.expectedBlocks,
    nativeStoryContents: gateResult.expectedBlocks.map((b) => b.text).join('\r'),
  });
  assert.equal(fidelity.ok, true);
  assert.equal(fidelity.paragraphCount, 3);

  // 2. Legacy layout (without projectionVersion) passes pre-dispatch gate when hashes match
  const legacyGateResult = await runComposedIdmlPreDispatchGate({
    ...baseGateInput,
    guards: {
      expectedVersion: 1,
      currentPlanVersion: 1,
      expectedDocumentFingerprint: composedReport.documentFingerprint,
      overflowLayout: legacyLayout,
      expectedOverflowPlanRevision: 1,
      expectedOverflowFrameAssignmentsHash: legacyLayout.binding.frameAssignmentsHash,
    },
  });
  assert.equal(legacyGateResult.expectedBlocks.length, 3);

  // 3. Mismatched projectionVersion fails closed with explicit diagnostic
  await assert.rejects(
    () =>
      runComposedIdmlPreDispatchGate({
        ...baseGateInput,
        guards: {
          expectedVersion: 1,
          currentPlanVersion: 1,
          expectedDocumentFingerprint: composedReport.documentFingerprint,
          overflowLayout: mismatchedLayout,
          expectedOverflowPlanRevision: 1,
          expectedOverflowFrameAssignmentsHash: mismatchedLayout.binding.frameAssignmentsHash,
        },
      }),
    /COMPOSED_IDML_OVERFLOW_PROJECTION_VERSION_MISMATCH/,
  );
});

