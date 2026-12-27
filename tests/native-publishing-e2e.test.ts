import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  canonicalizeUtf8NfcJson,
  type SemanticDocumentContext,
} from '../packages/contracts/src/index.ts';
import { buildDocxContentLedger } from '../packages/docx-core/src/index.ts';
import { buildSyntheticDocxBuffer, buildTurkishMultiPageSyntheticPair } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import {
  acquireDurableHostLock,
  HostLockConflictError,
  type HostLockPayload,
} from '../packages/native-bridge/src/durable-host-lock.ts';
import { inspectExportedPdfFile } from '../packages/native-bridge/src/pdf-proof-service.ts';
import {
  ensureSafePublishingDirectory,
  executeSyntheticNativePublishingPipeline as syntheticPipeline,
  type AdmissionClaimBinding,
  type AdmissionClaimVerifier,
  type NativeJobLifecycleHooks,
  type NativePublishingApproval,
  type PostDispatchBarrierDiagnostics,
} from '../packages/native-bridge/src/native-publishing-engine.ts';
import {
  assertNoAutoRetryAllowed,
  DurableRecoveryStore,
  reconcileJob,
  releaseReconciledHostLock,
} from '../packages/native-bridge/src/recovery-engine.ts';
import { DocxPlacementError } from '../packages/native-bridge/src/story-placement-service.ts';
import {
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  solveOverflowLayout,
  type EditorialFlowBlock,
  type LayoutFrameGeometry,
  type OverflowExpansionPolicy,
  type OverflowLayoutResult,
} from '../packages/story-flow/src/index.ts';
import { runSyntheticNativePublishingCli as syntheticCli } from '../tools/native-inspector/run-native-publishing-engine.ts';
import { createMockExtendScriptHost } from './helpers/extendscript-vm-harness.ts';


// Validation-only cases receive a runner that fails closed if reached.
const executeNativePublishingPipeline = (request: Parameters<typeof syntheticPipeline>[0]) =>
  syntheticPipeline({
    ...request,
    options: {
      ...request.options,
      runner: request.options?.runner ?? (async () => { throw new Error('SYNTHETIC_TEST_RUNNER_NOT_CONFIGURED'); }),
    },
  });

const runNativePublishingCli = (args: string[], options?: Parameters<typeof syntheticCli>[1]) =>
  syntheticCli(args, {
    ...options,
    runner: options?.runner ?? (async () => { throw new Error('SYNTHETIC_TEST_RUNNER_NOT_CONFIGURED'); }),
  });

const approvalKey = 'synthetic-test-only-approval-key';
const defaultActorId = 'actor-editor-1';

interface ApprovalParams {
  jobId: string;
  actorId?: string;
  operationId: string;
  operation?: string;
  sourceDocxSha256: string;
  sourceIdmlSha256?: string;
  templateInddSha256?: string | null;
  composedIdmlSha256?: string;
  documentFingerprint: string;
  targetStoryId: string;
  expectedVersion: number;
  planVersion: number;
  outputScope: string;
  approvedAt?: string;
  expiresAt?: string;
}

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function signApproval(params: ApprovalParams): NativePublishingApproval {
  const now = Date.now();
  const scope = {
    jobId: params.jobId,
    actorId: params.actorId ?? defaultActorId,
    operationId: params.operationId,
    operation: params.operation ?? 'native-publish',
    sourceDocxSha256: params.sourceDocxSha256,
    sourceIdmlSha256: params.sourceIdmlSha256 ?? params.sourceDocxSha256,
    templateInddSha256: params.templateInddSha256 ?? null,
    ...(params.composedIdmlSha256 !== undefined ? { composedIdmlSha256: params.composedIdmlSha256 } : {}),
    documentFingerprint: params.documentFingerprint,
    targetStoryId: params.targetStoryId,
    expectedVersion: params.expectedVersion,
    planVersion: params.planVersion,
    outputScope: params.outputScope,
    pdfExportPreset: '[High Quality Print]',
    approvedAt: params.approvedAt ?? new Date(now - 1_000).toISOString(),
    expiresAt: params.expiresAt ?? new Date(now + 10 * 60_000).toISOString(),
  };
  const canonical = canonicalizeUtf8NfcJson(scope);
  return {
    ...scope,
    signature: createHmac('sha256', approvalKey).update(canonical).digest('hex'),
  };
}

function makeAdmissionClaim(params: {
  jobId: string;
  actorId?: string;
  operationId: string;
  sourceSha256: string;
  documentFingerprint: string;
  targetStoryId: string;
  expectedVersion: number;
  planVersion: number;
  outputScope: string;
  state?: 'job_admitted';
}): AdmissionClaimBinding {
  const actorId = params.actorId ?? defaultActorId;
  return {
    claimId: `claim-${params.jobId}-${params.operationId}`,
    jobId: params.jobId,
    approvalId: `appr-${params.operationId}`,
    actorId,
    operationId: params.operationId,
    requestDigest: sha256Hex(`req:${params.jobId}:${params.operationId}`),
    bindingDigest: sha256Hex(`bind:${params.documentFingerprint}:${params.targetStoryId}`),
    operationDigest: sha256Hex(`op:${params.operationId}:${params.expectedVersion}:${params.planVersion}`),
    resolvedTargetDigest: sha256Hex(`target:${params.targetStoryId}`),
    sourceArtifactId: `artifact-${params.jobId}`,
    sourceSha256: params.sourceSha256,
    documentFingerprint: params.documentFingerprint,
    targetStoryId: params.targetStoryId,
    expectedVersion: params.expectedVersion,
    planVersion: params.planVersion,
    outputScope: params.outputScope,
    nativePublishScope: {
      compositionId: `synthetic-${params.jobId}`,
      sourceDocxSha256: params.sourceSha256,
      composedIdmlSha256: undefined as unknown as string,
      runId: path.basename(params.outputScope),
      pdfExportPreset: '[High Quality Print]',
    },
    state: params.state ?? 'job_admitted',
  };
}

function makeClaimVerifier(admittedClaimIds: Set<string>): AdmissionClaimVerifier {
  return async (binding) => {
    if (!admittedClaimIds.has(binding.claimId)) {
      throw new Error(`ERR_ADMISSION_CLAIM_MISMATCH: claim ${binding.claimId} is not admitted in test journal`);
    }
  };
}

function makeTestJobLifecycleHooks(): NativeJobLifecycleHooks {
  return {
    async onBeforeDispatch({ jobId, hostLockId }) {
      const committedAt = new Date().toISOString();
      return {
        jobId,
        previousState: 'queued',
        nextState: 'running',
        jobVersion: 2,
        transitionDigest: sha256Hex(`dispatch:${jobId}:${hostLockId}:${committedAt}`),
        hostLockId,
        committedAt,
      };
    },
    async onSucceeded() {},
    async onFailed() {},
    async onUnknownOutcome() {},
  };
}

function publishingOutputDir(workspaceRoot: string, name: string): string {
  return path.join(workspaceRoot, '.local', 'artifacts', 'publishing', name);
}

test('Native Publishing Engine: client operation IDs and forged scope cannot authorize writes', async () => {
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-forged-')));
  const sourceDocxPath = path.join(tempDir, 'article.docx');
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const outputScope = publishingOutputDir(tempDir, 'forged-out');

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'doc-fingerprint', activeStoryIds: new Set(['401']), orphanStoryIds: new Set(),
      knownFrameIds: new Set(), knownArchetypeIds: new Set(), approvedOperationIds: new Set(['client-claimed-id']),
    };
    const request = {
      jobId: 'approval-gate', docxPath: sourceDocxPath, targetStoryId: '401',
      semanticContext, expectedVersion: 2, currentPlanVersion: 2, approvedOperationId: 'client-claimed-id',
      approval: signApproval({
        jobId: 'approval-gate', operationId: 'client-claimed-id', sourceDocxSha256: docxSha,
        documentFingerprint: 'different-document', targetStoryId: '401', expectedVersion: 2,
        planVersion: 2, outputScope,
      }),
      options: { workspaceRoot: tempDir, outputDir: outputScope, runId: 'forged-run-1' },
    };
    await assert.rejects(executeNativePublishingPipeline(request), /ONAY_GEREKLI/);
    await assert.rejects(executeNativePublishingPipeline({ ...request, approval: undefined }), /ONAY_GEREKLI/);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('R01: un-admitted HMAC-only approval and mismatched admission claims are rejected', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-r01-')));
  const sourceDocxPath = path.join(tempDir, 'article.docx');
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(tempDir, 'machine.lock');
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const runId = 'r01-test-run';
    const outputScope = publishingOutputDir(tempDir, runId);
    const opId = 'op-r01-1';
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-r01', activeStoryIds: new Set(['401']), orphanStoryIds: new Set(),
      knownFrameIds: new Set(), knownArchetypeIds: new Set(), approvedOperationIds: new Set(),
    };
    const validApproval = signApproval({
      jobId: 'job-r01', operationId: opId, sourceDocxSha256: docxSha,
      documentFingerprint: 'fp-r01', targetStoryId: '401', expectedVersion: 1, planVersion: 1, outputScope,
    });
    const validClaim = makeAdmissionClaim({
      jobId: 'job-r01', operationId: opId, sourceSha256: docxSha,
      documentFingerprint: 'fp-r01', targetStoryId: '401', expectedVersion: 1, planVersion: 1, outputScope,
    });
    const verifier = makeClaimVerifier(new Set([validClaim.claimId]));

    // 1. Valid HMAC approval WITHOUT AdmissionClaimBinding must fail closed
    await assert.rejects(executeNativePublishingPipeline({
      jobId: 'job-r01', docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
      expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: opId, approval: validApproval,
      options: { workspaceRoot: tempDir, outputDir: outputScope, runId, runner: host.runDispatch },
    }), /ERR_ADMISSION_CLAIM_REQUIRED/);

    // 2. Valid HMAC approval WITH claim but WITHOUT verifier must fail closed
    await assert.rejects(executeNativePublishingPipeline({
      jobId: 'job-r01', docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
      expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: opId,
      approval: validApproval, admissionClaim: validClaim,
      options: { workspaceRoot: tempDir, outputDir: outputScope, runId, runner: host.runDispatch },
    }), /ERR_ADMISSION_CLAIM_REQUIRED/);

    // 3. Mismatched jobId, targetStoryId, expectedVersion, documentFingerprint
    for (const [label, patch] of [
      ['jobId', { jobId: 'wrong-job' }],
      ['targetStoryId', { targetStoryId: '999' }],
      ['expectedVersion', { expectedVersion: 99 }],
      ['documentFingerprint', { documentFingerprint: 'wrong-fp' }],
    ] as const) {
      await assert.rejects(executeNativePublishingPipeline({
        jobId: 'job-r01', docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
        expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: opId,
        approval: validApproval,
        admissionClaim: { ...validClaim, ...patch },
        options: {
          workspaceRoot: tempDir, outputDir: outputScope, runId, runner: host.runDispatch,
          admissionClaimVerifier: verifier, jobLifecycleHooks: makeTestJobLifecycleHooks(),
        },
      }), /ERR_ADMISSION_CLAIM_MISMATCH/, `expected mismatch rejection for ${label}`);
    }

    assert.equal(host.app.documents.length, 0);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('R02: tampered approval fields and signature mutations are all rejected', async () => {
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-r02-')));
  const sourceDocxPath = path.join(tempDir, 'article.docx');
  const templatePath = path.join(tempDir, 'template.indd');
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(tempDir, 'machine.lock');
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const templateBytes = Buffer.from('MOCK-TEMPLATE-R02');
    await writeFile(templatePath, templateBytes);
    const templateSha = sha256Hex(templateBytes);

    const runId = 'r02-test-run';
    const outputScope = publishingOutputDir(tempDir, runId);
    const opId = 'op-r02';
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-r02', activeStoryIds: new Set(['401']), orphanStoryIds: new Set(),
      knownFrameIds: new Set(), knownArchetypeIds: new Set(), approvedOperationIds: new Set(),
    };
    const base = signApproval({
      jobId: 'job-r02', actorId: defaultActorId, operationId: opId,
      sourceDocxSha256: docxSha, templateInddSha256: templateSha,
      documentFingerprint: 'fp-r02', targetStoryId: '401', expectedVersion: 1, planVersion: 1, outputScope,
    });
    const claim = makeAdmissionClaim({
      jobId: 'job-r02', operationId: opId, sourceSha256: docxSha,
      documentFingerprint: 'fp-r02', targetStoryId: '401', expectedVersion: 1, planVersion: 1, outputScope,
    });
    const verifier = makeClaimVerifier(new Set([claim.claimId]));
    const flippedSig = `${base.signature.slice(0, 62)}${base.signature[62] === '0' ? '1' : '0'}${base.signature.slice(63)}`;
    assert.notEqual(flippedSig, base.signature);

    const tamperedCases: Array<[string, NativePublishingApproval]> = [
      ['sourceDocxSha256', { ...base, sourceDocxSha256: '0'.repeat(64) }],
      ['jobId', { ...base, jobId: 'job-r02-tampered' }],
      ['actorId', { ...base, actorId: 'actor-evil' }],
      ['outputScope', { ...base, outputScope: path.join(outputScope, 'other') }],
      ['templateInddSha256', { ...base, templateInddSha256: 'f'.repeat(64) }],
      ['targetStoryId', { ...base, targetStoryId: '402' }],
      ['expectedVersion', { ...base, expectedVersion: 2 }],
      ['planVersion', { ...base, planVersion: 2 }],
      ['expiresAt', { ...base, expiresAt: new Date(Date.now() + 60_000).toISOString() }],
      ['expired timestamp', signApproval({
        jobId: 'job-r02', actorId: defaultActorId, operationId: opId,
        sourceDocxSha256: docxSha, templateInddSha256: templateSha,
        documentFingerprint: 'fp-r02', targetStoryId: '401', expectedVersion: 1, planVersion: 1, outputScope,
        approvedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        expiresAt: new Date(Date.now() - 1_000).toISOString(),
      })],
      ['signature mutation', { ...base, signature: flippedSig }],
    ];

    for (const [label, tamperedApproval] of tamperedCases) {
      await assert.rejects(executeNativePublishingPipeline({
        jobId: 'job-r02', docxPath: sourceDocxPath, templateInddPath: templatePath,
        targetStoryId: '401', semanticContext, expectedVersion: 1, currentPlanVersion: 1,
        approvedOperationId: opId, approval: tamperedApproval, admissionClaim: claim,
        options: { workspaceRoot: tempDir, outputDir: outputScope, runId, admissionClaimVerifier: verifier , jobLifecycleHooks: makeTestJobLifecycleHooks()},
      }), /ONAY_GEREKLI/, `expected ONAY_GEREKLI for tampered ${label}`);
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('R03: publishing directory confinement rejects traversal, outside outputDir, symlinks, and 0o755 dirs', async () => {
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-r03-')));
  try {
    // 1. runId traversal / separators / NUL
    for (const badRunId of ['../escape', 'a/b', 'a\\b', 'a\0b', '']) {
      await assert.rejects(
        ensureSafePublishingDirectory(tempDir, undefined, badRunId),
        /PUBLISHING_RUN_ID_INVALID/,
        `expected rejection for bad runId=${JSON.stringify(badRunId)}`,
      );
    }

    // 2. outputDir outside publishingRoot
    await assert.rejects(
      ensureSafePublishingDirectory(tempDir, path.join(tempDir, 'outside-publishing'), 'safe-run-1'),
      /PUBLISHING_DIR_OUT_OF_BOUNDS/,
    );

    // 3. Symlinked target directory inside publishingRoot
    const pubRoot = path.join(tempDir, '.local', 'artifacts', 'publishing');
    await mkdir(path.join(tempDir, '.local'), { mode: 0o700 });
    await mkdir(path.join(tempDir, '.local', 'artifacts'), { mode: 0o700 });
    await mkdir(pubRoot, { mode: 0o700 });
    const outsideReal = path.join(tempDir, 'outside-real');
    await mkdir(outsideReal, { mode: 0o700 });
    const symlinkTarget = path.join(pubRoot, 'sym-target');
    await symlink(outsideReal, symlinkTarget);
    await assert.rejects(
      ensureSafePublishingDirectory(tempDir, symlinkTarget, 'safe-run-2'),
      /PUBLISHING_DIR_UNSAFE/,
    );

    // 4. Pre-existing 0o755 directory inside publishingRoot
    const permissiveDir = path.join(pubRoot, 'permissive-dir');
    await mkdir(permissiveDir, { mode: 0o755 });
    await chmod(permissiveDir, 0o755);
    await assert.rejects(
      ensureSafePublishingDirectory(tempDir, permissiveDir, 'safe-run-3'),
      /PUBLISHING_DIR_UNSAFE/,
    );

    // 5. Symlinked ancestor (.local/artifacts/publishing/sym-parent/child)
    const symParent = path.join(pubRoot, 'sym-parent');
    await symlink(outsideReal, symParent);
    await assert.rejects(
      ensureSafePublishingDirectory(tempDir, path.join(symParent, 'child'), 'safe-run-4'),
      /PUBLISHING_DIR_UNSAFE/,
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine E2E: complete end-to-end publishing pipeline (with R06 reopenVerified)', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-e2e-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(lockDir, 'machine-wide-test.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');

  try {
    // 1. Prepare synthetic DOCX
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const originalDocxContent = await readFile(sourceDocxPath);

    const opId = 'op-e2e-approved-1';
    const runId = 'pub-e2e-001';
    const outputDir = publishingOutputDir(tempDir, 'output-artifacts');
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
    let nativeDispatches = 0;
    const countedRunner = async (input: Parameters<typeof host.runDispatch>[0]) => {
      nativeDispatches += 1;
      return host.runDispatch(input);
    };
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-issue-2026',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };
    const claim = makeAdmissionClaim({
      jobId: 'job-e2e-001', operationId: opId, sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
      expectedVersion: 1, planVersion: 1, outputScope: outputDir,
    });
    const admittedClaimIds = new Set([claim.claimId]);
    const verifier = makeClaimVerifier(admittedClaimIds);

    // 3. Execute integrated pipeline
    const receipt = await executeNativePublishingPipeline({
      jobId: 'job-e2e-001',
      docxPath: sourceDocxPath,
      targetStoryId: '401',
      semanticContext,
      expectedVersion: 1,
      currentPlanVersion: 1,
      approvedOperationId: opId,
      approval: signApproval({
        jobId: 'job-e2e-001', operationId: opId, sourceDocxSha256: docxSha,
        documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
        expectedVersion: 1, planVersion: 1, outputScope: outputDir,
      }),
      admissionClaim: claim,
      options: {
        workspaceRoot: tempDir,
        outputDir,
        runId,
        runner: countedRunner,
        pdfExportPreset: '[High Quality Print]',
        admissionClaimVerifier: verifier, jobLifecycleHooks: makeTestJobLifecycleHooks(),
        durableLockOptions: {
          lockFilePath: path.join(lockDir, 'e2e-host.lock'),
        },
      },
    });

    // 4. Assert end-to-end receipt
    assert.equal(receipt.ok, true);
    assert.equal(receipt.jobId, 'job-e2e-001');

    // Host assertions (including R06 reopen handle cleanup)
    assert.equal(receipt.host.preflightDocumentCount, 0);
    assert.equal(receipt.host.postCloseDocumentCount, 0);
    assert.equal(host.app.documents.length, 0);

    // Story placement assertions (Task #06)
    assert.equal(receipt.placement.targetStoryId, '401');
    assert.equal(receipt.placement.textMatchVerified, true);
    assert(receipt.placement.placedBlockCount > 0);
    assert(receipt.placement.placedCharacterCount > 0);

    // Editable INDD derivative assertions (Task #07 + R06)
    assert(receipt.derivativeIndd.path.endsWith('.indd'));
    assert(receipt.derivativeIndd.sha256.length === 64);
    assert(receipt.derivativeIndd.sizeBytes > 0);
    assert.equal(receipt.derivativeIndd.saved, true);
    assert.equal(receipt.derivativeIndd.reopenVerified, true);

    // Native PDF proof assertions (Task #08)
    assert(receipt.pdfProof.path.endsWith('.pdf'));
    assert(receipt.pdfProof.sha256.length === 64);
    assert(receipt.pdfProof.sizeBytes > 0);
    assert.equal(receipt.pdfProof.classification, 'native-produced-unreviewed');
    assert.equal(receipt.pdfProof.exportPreset, '[High Quality Print]');
    assert.equal(receipt.pdfProof.preflightSummary.hasOverset, false);

    // Provenance digest
    assert(receipt.provenanceDigest.length === 64);

    // Manifest JSON file created on disk
    const manifestOnDiskRaw = await readFile(path.join(receipt.runDir, 'manifest.json'), 'utf8');
    const manifestOnDisk = JSON.parse(manifestOnDiskRaw);
    assert.equal(manifestOnDisk.status, 'native-publishing-complete');
    assert.equal(manifestOnDisk.receipt.jobId, 'job-e2e-001');
    assert.equal(manifestOnDisk.receipt.provenanceDigest, receipt.provenanceDigest);

    // Source immutability check
    const docxContentAfter = await readFile(sourceDocxPath);
    assert.deepEqual(docxContentAfter, originalDocxContent);

    // Replay refusal checks
    const dispatchesAfterSuccess = nativeDispatches;
    await assert.rejects(executeNativePublishingPipeline({
      jobId: 'job-e2e-001', docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
      expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: opId,
      approval: signApproval({
        jobId: 'job-e2e-001', operationId: opId, sourceDocxSha256: docxSha,
        documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
        expectedVersion: 1, planVersion: 1, outputScope: outputDir,
      }),
      admissionClaim: claim,
      options: {
        workspaceRoot: tempDir, outputDir, runId, runner: countedRunner,
        admissionClaimVerifier: verifier, jobLifecycleHooks: makeTestJobLifecycleHooks(),
        durableLockOptions: { lockFilePath: path.join(lockDir, 'e2e-host.lock') },
      },
    }), /NATIVE_JOB_REPLAY_REFUSED/);
    assert.equal(nativeDispatches, dispatchesAfterSuccess, 'repeated job ID must be rejected before native dispatch');

    const secondWorktreeRoot = path.join(tempDir, 'second-worktree');
    await mkdir(secondWorktreeRoot, { recursive: true });
    const secondOut = publishingOutputDir(secondWorktreeRoot, 'output-artifacts-2');
    const newOperationId = 'op-e2e-approved-2';
    const claim2 = makeAdmissionClaim({
      jobId: 'job-e2e-001', operationId: newOperationId, sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
      expectedVersion: 1, planVersion: 1, outputScope: secondOut,
    });
    admittedClaimIds.add(claim2.claimId);
    await assert.rejects(executeNativePublishingPipeline({
      jobId: 'job-e2e-001', docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
      expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: newOperationId,
      approval: signApproval({
        jobId: 'job-e2e-001', operationId: newOperationId, sourceDocxSha256: docxSha,
        documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
        expectedVersion: 1, planVersion: 1, outputScope: secondOut,
      }),
      admissionClaim: claim2,
      options: { workspaceRoot: secondWorktreeRoot, outputDir: secondOut, runId, runner: countedRunner, admissionClaimVerifier: verifier , jobLifecycleHooks: makeTestJobLifecycleHooks()},
    }), /durable job claim already exists/);

    // R04: Reused operationId with fresh jobId must fail AND roll back the orphan job-*.json claim
    const claimsDir = path.join(lockDir, 'native-job-claims');
    const orphanJobId = 'job-e2e-002-orphan-check';
    const orphanJobHash = sha256Hex(orphanJobId);
    const claim3 = makeAdmissionClaim({
      jobId: orphanJobId, operationId: opId, sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
      expectedVersion: 1, planVersion: 1, outputScope: secondOut,
    });
    admittedClaimIds.add(claim3.claimId);
    await assert.rejects(executeNativePublishingPipeline({
      jobId: orphanJobId, docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
      expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: opId,
      approval: signApproval({
        jobId: orphanJobId, operationId: opId, sourceDocxSha256: docxSha,
        documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
        expectedVersion: 1, planVersion: 1, outputScope: secondOut,
      }),
      admissionClaim: claim3,
      options: { workspaceRoot: secondWorktreeRoot, outputDir: secondOut, runId, runner: countedRunner, admissionClaimVerifier: verifier , jobLifecycleHooks: makeTestJobLifecycleHooks()},
    }), /durable approval claim already exists/);

    const remainingClaimFiles = await readdir(claimsDir);
    assert.equal(
      remainingClaimFiles.includes(`job-${orphanJobHash}.json`),
      false,
      'R04: failed second claim must roll back newly created job-*.json so no orphan remains',
    );
    assert.equal(nativeDispatches, dispatchesAfterSuccess, 'cross-worktree job and approval replays must stop before native dispatch');
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('R06: failed reopen-indd-derivative records UNKNOWN_RECOVERY_BARRIER', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-r06-fail-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  const lockPath = path.join(lockDir, 'machine.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = lockPath;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const runId = 'r06-fail-run';
    const outputDir = publishingOutputDir(tempDir, runId);
    const opId = 'op-r06-reopen-fail';
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-r06', activeStoryIds: new Set(['401']), orphanStoryIds: new Set(),
      knownFrameIds: new Set(), knownArchetypeIds: new Set(), approvedOperationIds: new Set(),
    };
    const claim = makeAdmissionClaim({
      jobId: 'job-r06-reopen-fail', operationId: opId, sourceSha256: docxSha,
      documentFingerprint: 'fp-r06', targetStoryId: '401', expectedVersion: 1, planVersion: 1, outputScope: outputDir,
    });
    const verifier = makeClaimVerifier(new Set([claim.claimId]));
    const recoveryStore = new DurableRecoveryStore(tempDir);

    const runner = async (input: Parameters<typeof host.runDispatch>[0]) => {
      if (input.stepName === 'reopen-indd-derivative') {
        return {
          stdout: '', resultJson: '', parsedResult: { ok: false, error: 'synthetic reopen failure' },
          durationMs: 0, paramsPath: '', resultPath: '', bootstrapPath: '', heartbeatPath: '',
        };
      }
      return host.runDispatch(input);
    };

    await assert.rejects(executeNativePublishingPipeline({
      jobId: 'job-r06-reopen-fail', docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
      expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: opId,
      approval: signApproval({
        jobId: 'job-r06-reopen-fail', operationId: opId, sourceDocxSha256: docxSha,
        documentFingerprint: 'fp-r06', targetStoryId: '401', expectedVersion: 1, planVersion: 1, outputScope: outputDir,
      }),
      admissionClaim: claim,
      options: { workspaceRoot: tempDir, outputDir, runId, runner, recoveryStore, admissionClaimVerifier: verifier , jobLifecycleHooks: makeTestJobLifecycleHooks()},
    }), /INDD_REOPEN_FAILED/);

    const record = await recoveryStore.getJobRecord('job-r06-reopen-fail');
    assert.equal(record?.state, 'UNKNOWN_RECOVERY_BARRIER');
    assert.equal(record?.barrierActive, true);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine: ambiguous fixture creation records a barrier and retains the host lock', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-ambiguous-create-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  const lockPath = path.join(lockDir, 'machine.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = lockPath;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const runId = 'ambiguous-create-run';
    const outputDir = publishingOutputDir(tempDir, runId);
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'synthetic-fingerprint', activeStoryIds: new Set(['401']), orphanStoryIds: new Set(),
      knownFrameIds: new Set(), knownArchetypeIds: new Set(), approvedOperationIds: new Set(),
    };
    const recoveryStore = new DurableRecoveryStore(tempDir);
    const runner = async (input: Parameters<typeof host.runDispatch>[0]) => {
      const result = await host.runDispatch(input);
      if (input.params.operation === 'create-synthetic-fixture') {
        return { ...result, parsedResult: { ok: false, error: 'synthetic lost fixture receipt' } };
      }
      return result;
    };
    const opId = 'synthetic-create-approval';
    const claim = makeAdmissionClaim({
      jobId: 'ambiguous-create', operationId: opId, sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
      expectedVersion: 1, planVersion: 1, outputScope: outputDir,
    });
    await assert.rejects(executeNativePublishingPipeline({
      jobId: 'ambiguous-create', docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
      expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: opId,
      approval: signApproval({
        jobId: 'ambiguous-create', operationId: opId, sourceDocxSha256: docxSha,
        documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
        expectedVersion: 1, planVersion: 1, outputScope: outputDir,
      }),
      admissionClaim: claim,
      options: { workspaceRoot: tempDir, outputDir, runId, runner, recoveryStore, admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])) , jobLifecycleHooks: makeTestJobLifecycleHooks()},
    }), /Synthetic fixture creation failed/);
    assert.equal((await recoveryStore.getJobRecord('ambiguous-create'))?.barrierActive, true);
    assert.ok(await readFile(lockPath, 'utf8'));
    assert.equal(host.app.documents.length, 1);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine: a shared job ID is claimed by only one worktree', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-cross-worktree-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  const sourceDocxPath = path.join(tempDir, 'article.docx');
  const worktreeRoots = [path.join(tempDir, 'worktree-a'), path.join(tempDir, 'worktree-b')];
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(lockDir, 'machine.lock');
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
  try {
    await Promise.all(worktreeRoots.map((root) => mkdir(root, { recursive: true })));
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const opId = 'cross-worktree-single-use-operation';
    const runId = 'cross-wt-run';
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'cross-worktree-fingerprint', activeStoryIds: new Set(['401']), orphanStoryIds: new Set(),
      knownFrameIds: new Set(), knownArchetypeIds: new Set(), approvedOperationIds: new Set(),
    };
    const nativeDispatchCounts = [0, 0];
    const requests = worktreeRoots.map((workspaceRoot, index) => {
      const outputDir = publishingOutputDir(workspaceRoot, runId);
      const claim = makeAdmissionClaim({
        jobId: 'cross-worktree-shared-job', operationId: opId, sourceSha256: docxSha,
        documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
        expectedVersion: 1, planVersion: 1, outputScope: outputDir,
      });
      return executeNativePublishingPipeline({
        jobId: 'cross-worktree-shared-job', docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
        expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: opId,
        approval: signApproval({
          jobId: 'cross-worktree-shared-job', operationId: opId, sourceDocxSha256: docxSha,
          documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
          expectedVersion: 1, planVersion: 1, outputScope: outputDir,
        }),
        admissionClaim: claim,
        options: {
          workspaceRoot, outputDir, runId,
          admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])), jobLifecycleHooks: makeTestJobLifecycleHooks(),
          runner: async (input) => {
            nativeDispatchCounts[index] += 1;
            return host.runDispatch(input);
          },
        },
      });
    });
    const outcomes = await Promise.allSettled(requests);
    assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
    assert.equal(outcomes.filter((outcome) => outcome.status === 'rejected').length, 1);
    assert.equal(nativeDispatchCounts.filter((count) => count > 0).length, 1);
    assert.equal(host.app.documents.length, 0);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine: interrupted target cleanup records a barrier and retains the host lock', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-interrupted-close-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  const lockPath = path.join(lockDir, 'machine.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = lockPath;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const runId = 'interrupted-close-run';
    const outputDir = publishingOutputDir(tempDir, runId);
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'synthetic-fingerprint', activeStoryIds: new Set(['401']), orphanStoryIds: new Set(),
      knownFrameIds: new Set(), knownArchetypeIds: new Set(), approvedOperationIds: new Set(),
    };
    const recoveryStore = new DurableRecoveryStore(tempDir);
    const runner = async (input: Parameters<typeof host.runDispatch>[0]) => {
      if (input.params.operation === 'close-target-document') {
        return { stdout: '', resultJson: '', parsedResult: { ok: false, error: 'synthetic interrupted close' },
          durationMs: 0, paramsPath: '', resultPath: '', bootstrapPath: '', heartbeatPath: '' };
      }
      return host.runDispatch(input);
    };
    const opId = 'synthetic-close-approval';
    const claim = makeAdmissionClaim({
      jobId: 'interrupted-close', operationId: opId, sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
      expectedVersion: 1, planVersion: 1, outputScope: outputDir,
    });
    await assert.rejects(executeNativePublishingPipeline({
      jobId: 'interrupted-close', docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
      expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: opId,
      approval: signApproval({
        jobId: 'interrupted-close', operationId: opId, sourceDocxSha256: docxSha,
        documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
        expectedVersion: 1, planVersion: 1, outputScope: outputDir,
      }),
      admissionClaim: claim,
      options: { workspaceRoot: tempDir, outputDir, runId, runner, recoveryStore, admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])) , jobLifecycleHooks: makeTestJobLifecycleHooks()},
    }), /Failed to safely close target document/);
    assert.equal((await recoveryStore.getJobRecord('interrupted-close'))?.barrierActive, true);
    assert.ok(await readFile(lockPath, 'utf8'));
    assert.ok(host.app.documents.length >= 1);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine E2E: refuses execution if host has open user documents', async () => {
  const fakeUserDoc = { id: 999, name: 'SecretUnsavedUserWork.indd', saved: false, modified: true };
  const host = createMockExtendScriptHost([fakeUserDoc]);
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-e2e-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(lockDir, 'machine-wide-test.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const opId = 'op-refusal-docs';
    const runId = 'refusal-docs-run';
    const outputDir = publishingOutputDir(tempDir, runId);
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-issue-2026',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };
    const claim = makeAdmissionClaim({
      jobId: 'job-refusal-docs', operationId: opId, sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
      expectedVersion: 1, planVersion: 1, outputScope: outputDir,
    });

    await assert.rejects(
      async () => {
        await executeNativePublishingPipeline({
          jobId: 'job-refusal-docs',
          docxPath: sourceDocxPath,
          targetStoryId: '401',
          semanticContext,
          expectedVersion: 1,
          currentPlanVersion: 1,
          approvedOperationId: opId,
          approval: signApproval({
            jobId: 'job-refusal-docs', operationId: opId, sourceDocxSha256: docxSha,
            documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
            expectedVersion: 1, planVersion: 1, outputScope: outputDir,
          }),
          admissionClaim: claim,
          options: {
            workspaceRoot: tempDir, outputDir, runId,
            runner: host.runDispatch,
            admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])), jobLifecycleHooks: makeTestJobLifecycleHooks(),
            durableLockOptions: { lockFilePath: path.join(lockDir, 'e2e-host.lock') },
          },
        });
      },
      (err: any) => {
        assert(err.message.includes('Refusing publish: Adobe InDesign host has 1 open document(s)'));
        return true;
      },
    );

    assert.equal(host.documents.length, 1);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine E2E: refuses execution if host is in modal state', async () => {
  const host = createMockExtendScriptHost([], true);
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-e2e-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(lockDir, 'machine-wide-test.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const opId = 'op-refusal-modal';
    const runId = 'refusal-modal-run';
    const outputDir = publishingOutputDir(tempDir, runId);
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-issue-2026',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };
    const claim = makeAdmissionClaim({
      jobId: 'job-refusal-modal', operationId: opId, sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
      expectedVersion: 1, planVersion: 1, outputScope: outputDir,
    });

    await assert.rejects(
      async () => {
        await executeNativePublishingPipeline({
          jobId: 'job-refusal-modal',
          docxPath: sourceDocxPath,
          targetStoryId: '401',
          semanticContext,
          expectedVersion: 1,
          currentPlanVersion: 1,
          approvedOperationId: opId,
          approval: signApproval({
            jobId: 'job-refusal-modal', operationId: opId, sourceDocxSha256: docxSha,
            documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
            expectedVersion: 1, planVersion: 1, outputScope: outputDir,
          }),
          admissionClaim: claim,
          options: {
            workspaceRoot: tempDir, outputDir, runId,
            runner: host.runDispatch,
            admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])), jobLifecycleHooks: makeTestJobLifecycleHooks(),
            durableLockOptions: { lockFilePath: path.join(lockDir, 'e2e-host.lock') },
          },
        });
      },
      (err: any) => {
        assert(err.message.includes('Adobe InDesign host is currently in a modal state'));
        return true;
      },
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine E2E: refuses dispatch when modal observation becomes unavailable after the durable hook', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-e2e-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(lockDir, 'machine-wide-test.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');

  const operations: string[] = [];
  const failedStages: string[] = [];
  const runner: typeof host.runDispatch = async input => {
    operations.push(String(input.params.operation));
    const response = await host.runDispatch(input);
    if (operations.length === 2) delete response.parsedResult.host.modalObservation;
    return response;
  };
  const hooks = makeTestJobLifecycleHooks();
  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const opId = 'op-refusal-modal';
    const runId = 'refusal-modal-run';
    const outputDir = publishingOutputDir(tempDir, runId);
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-issue-2026',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };
    const claim = makeAdmissionClaim({
      jobId: 'job-refusal-modal', operationId: opId, sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
      expectedVersion: 1, planVersion: 1, outputScope: outputDir,
    });

    await assert.rejects(
      async () => {
        await executeNativePublishingPipeline({
          jobId: 'job-refusal-modal',
          docxPath: sourceDocxPath,
          targetStoryId: '401',
          semanticContext,
          expectedVersion: 1,
          currentPlanVersion: 1,
          approvedOperationId: opId,
          approval: signApproval({
            jobId: 'job-refusal-modal', operationId: opId, sourceDocxSha256: docxSha,
            documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
            expectedVersion: 1, planVersion: 1, outputScope: outputDir,
          }),
          admissionClaim: claim,
          options: {
            workspaceRoot: tempDir, outputDir, runId,
            runner,
            admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])), jobLifecycleHooks: { ...hooks, onFailed: ({ stage }) => { failedStages.push(stage); } },
            durableLockOptions: { lockFilePath: path.join(lockDir, 'e2e-host.lock') },
          },
        });
      },
      (err: any) => {
        assert(err.message.includes('HOST_MODAL_UNKNOWN'));
        return true;
      },
    );
    assert.deepEqual(operations, ['preflight-host', 'preflight-host']);
    assert.deepEqual(failedStages, ['dispatch-preflight']);
    assert.equal(host.documents.length, 0);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

for (const failingGate of [1, 2]) test(`Native Publishing Engine E2E: retains the host lock when observation ${failingGate} times out`, async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-e2e-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(lockDir, 'machine-wide-test.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');

  const operations: string[] = [];
  const failedStages: string[] = [];
  const runner: typeof host.runDispatch = async input => {
    operations.push(String(input.params.operation));
    const response = await host.runDispatch(input);
    if (operations.length === failingGate) throw new Error('synthetic host timeout after dispatch');
    return response;
  };
  const hooks = makeTestJobLifecycleHooks();
  const store = new DurableRecoveryStore(tempDir);
  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const opId = 'op-refusal-modal';
    const runId = 'refusal-modal-run';
    const outputDir = publishingOutputDir(tempDir, runId);
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-issue-2026',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };
    const claim = makeAdmissionClaim({
      jobId: 'job-refusal-modal', operationId: opId, sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
      expectedVersion: 1, planVersion: 1, outputScope: outputDir,
    });

    await assert.rejects(
      async () => {
        await executeNativePublishingPipeline({
          jobId: 'job-refusal-modal',
          docxPath: sourceDocxPath,
          targetStoryId: '401',
          semanticContext,
          expectedVersion: 1,
          currentPlanVersion: 1,
          approvedOperationId: opId,
          approval: signApproval({
            jobId: 'job-refusal-modal', operationId: opId, sourceDocxSha256: docxSha,
            documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
            expectedVersion: 1, planVersion: 1, outputScope: outputDir,
          }),
          admissionClaim: claim,
          options: {
            workspaceRoot: tempDir, outputDir, runId,
            runner,
            admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])), jobLifecycleHooks: { ...hooks, onUnknownOutcome: ({ stage }) => { failedStages.push(stage); } },
            recoveryStore: store,
            durableLockOptions: { lockFilePath: path.join(lockDir, 'e2e-host.lock') },
          },
        });
      },
      (err: any) => {
        assert(err.message.includes('synthetic host timeout'));
        return true;
      },
    );
    assert.deepEqual(operations, Array(failingGate).fill('preflight-host'));
    assert.deepEqual(failedStages, [failingGate === 1 ? 'host-preflight' : 'dispatch-preflight']);
    const lock = JSON.parse(await readFile(path.join(lockDir, 'machine-wide-test.lock'), 'utf8'));
    assert.equal(lock.state, 'reconciliation-required');
    const record = await store.getJobRecord('job-refusal-modal');
    assert.equal(record?.state, 'UNKNOWN_RECOVERY_BARRIER');
    assert.equal(record?.barrierActive, true);
    assert.equal(host.documents.length, 0);
    const lockFilePath = path.join(lockDir, 'machine-wide-test.lock');
    const lockId = lock.lockId as string;
    // Synthetic stopped-owner fixture. Production requires a real stopped owner.
    lock.pid = 99999999;
    await writeFile(lockFilePath, JSON.stringify(lock));
    const recovery = { recoveryStore: store, lockFilePath, runner: host.runDispatch };
    assert.equal((await reconcileJob('job-refusal-modal', recovery)).canReclaimLock, false);
    const operatorQuiescence = {
      jobId: 'job-refusal-modal', lockId, operatorId: 'synthetic-operator',
      method: 'manual-quit-and-relaunch' as const, confirmedAt: new Date().toISOString(),
      hostIdentity: lock.hostIdentity as string, hostName: host.app.name, hostVersion: host.app.version,
    };
    assert.equal((await reconcileJob('job-refusal-modal', {
      ...recovery, operatorQuiescence: { ...operatorQuiescence, hostIdentity: 'wrong-host' },
    })).canReclaimLock, false);
    const reconciled = await reconcileJob('job-refusal-modal', { ...recovery, operatorQuiescence });
    assert.equal(reconciled.status, 'reconciled-failure-cleaned', JSON.stringify(reconciled.details));
    assert.equal((await releaseReconciledHostLock('job-refusal-modal', lockId, recovery)).released, true);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine E2E: rejects orphan story (uc29) fail-closed', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-e2e-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(lockDir, 'machine-wide-test.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const opId = 'op-orphan-reject';
    const runId = 'orphan-reject-run';
    const outputDir = publishingOutputDir(tempDir, runId);
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-issue-2026',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };
    const claim = makeAdmissionClaim({
      jobId: 'job-orphan-reject', operationId: opId, sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint, targetStoryId: 'uc29',
      expectedVersion: 1, planVersion: 1, outputScope: outputDir,
    });

    await assert.rejects(
      async () => {
        await executeNativePublishingPipeline({
          jobId: 'job-orphan-reject',
          docxPath: sourceDocxPath,
          targetStoryId: 'uc29',
          semanticContext,
          expectedVersion: 1,
          currentPlanVersion: 1,
          approvedOperationId: opId,
          approval: signApproval({
            jobId: 'job-orphan-reject', operationId: opId, sourceDocxSha256: docxSha,
            documentFingerprint: semanticContext.fingerprint, targetStoryId: 'uc29',
            expectedVersion: 1, planVersion: 1, outputScope: outputDir,
          }),
          admissionClaim: claim,
          options: {
            workspaceRoot: tempDir, outputDir, runId,
            runner: host.runDispatch,
            admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])), jobLifecycleHooks: makeTestJobLifecycleHooks(),
            durableLockOptions: { lockFilePath: path.join(lockDir, 'e2e-host.lock') },
          },
        });
      },
      (err: any) => {
        assert(err.message.includes('YETIM_OYKU_HEDEFLENDI'));
        return true;
      },
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine CLI: runNativePublishingCli requires admission claim and writes manifest.json', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-cli-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(lockDir, 'machine-wide-test.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const runId = 'cli-test-run-001';
    const jobId = 'job-cli-001';
    const opId = 'cli-approved-op';
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
    const outputDir = publishingOutputDir(tempDir, 'cli-output');
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-cli-verified',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };
    const signedApproval = signApproval({
      jobId, operationId: opId, sourceDocxSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint, targetStoryId: 'auto',
      expectedVersion: 1, planVersion: 1, outputScope: outputDir,
    });
    const claim = makeAdmissionClaim({
      jobId, operationId: opId, sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint, targetStoryId: 'auto',
      expectedVersion: 1, planVersion: 1, outputScope: outputDir,
    });
    const verifier = makeClaimVerifier(new Set([claim.claimId]));

    // Fails closed without admission claim
    await assert.rejects(
      runNativePublishingCli(
        ['--docx', sourceDocxPath, '--run-id', runId, '--output-dir', outputDir],
        { workspaceRoot: tempDir, runner: host.runDispatch, printStdout: false, approval: signedApproval },
      ),
      /ERR_ADMISSION_CLAIM_REQUIRED/,
    );

    const result = await runNativePublishingCli(
      [
        '--docx', sourceDocxPath,
        '--run-id', runId,
        '--output-dir', outputDir,
        '--preset', '[High Quality Print]',
      ],
      {
        workspaceRoot: tempDir,
        runner: host.runDispatch,
        printStdout: false,
        jobId,
        semanticContext,
        approval: signedApproval,
        admissionClaim: claim,
        admissionClaimVerifier: verifier, jobLifecycleHooks: makeTestJobLifecycleHooks(),
      },
    );

    assert.equal(result.receipt.ok, true);
    assert.equal(result.receipt.runId, runId);
    assert.equal(result.receipt.derivativeIndd.reopenVerified, true);
    assert.equal(result.receipt.host.postCloseDocumentCount, 0);

    const manifestPath = path.join(result.runDir, 'manifest.json');
    assert.equal(result.manifestPath, manifestPath);
    const manifestRaw = await readFile(manifestPath, 'utf8');
    const manifest = JSON.parse(manifestRaw);
    assert.equal(manifest.status, 'native-publishing-complete');
    assert.equal(manifest.receipt.jobId, jobId);
    assert.equal(manifest.receipt.provenanceDigest, result.receipt.provenanceDigest);

    const inddStat = await readFile(result.receipt.derivativeIndd.path);
    assert(inddStat.length > 0);
    const pdfStat = await readFile(result.receipt.pdfProof.path);
    assert(pdfStat.length > 0);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine: protects templateInddPath in sourceFilesToProtect from in-place mutation', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-tmpl-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(lockDir, 'machine-wide-test.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');
  const templatePath = path.join(tempDir, 'template.indd');

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);

    const initialTemplateBytes = Buffer.from('MOCK-TEMPLATE-INDD-CONTENT-BEFORE-RUN');
    await writeFile(templatePath, initialTemplateBytes);
    const templateSha256Before = sha256Hex(initialTemplateBytes);

    const opId = 'op-template-approved-1';
    const runId = 'template-run-001';
    const outputDir = publishingOutputDir(tempDir, 'template-output');
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-template-issue',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };
    const claim = makeAdmissionClaim({
      jobId: 'job-template-001', operationId: opId, sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
      expectedVersion: 1, planVersion: 1, outputScope: outputDir,
    });

    const receipt = await executeNativePublishingPipeline({
      jobId: 'job-template-001',
      docxPath: sourceDocxPath,
      targetStoryId: '401',
      semanticContext,
      templateInddPath: templatePath,
      expectedVersion: 1,
      currentPlanVersion: 1,
      approvedOperationId: opId,
      approval: signApproval({
        jobId: 'job-template-001', operationId: opId, sourceDocxSha256: docxSha,
        templateInddSha256: templateSha256Before,
        documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
        expectedVersion: 1, planVersion: 1, outputScope: outputDir,
      }),
      admissionClaim: claim,
      options: {
        workspaceRoot: tempDir,
        outputDir,
        runId,
        runner: host.runDispatch,
        admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])), jobLifecycleHooks: makeTestJobLifecycleHooks(),
        durableLockOptions: { lockFilePath: path.join(lockDir, 'template-host.lock') },
      },
    });

    assert.equal(receipt.ok, true);
    assert.equal(receipt.derivativeIndd.reopenVerified, true);
    assert.equal(receipt.host.postCloseDocumentCount, 0);

    const templateBytesAfter = await readFile(templatePath);
    const templateSha256After = sha256Hex(templateBytesAfter);
    assert.equal(templateSha256After, templateSha256Before);
    assert.deepEqual(templateBytesAfter, initialTemplateBytes);

    assert.notEqual(receipt.derivativeIndd.path, templatePath);
    assert(receipt.derivativeIndd.path.endsWith('.indd'));

    const manifestRaw = await readFile(path.join(receipt.runDir, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw);
    assert.equal(manifest.status, 'native-publishing-complete');
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('R04: claim store rejects arbitrary symlink ancestors while allowing macOS /var system symlink', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-r04-sym-')));
  const sourceDocxPath = path.join(tempDir, 'article.docx');
  const prevLockPath = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-r04-sym',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(),
      knownFrameIds: new Set(),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };

    // 1. Arbitrary symlink ancestor must still be rejected
    const realLockDir = path.join(tempDir, 'real-locks');
    await mkdir(realLockDir, { mode: 0o700 });
    const symlinkLockDir = path.join(tempDir, 'symlink-locks');
    await symlink(realLockDir, symlinkLockDir);
    process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(symlinkLockDir, 'machine.lock');

    const badRunId = 'r04-bad-symlink';
    const badOutputDir = publishingOutputDir(tempDir, badRunId);
    const badClaim = makeAdmissionClaim({
      jobId: 'job-r04-bad-sym', operationId: 'op-r04-bad-sym', sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
      expectedVersion: 1, planVersion: 1, outputScope: badOutputDir,
    });
    await assert.rejects(executeNativePublishingPipeline({
      jobId: 'job-r04-bad-sym', docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
      expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: 'op-r04-bad-sym',
      approval: signApproval({
        jobId: 'job-r04-bad-sym', operationId: 'op-r04-bad-sym', sourceDocxSha256: docxSha,
        documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
        expectedVersion: 1, planVersion: 1, outputScope: badOutputDir,
      }),
      admissionClaim: badClaim,
      options: {
        workspaceRoot: tempDir, outputDir: badOutputDir, runId: badRunId,
        runner: host.runDispatch,
        admissionClaimVerifier: makeClaimVerifier(new Set([badClaim.claimId])), jobLifecycleHooks: makeTestJobLifecycleHooks(),
      },
    }), /NATIVE_JOB_CLAIM_STORE_UNSAFE.*symlink ancestor is forbidden/);

    // 2. On macOS, /var/... path (passing through root-owned /var -> /private/var) must be accepted
    if (process.platform === 'darwin' && realLockDir.startsWith('/private/var/')) {
      const varAliasedLockDir = realLockDir.slice('/private'.length);
      process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(varAliasedLockDir, 'machine.lock');
      const okRunId = 'r04-darwin-var-ok';
      const okOutputDir = publishingOutputDir(tempDir, okRunId);
      const okClaim = makeAdmissionClaim({
        jobId: 'job-r04-var-ok', operationId: 'op-r04-var-ok', sourceSha256: docxSha,
        documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
        expectedVersion: 1, planVersion: 1, outputScope: okOutputDir,
      });
      const receipt = await executeNativePublishingPipeline({
        jobId: 'job-r04-var-ok', docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
        expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: 'op-r04-var-ok',
        approval: signApproval({
          jobId: 'job-r04-var-ok', operationId: 'op-r04-var-ok', sourceDocxSha256: docxSha,
          documentFingerprint: semanticContext.fingerprint, targetStoryId: '401',
          expectedVersion: 1, planVersion: 1, outputScope: okOutputDir,
        }),
        admissionClaim: okClaim,
        options: {
          workspaceRoot: tempDir, outputDir: okOutputDir, runId: okRunId,
          runner: host.runDispatch,
          admissionClaimVerifier: makeClaimVerifier(new Set([okClaim.claimId])), jobLifecycleHooks: makeTestJobLifecycleHooks(),
        },
      });
      assert.equal(receipt.ok, true);
    }
  } finally {
    if (prevLockPath === undefined) {
      delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    } else {
      process.env.FOLIOWEAVE_HOST_LOCK_PATH = prevLockPath;
    }
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Post-close template mutation records UNKNOWN_RECOVERY_BARRIER, invokes onUnknownOutcome, and retains host lock in reconciliation-required', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-template-mut-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  const lockFilePath = path.join(lockDir, 'machine.lock');
  const prevLockPath = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = lockFilePath;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    const sourceDocxPath = path.join(tempDir, 'article.docx');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);

    const templatePath = path.join(tempDir, 'source-template.indd');
    const initialTemplateBytes = Buffer.from('IMMUTABLE-TEMPLATE-BYTES-V1');
    await writeFile(templatePath, initialTemplateBytes);
    const templateSha = sha256Hex(initialTemplateBytes);

    const jobId = 'job-template-mutation-barrier';
    const opId = 'op-template-mutation-barrier';
    const runId = 'run-template-mutation-barrier';
    const outputDir = publishingOutputDir(tempDir, runId);
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-template-mut',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };
    const claim = makeAdmissionClaim({
      jobId,
      operationId: opId,
      sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint,
      targetStoryId: '401',
      expectedVersion: 1,
      planVersion: 1,
      outputScope: outputDir,
    });

    const unknownEvents: Array<{ jobId: string; error: string; stage: string }> = [];
    const baseHooks = makeTestJobLifecycleHooks();
    const hooks: NativeJobLifecycleHooks = {
      ...baseHooks,
      async onUnknownOutcome(ev) {
        unknownEvents.push(ev);
      },
    };
    const recoveryStore = new DurableRecoveryStore(tempDir);

    const mutatingRunner: typeof host.runDispatch = async (input) => {
      const res = await host.runDispatch(input);
      if (input.stepName === 'safe-close-target-document') {
        await writeFile(templatePath, Buffer.from('TAMPERED-TEMPLATE-BYTES-V2'));
      }
      return res;
    };

    await assert.rejects(
      () => executeNativePublishingPipeline({
        jobId,
        docxPath: sourceDocxPath,
        templateInddPath: templatePath,
        targetStoryId: '401',
        semanticContext,
        expectedVersion: 1,
        currentPlanVersion: 1,
        approvedOperationId: opId,
        approval: signApproval({
          jobId,
          operationId: opId,
          sourceDocxSha256: docxSha,
          templateInddSha256: templateSha,
          documentFingerprint: semanticContext.fingerprint,
          targetStoryId: '401',
          expectedVersion: 1,
          planVersion: 1,
          outputScope: outputDir,
        }),
        admissionClaim: claim,
        options: {
          workspaceRoot: tempDir,
          outputDir,
          runId,
          runner: mutatingRunner,
          recoveryStore,
          admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])),
          jobLifecycleHooks: hooks,
        },
      }),
      /TEMPLATE MUTATION DETECTED/,
    );

    const record = await recoveryStore.getJobRecord(jobId);
    assert.equal(record?.state, 'UNKNOWN_RECOVERY_BARRIER');
    assert.equal(unknownEvents.length, 1);
    assert.equal(unknownEvents[0]?.stage, 'source-immutability-check');

    const lockOnDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(lockOnDisk.jobId, jobId);
    assert.equal(lockOnDisk.state, 'reconciliation-required');
  } finally {
    if (prevLockPath === undefined) delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    else process.env.FOLIOWEAVE_HOST_LOCK_PATH = prevLockPath;
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Post-close DOCX and composed IDML mutations each record UNKNOWN_RECOVERY_BARRIER, invoke onUnknownOutcome, and retain host lock in reconciliation-required', async () => {
  for (const mutateTarget of ['docx', 'composed-idml'] as const) {
    const host = createMockExtendScriptHost();
    const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), `fw-pub-${mutateTarget}-mut-`)));
    const lockDir = path.join(tempDir, 'locks');
    await mkdir(lockDir, { mode: 0o700 });
    const lockFilePath = path.join(lockDir, 'machine.lock');
    const prevLockPath = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    process.env.FOLIOWEAVE_HOST_LOCK_PATH = lockFilePath;
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

    try {
      const pair = await buildTurkishMultiPageSyntheticPair({ planRevision: 1 });
      const composedReport = await inspectIdmlBuffer(pair.composedIdmlBuffer, {
        fileId: `composed-${mutateTarget}`,
        fileName: 'composed.idml',
      });
      const docxPath = path.join(tempDir, 'source.docx');
      const composedIdmlPath = path.join(tempDir, 'composed.idml');
      await writeFile(docxPath, pair.docxBuffer);
      await writeFile(composedIdmlPath, pair.composedIdmlBuffer);

      const jobId = `job-${mutateTarget}-mut-barrier`;
      const opId = `op-${mutateTarget}-mut-barrier`;
      const runId = `run-${mutateTarget}-mut-barrier`;
      const outputDir = publishingOutputDir(tempDir, runId);
      const semanticContext: SemanticDocumentContext = {
        fingerprint: composedReport.documentFingerprint,
        activeStoryIds: new Set(['u201']),
        orphanStoryIds: new Set(),
        knownFrameIds: new Set(['tf_article_1']),
        knownArchetypeIds: new Set(),
        approvedOperationIds: new Set(),
      };
      const baseClaim = makeAdmissionClaim({
        jobId,
        operationId: opId,
        sourceSha256: pair.docxSha256,
        documentFingerprint: semanticContext.fingerprint,
        targetStoryId: 'u201',
        expectedVersion: 1,
        planVersion: 1,
        outputScope: outputDir,
      });
      const claim: AdmissionClaimBinding = {
        ...baseClaim,
        composedIdmlSha256: pair.composedIdmlSha256,
        nativePublishScope: {
          ...baseClaim.nativePublishScope!,
          composedIdmlSha256: pair.composedIdmlSha256,
        },
      };

      const unknownEvents: Array<{ jobId: string; error: string; stage: string }> = [];
      const baseHooks = makeTestJobLifecycleHooks();
      const hooks: NativeJobLifecycleHooks = {
        ...baseHooks,
        async onUnknownOutcome(ev) {
          unknownEvents.push(ev);
        },
      };
      const recoveryStore = new DurableRecoveryStore(tempDir);

      const mutatingRunner: typeof host.runDispatch = async (input) => {
        const res = await host.runDispatch(input);
        if (input.stepName === 'safe-close-target-document') {
          if (mutateTarget === 'docx') {
            await writeFile(docxPath, Buffer.concat([pair.docxBuffer, Buffer.from('TAMPER')]));
          } else {
            await writeFile(composedIdmlPath, Buffer.concat([pair.composedIdmlBuffer, Buffer.from('TAMPER')]));
          }
        }
        return res;
      };

      await assert.rejects(
        () => executeNativePublishingPipeline({
          jobId,
          docxPath,
          composedIdmlPath,
          overflowLayout: pair.overflowLayout,
          targetStoryId: 'u201',
          semanticContext,
          expectedVersion: 1,
          currentPlanVersion: 1,
          approvedOperationId: opId,
          approval: signApproval({
            jobId,
            operationId: opId,
            sourceDocxSha256: pair.docxSha256,
            composedIdmlSha256: pair.composedIdmlSha256,
            documentFingerprint: semanticContext.fingerprint,
            targetStoryId: 'u201',
            expectedVersion: 1,
            planVersion: 1,
            outputScope: outputDir,
          }),
          admissionClaim: claim,
          options: {
            workspaceRoot: tempDir,
            outputDir,
            runId,
            runner: mutatingRunner,
            recoveryStore,
            composedVerificationMode: 'synthetic-harness',
            pdfInspector: async (pdfPath: string) => ({
              ...(await inspectExportedPdfFile(pdfPath, { searchDirs: [], allowDiagnosticFallback: true })),
              extractionMethod: 'ci-poppler-equivalent-inspector',
            }),
            admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])),
            jobLifecycleHooks: hooks,
          },
        }),
        mutateTarget === 'docx'
          ? /SOURCE MUTATION DETECTED: Source DOCX/
          : /SOURCE MUTATION DETECTED: Composed IDML/,
      );

      const record = await recoveryStore.getJobRecord(jobId);
      assert.equal(record?.state, 'UNKNOWN_RECOVERY_BARRIER');
      assert.equal(unknownEvents.length, 1);
      assert.equal(unknownEvents[0]?.stage, 'source-immutability-check');

      const lockOnDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
      assert.equal(lockOnDisk.jobId, jobId);
      assert.equal(lockOnDisk.state, 'reconciliation-required');
    } finally {
      if (prevLockPath === undefined) delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
      else process.env.FOLIOWEAVE_HOST_LOCK_PATH = prevLockPath;
      host.cleanup();
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

test('Post-close non-zero postCloseCount records UNKNOWN_RECOVERY_BARRIER, invokes onUnknownOutcome, and retains host lock in reconciliation-required', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-leaked-doc-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  const lockFilePath = path.join(lockDir, 'machine.lock');
  const prevLockPath = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = lockFilePath;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    const sourceDocxPath = path.join(tempDir, 'article.docx');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);

    const jobId = 'job-leaked-doc-barrier';
    const opId = 'op-leaked-doc-barrier';
    const runId = 'run-leaked-doc-barrier';
    const outputDir = publishingOutputDir(tempDir, runId);
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-leaked-doc',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };
    const claim = makeAdmissionClaim({
      jobId,
      operationId: opId,
      sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint,
      targetStoryId: '401',
      expectedVersion: 1,
      planVersion: 1,
      outputScope: outputDir,
    });

    const unknownEvents: Array<{ jobId: string; error: string; stage: string }> = [];
    const baseHooks = makeTestJobLifecycleHooks();
    const hooks: NativeJobLifecycleHooks = {
      ...baseHooks,
      async onUnknownOutcome(ev) {
        unknownEvents.push(ev);
      },
    };
    const recoveryStore = new DurableRecoveryStore(tempDir);

    const leakingRunner: typeof host.runDispatch = async (input) => {
      const res = await host.runDispatch(input);
      if (input.stepName === 'safe-close-target-document') {
        return {
          ...res,
          parsedResult: {
            ...res.parsedResult,
            remainingDocumentCount: 1,
          },
        };
      }
      return res;
    };

    await assert.rejects(
      () => executeNativePublishingPipeline({
        jobId,
        docxPath: sourceDocxPath,
        targetStoryId: '401',
        semanticContext,
        expectedVersion: 1,
        currentPlanVersion: 1,
        approvedOperationId: opId,
        approval: signApproval({
          jobId,
          operationId: opId,
          sourceDocxSha256: docxSha,
          documentFingerprint: semanticContext.fingerprint,
          targetStoryId: '401',
          expectedVersion: 1,
          planVersion: 1,
          outputScope: outputDir,
        }),
        admissionClaim: claim,
        options: {
          workspaceRoot: tempDir,
          outputDir,
          runId,
          runner: leakingRunner,
          recoveryStore,
          admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])),
          jobLifecycleHooks: hooks,
        },
      }),
      /Host cleanup failed: 1 document\(s\) remained open after close/,
    );

    const record = await recoveryStore.getJobRecord(jobId);
    assert.equal(record?.state, 'UNKNOWN_RECOVERY_BARRIER');
    assert.equal(unknownEvents.length, 1);
    assert.equal(unknownEvents[0]?.stage, 'target-cleanup-incomplete');

    const lockOnDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(lockOnDisk.jobId, jobId);
    assert.equal(lockOnDisk.state, 'reconciliation-required');
  } finally {
    if (prevLockPath === undefined) delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    else process.env.FOLIOWEAVE_HOST_LOCK_PATH = prevLockPath;
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Post-dispatch E2E Case 1: error after response-received retains lock in reconciliation-required and blocks restart/replay', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-postresp-err-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  const lockFilePath = path.join(lockDir, 'machine.lock');
  const prevLockPath = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = lockFilePath;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    const sourceDocxPath = path.join(tempDir, 'article.docx');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);

    const jobId = 'job-post-response-err-case1';
    const opId = 'op-post-response-err-case1';
    const runId = 'run-post-response-err-case1';
    const outputDir = publishingOutputDir(tempDir, runId);
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-post-response-case1',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };
    const claim = makeAdmissionClaim({
      jobId,
      operationId: opId,
      sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint,
      targetStoryId: '401',
      expectedVersion: 1,
      planVersion: 1,
      outputScope: outputDir,
    });
    const baseHooks = makeTestJobLifecycleHooks();
    const primaryError = new Error('POST_RESPONSE_SUCCEEDED_HOOK_FAILED');
    let dispatchCalls = 0;
    const countingRunner: typeof host.runDispatch = async (input) => {
      dispatchCalls += 1;
      return host.runDispatch(input);
    };

    const request = {
      jobId,
      docxPath: sourceDocxPath,
      targetStoryId: '401',
      semanticContext,
      expectedVersion: 1,
      currentPlanVersion: 1,
      approvedOperationId: opId,
      approval: signApproval({
        jobId,
        operationId: opId,
        sourceDocxSha256: docxSha,
        documentFingerprint: semanticContext.fingerprint,
        targetStoryId: '401',
        expectedVersion: 1,
        planVersion: 1,
        outputScope: outputDir,
      }),
      admissionClaim: claim,
      options: {
        workspaceRoot: tempDir,
        outputDir,
        runId,
        runner: countingRunner,
        recoveryStore: new DurableRecoveryStore(tempDir),
        admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])),
        jobLifecycleHooks: {
          ...baseHooks,
          async onSucceeded() {
            throw primaryError;
          },
        },
      },
    };

    await assert.rejects(() => executeNativePublishingPipeline(request), (err: unknown) => {
      assert.equal(err, primaryError);
      return true;
    });

    const dispatchesBeforeRestart = dispatchCalls;
    const lockOnDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(lockOnDisk.jobId, jobId);
    assert.equal(lockOnDisk.state, 'reconciliation-required');

    // Simulated restart: reopen durable recovery store + dead PID lock check + replay refusal.
    const reopenedStore = new DurableRecoveryStore(tempDir);
    const reopenedRecord = await reopenedStore.getJobRecord(jobId);
    assert.equal(reopenedRecord?.state, 'COMPLETED');
    await writeFile(lockFilePath, JSON.stringify({
      ...lockOnDisk,
      pid: 99999999,
      heartbeatAt: new Date(Date.now() - 3_600_000).toISOString(),
    }));
    await assert.rejects(
      () => acquireDurableHostLock('restarted-job-case1', {
        lockFilePath,
        heartbeatIntervalMs: 0,
        reconcileStaleLock: async () => true,
      }),
      (err: unknown) => {
        assert(err instanceof HostLockConflictError);
        assert.equal(err.reason, 'dispatched-recovery-barrier');
        return true;
      },
    );
    await assert.rejects(() => executeNativePublishingPipeline(request), /NATIVE_JOB_REPLAY_REFUSED/);
    assert.equal(dispatchCalls, dispatchesBeforeRestart);
  } finally {
    if (prevLockPath === undefined) delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    else process.env.FOLIOWEAVE_HOST_LOCK_PATH = prevLockPath;
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Post-dispatch E2E Case 2: thrown post-close verifyAndHashRegularFile establishes barrier, retains lock, and blocks restart/replay', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-verify-throw-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  const lockFilePath = path.join(lockDir, 'machine.lock');
  const prevLockPath = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = lockFilePath;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    const sourceDocxPath = path.join(tempDir, 'article.docx');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);

    const templatePath = path.join(tempDir, 'source-template.indd');
    const templateBytes = Buffer.from('IMMUTABLE-TEMPLATE-BEFORE-UNLINK');
    await writeFile(templatePath, templateBytes);
    const templateSha = sha256Hex(templateBytes);

    const jobId = 'job-verify-throw-case2';
    const opId = 'op-verify-throw-case2';
    const runId = 'run-verify-throw-case2';
    const outputDir = publishingOutputDir(tempDir, runId);
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-verify-throw-case2',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };
    const claim = makeAdmissionClaim({
      jobId,
      operationId: opId,
      sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint,
      targetStoryId: '401',
      expectedVersion: 1,
      planVersion: 1,
      outputScope: outputDir,
    });
    const unknownEvents: Array<{ jobId: string; error: string; stage: string }> = [];
    const baseHooks = makeTestJobLifecycleHooks();
    let dispatchCalls = 0;
    const unlinkingRunner: typeof host.runDispatch = async (input) => {
      dispatchCalls += 1;
      const res = await host.runDispatch(input);
      if (input.stepName === 'safe-close-target-document') {
        // Delete template so post-close verifyAndHashRegularFile throws ENOENT.
        await unlink(templatePath);
      }
      return res;
    };

    const request = {
      jobId,
      docxPath: sourceDocxPath,
      templateInddPath: templatePath,
      targetStoryId: '401',
      semanticContext,
      expectedVersion: 1,
      currentPlanVersion: 1,
      approvedOperationId: opId,
      approval: signApproval({
        jobId,
        operationId: opId,
        sourceDocxSha256: docxSha,
        templateInddSha256: templateSha,
        documentFingerprint: semanticContext.fingerprint,
        targetStoryId: '401',
        expectedVersion: 1,
        planVersion: 1,
        outputScope: outputDir,
      }),
      admissionClaim: claim,
      options: {
        workspaceRoot: tempDir,
        outputDir,
        runId,
        runner: unlinkingRunner,
        recoveryStore: new DurableRecoveryStore(tempDir),
        admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])),
        jobLifecycleHooks: {
          ...baseHooks,
          async onUnknownOutcome(ev: { jobId: string; error: string; stage: string }) {
            unknownEvents.push(ev);
          },
        },
      },
    };

    await assert.rejects(() => executeNativePublishingPipeline(request), (err: unknown) => {
      assert.equal((err as NodeJS.ErrnoException)?.code, 'ENOENT');
      const diag = (err as { barrierDiagnostics?: PostDispatchBarrierDiagnostics }).barrierDiagnostics;
      assert.equal(diag?.recoveryBarrierPersisted, true);
      assert.equal(diag?.unknownOutcomeNotified, true);
      assert.equal(diag?.hostLockEscalated, true);
      assert.equal(diag?.hostLockStateAfter, 'reconciliation-required');
      return true;
    });

    assert.equal(unknownEvents.length, 1);
    assert.equal(unknownEvents[0]?.stage, 'source-immutability-check');
    const dispatchesBeforeRestart = dispatchCalls;

    // Simulated restart: reopen durable store and verify barrier + lock + replay refusal.
    const reopenedStore = new DurableRecoveryStore(tempDir);
    const record = await reopenedStore.getJobRecord(jobId);
    assert.equal(record?.state, 'UNKNOWN_RECOVERY_BARRIER');
    assert.equal(record?.barrierActive, true);
    assert.throws(() => assertNoAutoRetryAllowed(record), /AUTO_RETRY_FORBIDDEN_RECOVERY_BARRIER/);

    const lockOnDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(lockOnDisk.jobId, jobId);
    assert.equal(lockOnDisk.state, 'reconciliation-required');
    await writeFile(lockFilePath, JSON.stringify({
      ...lockOnDisk,
      pid: 99999999,
      heartbeatAt: new Date(Date.now() - 3_600_000).toISOString(),
    }));
    await assert.rejects(
      () => acquireDurableHostLock('restarted-job-case2', {
        lockFilePath,
        heartbeatIntervalMs: 0,
        reconcileStaleLock: async () => true,
      }),
      (err: unknown) => {
        assert(err instanceof HostLockConflictError);
        assert.equal(err.reason, 'dispatched-recovery-barrier');
        return true;
      },
    );
    await writeFile(templatePath, templateBytes);
    await assert.rejects(() => executeNativePublishingPipeline(request), /NATIVE_JOB_REPLAY_REFUSED/);
    assert.equal(dispatchCalls, dispatchesBeforeRestart);
  } finally {
    if (prevLockPath === undefined) delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    else process.env.FOLIOWEAVE_HOST_LOCK_PATH = prevLockPath;
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Post-dispatch E2E Case 3: UNKNOWN_RECOVERY_BARRIER persistence failure preserves primary error, does not claim barrier, retains lock, and blocks restart/replay', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-store-fail-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  const lockFilePath = path.join(lockDir, 'machine.lock');
  const prevLockPath = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = lockFilePath;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    const sourceDocxPath = path.join(tempDir, 'article.docx');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);

    const templatePath = path.join(tempDir, 'source-template.indd');
    const templateBytes = Buffer.from('IMMUTABLE-TEMPLATE-CASE3');
    await writeFile(templatePath, templateBytes);
    const templateSha = sha256Hex(templateBytes);

    const jobId = 'job-store-fail-case3';
    const opId = 'op-store-fail-case3';
    const runId = 'run-store-fail-case3';
    const outputDir = publishingOutputDir(tempDir, runId);
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-store-fail-case3',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };
    const claim = makeAdmissionClaim({
      jobId,
      operationId: opId,
      sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint,
      targetStoryId: '401',
      expectedVersion: 1,
      planVersion: 1,
      outputScope: outputDir,
    });

    class FailingBarrierRecoveryStore extends DurableRecoveryStore {
      override async recordTransition(
        id: string,
        state: Parameters<DurableRecoveryStore['recordTransition']>[1],
        metadata?: Parameters<DurableRecoveryStore['recordTransition']>[2],
      ) {
        if (state === 'UNKNOWN_RECOVERY_BARRIER') {
          throw new Error('DISK_FULL_BARRIER_WRITE_FAILED');
        }
        return super.recordTransition(id, state, metadata);
      }
    }

    const unknownEvents: Array<{ jobId: string; error: string; stage: string }> = [];
    const baseHooks = makeTestJobLifecycleHooks();
    let dispatchCalls = 0;
    const mutatingRunner: typeof host.runDispatch = async (input) => {
      dispatchCalls += 1;
      const res = await host.runDispatch(input);
      if (input.stepName === 'safe-close-target-document') {
        await writeFile(templatePath, Buffer.from('MUTATED-TEMPLATE-CASE3'));
      }
      return res;
    };

    const request = {
      jobId,
      docxPath: sourceDocxPath,
      templateInddPath: templatePath,
      targetStoryId: '401',
      semanticContext,
      expectedVersion: 1,
      currentPlanVersion: 1,
      approvedOperationId: opId,
      approval: signApproval({
        jobId,
        operationId: opId,
        sourceDocxSha256: docxSha,
        templateInddSha256: templateSha,
        documentFingerprint: semanticContext.fingerprint,
        targetStoryId: '401',
        expectedVersion: 1,
        planVersion: 1,
        outputScope: outputDir,
      }),
      admissionClaim: claim,
      options: {
        workspaceRoot: tempDir,
        outputDir,
        runId,
        runner: mutatingRunner,
        recoveryStore: new FailingBarrierRecoveryStore(tempDir),
        admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])),
        jobLifecycleHooks: {
          ...baseHooks,
          async onUnknownOutcome(ev: { jobId: string; error: string; stage: string }) {
            unknownEvents.push(ev);
          },
        },
      },
    };

    await assert.rejects(() => executeNativePublishingPipeline(request), (err: unknown) => {
      assert(err instanceof Error);
      assert.match(err.message, /TEMPLATE MUTATION DETECTED/);
      const diag = (err as { barrierDiagnostics?: PostDispatchBarrierDiagnostics }).barrierDiagnostics;
      assert.equal(diag?.recoveryBarrierPersisted, false);
      assert.equal(diag?.recoveryBarrierError, 'DISK_FULL_BARRIER_WRITE_FAILED');
      assert.equal(diag?.unknownOutcomeNotified, true);
      assert.equal(diag?.hostLockEscalated, true);
      assert.equal(diag?.hostLockStateAfter, 'reconciliation-required');
      return true;
    });

    assert.equal(unknownEvents.length, 1);
    const dispatchesBeforeRestart = dispatchCalls;

    // Reopened store must NOT falsely claim UNKNOWN_RECOVERY_BARRIER was established;
    // it preserves the last valid durable state (EXECUTING).
    const reopenedStore = new DurableRecoveryStore(tempDir);
    const record = await reopenedStore.getJobRecord(jobId);
    assert.equal(record?.state, 'EXECUTING');
    assert.equal(record?.barrierActive, false);
    assert.equal(await reopenedStore.getActiveBarrier(jobId), null);

    // On-disk lock is reconciliation-required and explicitly records recoveryBarrierPersisted: false.
    const lockOnDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(lockOnDisk.jobId, jobId);
    assert.equal(lockOnDisk.state, 'reconciliation-required');
    assert.equal(lockOnDisk.details?.recoveryBarrierPersisted, false);
    assert.equal(lockOnDisk.details?.recoveryBarrierError, 'DISK_FULL_BARRIER_WRITE_FAILED');

    // Simulated restart: lock cannot be reclaimed, unauthorized reconciliation is blocked, and replay is refused.
    await writeFile(lockFilePath, JSON.stringify({
      ...lockOnDisk,
      pid: 99999999,
      heartbeatAt: new Date(Date.now() - 3_600_000).toISOString(),
    }));
    await assert.rejects(
      () => acquireDurableHostLock('restarted-job-case3', {
        lockFilePath,
        heartbeatIntervalMs: 0,
        reconcileStaleLock: async () => true,
      }),
      (err: unknown) => {
        assert(err instanceof HostLockConflictError);
        assert.equal(err.reason, 'dispatched-recovery-barrier');
        return true;
      },
    );
    const reconcileOutcome = await reconcileJob(jobId, { recoveryStore: reopenedStore, lockFilePath });
    assert.equal(reconcileOutcome.status, 'reconciliation-blocked');
    assert.equal(reconcileOutcome.canReclaimLock, false);

    await writeFile(templatePath, templateBytes);
    await assert.rejects(() => executeNativePublishingPipeline({
      ...request,
      options: { ...request.options, recoveryStore: reopenedStore },
    }), /NATIVE_JOB_REPLAY_REFUSED/);
    assert.equal(dispatchCalls, dispatchesBeforeRestart);
  } finally {
    if (prevLockPath === undefined) delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    else process.env.FOLIOWEAVE_HOST_LOCK_PATH = prevLockPath;
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Post-dispatch E2E Case 4: onUnknownOutcome callback failure preserves primary error, retains barrier/lock, and blocks restart/replay', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-hook-fail-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  const lockFilePath = path.join(lockDir, 'machine.lock');
  const prevLockPath = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = lockFilePath;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    const sourceDocxPath = path.join(tempDir, 'article.docx');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);

    const templatePath = path.join(tempDir, 'source-template.indd');
    const templateBytes = Buffer.from('IMMUTABLE-TEMPLATE-CASE4');
    await writeFile(templatePath, templateBytes);
    const templateSha = sha256Hex(templateBytes);

    const jobId = 'job-hook-fail-case4';
    const opId = 'op-hook-fail-case4';
    const runId = 'run-hook-fail-case4';
    const outputDir = publishingOutputDir(tempDir, runId);
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-hook-fail-case4',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };
    const claim = makeAdmissionClaim({
      jobId,
      operationId: opId,
      sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint,
      targetStoryId: '401',
      expectedVersion: 1,
      planVersion: 1,
      outputScope: outputDir,
    });
    const baseHooks = makeTestJobLifecycleHooks();
    let dispatchCalls = 0;
    const mutatingRunner: typeof host.runDispatch = async (input) => {
      dispatchCalls += 1;
      const res = await host.runDispatch(input);
      if (input.stepName === 'safe-close-target-document') {
        await writeFile(templatePath, Buffer.from('MUTATED-TEMPLATE-CASE4'));
      }
      return res;
    };

    const request = {
      jobId,
      docxPath: sourceDocxPath,
      templateInddPath: templatePath,
      targetStoryId: '401',
      semanticContext,
      expectedVersion: 1,
      currentPlanVersion: 1,
      approvedOperationId: opId,
      approval: signApproval({
        jobId,
        operationId: opId,
        sourceDocxSha256: docxSha,
        templateInddSha256: templateSha,
        documentFingerprint: semanticContext.fingerprint,
        targetStoryId: '401',
        expectedVersion: 1,
        planVersion: 1,
        outputScope: outputDir,
      }),
      admissionClaim: claim,
      options: {
        workspaceRoot: tempDir,
        outputDir,
        runId,
        runner: mutatingRunner,
        recoveryStore: new DurableRecoveryStore(tempDir),
        admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])),
        jobLifecycleHooks: {
          ...baseHooks,
          async onUnknownOutcome() {
            throw new Error('UNKNOWN_OUTCOME_HOOK_DOWN');
          },
        },
      },
    };

    await assert.rejects(() => executeNativePublishingPipeline(request), (err: unknown) => {
      assert(err instanceof Error);
      assert.match(err.message, /TEMPLATE MUTATION DETECTED/);
      const diag = (err as { barrierDiagnostics?: PostDispatchBarrierDiagnostics }).barrierDiagnostics;
      assert.equal(diag?.recoveryBarrierPersisted, true);
      assert.equal(diag?.unknownOutcomeNotified, false);
      assert.equal(diag?.unknownOutcomeHookError, 'UNKNOWN_OUTCOME_HOOK_DOWN');
      assert.equal(diag?.hostLockEscalated, true);
      assert.equal(diag?.hostLockStateAfter, 'reconciliation-required');
      return true;
    });

    const dispatchesBeforeRestart = dispatchCalls;
    const reopenedStore = new DurableRecoveryStore(tempDir);
    const record = await reopenedStore.getJobRecord(jobId);
    assert.equal(record?.state, 'UNKNOWN_RECOVERY_BARRIER');
    assert.equal(record?.barrierActive, true);

    const lockOnDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(lockOnDisk.jobId, jobId);
    assert.equal(lockOnDisk.state, 'reconciliation-required');
    assert.equal(lockOnDisk.details?.unknownOutcomeHookError, 'UNKNOWN_OUTCOME_HOOK_DOWN');

    await writeFile(lockFilePath, JSON.stringify({
      ...lockOnDisk,
      pid: 99999999,
      heartbeatAt: new Date(Date.now() - 3_600_000).toISOString(),
    }));
    await assert.rejects(
      () => acquireDurableHostLock('restarted-job-case4', {
        lockFilePath,
        heartbeatIntervalMs: 0,
        reconcileStaleLock: async () => true,
      }),
      (err: unknown) => {
        assert(err instanceof HostLockConflictError);
        assert.equal(err.reason, 'dispatched-recovery-barrier');
        return true;
      },
    );
    await writeFile(templatePath, templateBytes);
    await assert.rejects(() => executeNativePublishingPipeline(request), /NATIVE_JOB_REPLAY_REFUSED/);
    assert.equal(dispatchCalls, dispatchesBeforeRestart);
  } finally {
    if (prevLockPath === undefined) delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    else process.env.FOLIOWEAVE_HOST_LOCK_PATH = prevLockPath;
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Post-dispatch E2E Case 5: durable lock escalation failure preserves primary error, retains last valid lock on disk, and blocks restart/replay', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-esc-fail-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  const lockFilePath = path.join(lockDir, 'machine.lock');
  const prevLockPath = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = lockFilePath;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    const sourceDocxPath = path.join(tempDir, 'article.docx');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);

    const templatePath = path.join(tempDir, 'source-template.indd');
    const templateBytes = Buffer.from('IMMUTABLE-TEMPLATE-CASE5');
    await writeFile(templatePath, templateBytes);
    const templateSha = sha256Hex(templateBytes);

    const jobId = 'job-esc-fail-case5';
    const opId = 'op-esc-fail-case5';
    const runId = 'run-esc-fail-case5';
    const outputDir = publishingOutputDir(tempDir, runId);
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-esc-fail-case5',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };
    const claim = makeAdmissionClaim({
      jobId,
      operationId: opId,
      sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint,
      targetStoryId: '401',
      expectedVersion: 1,
      planVersion: 1,
      outputScope: outputDir,
    });
    const unknownEvents: Array<{ jobId: string; error: string; stage: string }> = [];
    const baseHooks = makeTestJobLifecycleHooks();
    let dispatchCalls = 0;
    const mutatingAndLockFailingRunner: typeof host.runDispatch = async (input) => {
      dispatchCalls += 1;
      const res = await host.runDispatch(input);
      if (input.stepName === 'safe-close-target-document') {
        await writeFile(templatePath, Buffer.from('MUTATED-TEMPLATE-CASE5'));
        // Make lock directory read-only so escalation to unknown-outcome/reconciliation-required fails on disk.
        await chmod(lockDir, 0o500);
      }
      return res;
    };

    const request = {
      jobId,
      docxPath: sourceDocxPath,
      templateInddPath: templatePath,
      targetStoryId: '401',
      semanticContext,
      expectedVersion: 1,
      currentPlanVersion: 1,
      approvedOperationId: opId,
      approval: signApproval({
        jobId,
        operationId: opId,
        sourceDocxSha256: docxSha,
        templateInddSha256: templateSha,
        documentFingerprint: semanticContext.fingerprint,
        targetStoryId: '401',
        expectedVersion: 1,
        planVersion: 1,
        outputScope: outputDir,
      }),
      admissionClaim: claim,
      options: {
        workspaceRoot: tempDir,
        outputDir,
        runId,
        runner: mutatingAndLockFailingRunner,
        recoveryStore: new DurableRecoveryStore(tempDir),
        admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])),
        jobLifecycleHooks: {
          ...baseHooks,
          async onUnknownOutcome(ev: { jobId: string; error: string; stage: string }) {
            unknownEvents.push(ev);
          },
        },
      },
    };

    await assert.rejects(() => executeNativePublishingPipeline(request), (err: unknown) => {
      assert(err instanceof Error);
      assert.match(err.message, /TEMPLATE MUTATION DETECTED/);
      const diag = (err as { barrierDiagnostics?: PostDispatchBarrierDiagnostics }).barrierDiagnostics;
      assert.equal(diag?.recoveryBarrierPersisted, true);
      assert.equal(diag?.unknownOutcomeNotified, true);
      assert.equal(diag?.hostLockEscalated, false);
      assert.equal(diag?.hostLockStateAfter, 'dispatched');
      assert.match(diag?.hostLockEscalationError ?? '', /EACCES|permission/i);
      return true;
    });

    assert.equal(unknownEvents.length, 1);
    const dispatchesBeforeRestart = dispatchCalls;

    // Restore permissions to inspect last valid durable lock on disk and simulate restart.
    await chmod(lockDir, 0o700);
    const lockOnDisk = JSON.parse(await readFile(lockFilePath, 'utf8')) as HostLockPayload;
    assert.equal(lockOnDisk.jobId, jobId);
    assert.equal(lockOnDisk.state, 'dispatched');

    const reopenedStore = new DurableRecoveryStore(tempDir);
    const record = await reopenedStore.getJobRecord(jobId);
    assert.equal(record?.state, 'UNKNOWN_RECOVERY_BARRIER');
    assert.equal(record?.barrierActive, true);

    await writeFile(lockFilePath, JSON.stringify({
      ...lockOnDisk,
      pid: 99999999,
      heartbeatAt: new Date(Date.now() - 3_600_000).toISOString(),
    }));
    await assert.rejects(
      () => acquireDurableHostLock('restarted-job-case5', {
        lockFilePath,
        heartbeatIntervalMs: 0,
        reconcileStaleLock: async () => true,
      }),
      (err: unknown) => {
        assert(err instanceof HostLockConflictError);
        assert.equal(err.reason, 'dispatched-recovery-barrier');
        assert.equal(err.existingLock.state, 'dispatched');
        return true;
      },
    );
    await writeFile(templatePath, templateBytes);
    await assert.rejects(() => executeNativePublishingPipeline(request), /NATIVE_JOB_REPLAY_REFUSED/);
    assert.equal(dispatchCalls, dispatchesBeforeRestart);
  } finally {
    await chmod(lockDir, 0o700).catch(() => undefined);
    if (prevLockPath === undefined) delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    else process.env.FOLIOWEAVE_HOST_LOCK_PATH = prevLockPath;
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Post-dispatch E2E success path: verified response plus completed cleanup releases durable host lock normally', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-clean-release-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  const lockFilePath = path.join(lockDir, 'machine.lock');
  const prevLockPath = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = lockFilePath;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    const sourceDocxPath = path.join(tempDir, 'article.docx');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);

    const templatePath = path.join(tempDir, 'source-template.indd');
    const templateBytes = Buffer.from('IMMUTABLE-TEMPLATE-SUCCESS');
    await writeFile(templatePath, templateBytes);
    const templateSha = sha256Hex(templateBytes);

    const jobId = 'job-clean-release-success';
    const opId = 'op-clean-release-success';
    const runId = 'run-clean-release-success';
    const outputDir = publishingOutputDir(tempDir, runId);
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-clean-release-success',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };
    const claim = makeAdmissionClaim({
      jobId,
      operationId: opId,
      sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint,
      targetStoryId: '401',
      expectedVersion: 1,
      planVersion: 1,
      outputScope: outputDir,
    });
    const recoveryStore = new DurableRecoveryStore(tempDir);

    const receipt = await executeNativePublishingPipeline({
      jobId,
      docxPath: sourceDocxPath,
      templateInddPath: templatePath,
      targetStoryId: '401',
      semanticContext,
      expectedVersion: 1,
      currentPlanVersion: 1,
      approvedOperationId: opId,
      approval: signApproval({
        jobId,
        operationId: opId,
        sourceDocxSha256: docxSha,
        templateInddSha256: templateSha,
        documentFingerprint: semanticContext.fingerprint,
        targetStoryId: '401',
        expectedVersion: 1,
        planVersion: 1,
        outputScope: outputDir,
      }),
      admissionClaim: claim,
      options: {
        workspaceRoot: tempDir,
        outputDir,
        runId,
        runner: host.runDispatch,
        recoveryStore,
        admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])),
        jobLifecycleHooks: makeTestJobLifecycleHooks(),
      },
    });

    assert.equal(receipt.ok, true);
    assert.equal(receipt.host.postCloseDocumentCount, 0);

    const record = await recoveryStore.getJobRecord(jobId);
    assert.equal(record?.state, 'COMPLETED');
    assert.equal(record?.barrierActive, false);

    // Durable host lock file must have been released cleanly and be re-acquirable by a subsequent job.
    await assert.rejects(() => readFile(lockFilePath, 'utf8'), { code: 'ENOENT' });
    const nextLock = await acquireDurableHostLock('next-job-after-success', {
      lockFilePath,
      heartbeatIntervalMs: 0,
    });
    await nextLock.release('test-cleanup');
  } finally {
    if (prevLockPath === undefined) delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    else process.env.FOLIOWEAVE_HOST_LOCK_PATH = prevLockPath;
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function buildDirectDocxOverflowFixtures(params: {
  storyId: string;
  blocks: EditorialFlowBlock[];
  docxSha256: string;
  planRevision: number;
  overset?: boolean;
}): OverflowLayoutResult {
  const frame: LayoutFrameGeometry = params.overset
    ? {
        frameId: 'tf_tiny_1',
        pageIndex: 0,
        pageId: 'p1',
        spreadId: 's1',
        widthPt: 60,
        heightPt: 14,
        columnCount: 1,
        columnGutterPt: 12,
      }
    : {
        frameId: 'tf_main_1',
        pageIndex: 0,
        pageId: 'p1',
        spreadId: 's1',
        widthPt: 460,
        heightPt: 700,
        columnCount: 1,
        columnGutterPt: 12,
      };
  const policy: OverflowExpansionPolicy = {
    allowFrameExpansion: false,
    allowPageExpansion: false,
    maxContinuationFrames: 0,
    maxContinuationPages: 0,
    targetPageBudget: 1,
    templatePageGeometry: {
      pageWidthPt: 595,
      pageHeightPt: 842,
      frameWidthPt: frame.widthPt,
      frameHeightPt: frame.heightPt,
      columnCount: 1,
      columnGutterPt: 12,
    },
  };
  return solveOverflowLayout({
    storyId: params.storyId,
    blocks: params.blocks,
    initialFrames: [frame],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    policy,
    sourceDocumentSha256: params.docxSha256,
    planRevision: params.planRevision,
  });
}

test('R10-04 direct DOCX overflow contract: rejects overset, mutated, invalid-thread, and binding-mismatched overflowLayout before dispatch', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-r10-04-refuse-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  const prevLockPath = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(lockDir, 'machine.lock');
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
  const sourceDocxPath = path.join(tempDir, 'article.docx');

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const ledger = await buildDocxContentLedger(docxBuf, {
      articleId: 'art-401',
      sourceFileId: `file-${docxSha.slice(0, 12)}`,
    });
    const flowBlocks: EditorialFlowBlock[] = ledger.blocks
      .filter((b) => b.kind === 'paragraph')
      .map((b) => ({
        sourceBlockId: b.id,
        orderIndex: b.sourceOrder,
        role: 'body',
        text: b.text,
        styleName: b.styleName ?? 'Normal',
        headingLevel: null,
      }));

    const validLayout = buildDirectDocxOverflowFixtures({
      storyId: '401',
      blocks: flowBlocks,
      docxSha256: docxSha,
      planRevision: 2,
    });
    assert.equal(validLayout.status, 'fit');
    assert.equal(validLayout.hasOverset, false);

    const oversetLayout = buildDirectDocxOverflowFixtures({
      storyId: '401',
      blocks: flowBlocks,
      docxSha256: docxSha,
      planRevision: 2,
      overset: true,
    });
    assert.equal(oversetLayout.hasOverset, true);

    const wrongStoryLayout = buildDirectDocxOverflowFixtures({
      storyId: '999',
      blocks: flowBlocks,
      docxSha256: docxSha,
      planRevision: 2,
    });

    const staleRevisionLayout = buildDirectDocxOverflowFixtures({
      storyId: '401',
      blocks: flowBlocks,
      docxSha256: docxSha,
      planRevision: 1,
    });

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-r10-04-direct',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };

    const refusalCases: Array<{
      name: string;
      overflowLayout: OverflowLayoutResult;
      expectedOverflowPlanRevision?: number;
      expectedOverflowFrameAssignmentsHash?: string;
      expectedReason: RegExp;
    }> = [
      {
        name: 'overset layout',
        overflowLayout: oversetLayout,
        expectedReason: /OVERSET_DETECTED/,
      },
      {
        name: 'typography mutation',
        overflowLayout: {
          ...validLayout,
          typographyCheck: { unchanged: false, mutations: ['fontSizePt mutated'] },
        },
        expectedReason: /TYPOGRAPHY_MUTATION_FORBIDDEN/,
      },
      {
        name: 'thread invalidation',
        overflowLayout: {
          ...validLayout,
          threadCheck: {
            ...validLayout.threadCheck,
            status: 'invalid',
            diagnostics: ['broken thread chain'],
          },
        },
        expectedReason: /THREAD_CHECK_INVALID/,
      },
      {
        name: 'planRevision mismatch against currentPlanVersion',
        overflowLayout: staleRevisionLayout,
        expectedReason: /PLAN_REVISION_MISMATCH/,
      },
      {
        name: 'explicit expectedOverflowPlanRevision mismatch',
        overflowLayout: validLayout,
        expectedOverflowPlanRevision: 99,
        expectedReason: /PLAN_REVISION_MISMATCH/,
      },
      {
        name: 'expectedOverflowFrameAssignmentsHash mismatch',
        overflowLayout: validLayout,
        expectedOverflowFrameAssignmentsHash: 'f'.repeat(64),
        expectedReason: /GEOMETRY_BINDING_MISMATCH/,
      },
      {
        name: 'sourceDocumentSha256 mismatch',
        overflowLayout: {
          ...validLayout,
          binding: { ...validLayout.binding, sourceDocumentSha256: '0'.repeat(64) },
        },
        expectedReason: /SOURCE_DOCUMENT_SHA_MISMATCH/,
      },
      {
        name: 'storyId mismatch',
        overflowLayout: wrongStoryLayout,
        expectedReason: /STORY_ID_MISMATCH/,
      },
    ];

    for (let i = 0; i < refusalCases.length; i += 1) {
      const tc = refusalCases[i]!;
      const jobId = `job-r10-refuse-${i}`;
      const opId = `op-r10-refuse-${i}`;
      const runId = `r10-refuse-${i}`;
      const outputDir = publishingOutputDir(tempDir, runId);
      const claim = makeAdmissionClaim({
        jobId,
        operationId: opId,
        sourceSha256: docxSha,
        documentFingerprint: semanticContext.fingerprint,
        targetStoryId: '401',
        expectedVersion: 2,
        planVersion: 2,
        outputScope: outputDir,
      });

      let runnerCalls = 0;
      let beforeDispatchCalls = 0;
      const baseHooks = makeTestJobLifecycleHooks();
      const trackedHooks: NativeJobLifecycleHooks = {
        ...baseHooks,
        async onBeforeDispatch(input) {
          beforeDispatchCalls += 1;
          return baseHooks.onBeforeDispatch(input);
        },
      };

      await assert.rejects(
        () =>
          executeNativePublishingPipeline({
            jobId,
            docxPath: sourceDocxPath,
            targetStoryId: '401',
            semanticContext,
            expectedVersion: 2,
            currentPlanVersion: 2,
            approvedOperationId: opId,
            overflowLayout: tc.overflowLayout,
            expectedOverflowPlanRevision: tc.expectedOverflowPlanRevision,
            expectedOverflowFrameAssignmentsHash: tc.expectedOverflowFrameAssignmentsHash,
            approval: signApproval({
              jobId,
              operationId: opId,
              sourceDocxSha256: docxSha,
              documentFingerprint: semanticContext.fingerprint,
              targetStoryId: '401',
              expectedVersion: 2,
              planVersion: 2,
              outputScope: outputDir,
            }),
            admissionClaim: claim,
            options: {
              workspaceRoot: tempDir,
              outputDir,
              runId,
              runner: async (input) => {
                runnerCalls += 1;
                return host.runDispatch(input);
              },
              admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])),
              jobLifecycleHooks: trackedHooks,
            },
          }),
        (err: unknown) =>
          err instanceof DocxPlacementError &&
          err.code === 'OVERFLOW_YERLESIM_REDDEDILDI' &&
          tc.expectedReason.test(err.message),
        `expected OVERFLOW_YERLESIM_REDDEDILDI (${tc.expectedReason}) for ${tc.name}`,
      );
      assert.equal(beforeDispatchCalls, 0, `${tc.name}: onBeforeDispatch must not run before refusal`);
      assert.equal(runnerCalls, 0, `${tc.name}: no native runner command may dispatch before refusal`);
    }

    // Verify overflowLayout is also forwarded into placeDocxIntoNativeStory:
    // with targetStoryId === 'auto', effectiveStoryId resolves to '401' after fixture creation,
    // and placeDocxIntoNativeStory refuses wrongStoryLayout ('999') BEFORE place-docx-target-story runs.
    const autoJobId = 'job-r10-auto-story-mismatch';
    const autoOpId = 'op-r10-auto-story-mismatch';
    const autoRunId = 'r10-auto-story-mismatch';
    const autoOutputDir = publishingOutputDir(tempDir, autoRunId);
    const autoClaim = makeAdmissionClaim({
      jobId: autoJobId,
      operationId: autoOpId,
      sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint,
      targetStoryId: 'auto',
      expectedVersion: 2,
      planVersion: 2,
      outputScope: autoOutputDir,
    });
    const dispatchedOperations: string[] = [];
    await assert.rejects(
      () =>
        executeNativePublishingPipeline({
          jobId: autoJobId,
          docxPath: sourceDocxPath,
          targetStoryId: 'auto',
          semanticContext,
          expectedVersion: 2,
          currentPlanVersion: 2,
          approvedOperationId: autoOpId,
          overflowLayout: wrongStoryLayout,
          approval: signApproval({
            jobId: autoJobId,
            operationId: autoOpId,
            sourceDocxSha256: docxSha,
            documentFingerprint: semanticContext.fingerprint,
            targetStoryId: 'auto',
            expectedVersion: 2,
            planVersion: 2,
            outputScope: autoOutputDir,
          }),
          admissionClaim: autoClaim,
          options: {
            workspaceRoot: tempDir,
            outputDir: autoOutputDir,
            runId: autoRunId,
            runner: async (input) => {
              dispatchedOperations.push(String(input.params.operation ?? input.stepName));
              return host.runDispatch(input);
            },
            admissionClaimVerifier: makeClaimVerifier(new Set([autoClaim.claimId])),
            jobLifecycleHooks: makeTestJobLifecycleHooks(),
          },
        }),
      (err: unknown) =>
        err instanceof DocxPlacementError &&
        err.code === 'OVERFLOW_YERLESIM_REDDEDILDI' &&
        /STORY_ID_MISMATCH/.test(err.message),
    );
    assert.equal(
      dispatchedOperations.includes('place-docx-target-story'),
      false,
      'place-docx-target-story must never be dispatched when placeDocxIntoNativeStory rejects overflowLayout',
    );
  } finally {
    if (prevLockPath === undefined) {
      delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    } else {
      process.env.FOLIOWEAVE_HOST_LOCK_PATH = prevLockPath;
    }
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('R10-04 direct DOCX overflow contract: valid bound overflowLayout passes pre-dispatch and completes placement', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-r10-04-pass-')));
  const lockDir = path.join(tempDir, 'locks');
  await mkdir(lockDir, { mode: 0o700 });
  const prevLockPath = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(lockDir, 'machine.lock');
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
  const sourceDocxPath = path.join(tempDir, 'article.docx');

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const ledger = await buildDocxContentLedger(docxBuf, {
      articleId: 'art-401',
      sourceFileId: `file-${docxSha.slice(0, 12)}`,
    });
    const flowBlocks: EditorialFlowBlock[] = ledger.blocks
      .filter((b) => b.kind === 'paragraph')
      .map((b) => ({
        sourceBlockId: b.id,
        orderIndex: b.sourceOrder,
        role: 'body',
        text: b.text,
        styleName: b.styleName ?? 'Normal',
        headingLevel: null,
      }));

    const validLayout = buildDirectDocxOverflowFixtures({
      storyId: '401',
      blocks: flowBlocks,
      docxSha256: docxSha,
      planRevision: 2,
    });
    assert.equal(validLayout.status, 'fit');
    assert.equal(validLayout.hasOverset, false);

    const jobId = 'job-r10-pass-1';
    const opId = 'op-r10-pass-1';
    const runId = 'r10-pass-1';
    const outputDir = publishingOutputDir(tempDir, runId);
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-r10-04-pass',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };
    const claim = makeAdmissionClaim({
      jobId,
      operationId: opId,
      sourceSha256: docxSha,
      documentFingerprint: semanticContext.fingerprint,
      targetStoryId: '401',
      expectedVersion: 2,
      planVersion: 2,
      outputScope: outputDir,
    });

    const receipt = await executeNativePublishingPipeline({
      jobId,
      docxPath: sourceDocxPath,
      targetStoryId: '401',
      semanticContext,
      expectedVersion: 2,
      currentPlanVersion: 2,
      approvedOperationId: opId,
      overflowLayout: validLayout,
      expectedOverflowPlanRevision: 2,
      expectedOverflowFrameAssignmentsHash: validLayout.binding.frameAssignmentsHash,
      approval: signApproval({
        jobId,
        operationId: opId,
        sourceDocxSha256: docxSha,
        documentFingerprint: semanticContext.fingerprint,
        targetStoryId: '401',
        expectedVersion: 2,
        planVersion: 2,
        outputScope: outputDir,
      }),
      admissionClaim: claim,
      options: {
        workspaceRoot: tempDir,
        outputDir,
        runId,
        runner: host.runDispatch,
        admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])),
        jobLifecycleHooks: makeTestJobLifecycleHooks(),
      },
    });

    assert.equal(receipt.ok, true);
    assert.equal(receipt.placement?.targetStoryId, '401');
    assert.equal(receipt.placement?.textMatchVerified, true);
    assert.ok((receipt.placement?.placedBlockCount ?? 0) > 0);
  } finally {
    if (prevLockPath === undefined) {
      delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    } else {
      process.env.FOLIOWEAVE_HOST_LOCK_PATH = prevLockPath;
    }
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
