import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  canonicalizeUtf8NfcJson,
  type SemanticDocumentContext,
} from '../packages/contracts/src/index.ts';
import { buildDocxContentLedger } from '../packages/docx-core/src/index.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import {
  buildDirectDocxPlacementRequest,
  buildPlacementGuardFields,
  executeSyntheticNativePublishingPipeline,
  type AdmissionClaimBinding,
  type AdmissionClaimVerifier,
  type NativeJobLifecycleHooks,
  type NativePublishingApproval,
  type PlacementGuardFields,
} from '../packages/native-bridge/src/native-publishing-engine.ts';
import { DocxPlacementError } from '../packages/native-bridge/src/story-placement-service.ts';
import {
  DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
  solveOverflowLayout,
  type EditorialFlowBlock,
  type LayoutFrameGeometry,
  type OverflowExpansionPolicy,
  type OverflowLayoutResult,
} from '../packages/story-flow/src/index.ts';
import { createMockExtendScriptHost } from './helpers/extendscript-vm-harness.ts';

const APPROVAL_KEY = 'synthetic-test-only-placement-guard-key';
const DEFAULT_ACTOR_ID = 'actor-guard-tester';

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeFrame(overrides: Partial<LayoutFrameGeometry> = {}): LayoutFrameGeometry {
  return {
    frameId: 'tf_main_1',
    pageIndex: 0,
    pageId: 'p1',
    spreadId: 'u1',
    widthPt: 400,
    heightPt: 600,
    columnCount: 1,
    columnGutterPt: 12,
    ...overrides,
  };
}

function makePolicy(overrides: Partial<OverflowExpansionPolicy> = {}): OverflowExpansionPolicy {
  return {
    allowFrameExpansion: false,
    allowPageExpansion: false,
    maxContinuationFrames: 0,
    maxContinuationPages: 0,
    targetPageBudget: 1,
    templatePageGeometry: {
      pageWidthPt: 595,
      pageHeightPt: 842,
      frameWidthPt: 400,
      frameHeightPt: 600,
      columnCount: 1,
      columnGutterPt: 12,
    },
    ...overrides,
  };
}

async function buildBoundOverflowLayout(params: {
  docxBuf: Buffer;
  docxSha256: string;
  storyId: string;
  planRevision: number;
  frameOverrides?: Partial<LayoutFrameGeometry>;
}): Promise<OverflowLayoutResult> {
  const ledger = await buildDocxContentLedger(params.docxBuf);
  const blocks: EditorialFlowBlock[] = ledger.blocks
    .filter((b) => b.kind === 'paragraph')
    .map((b) => ({
      sourceBlockId: b.id,
      orderIndex: b.sourceOrder,
      role: 'body',
      text: b.text,
      styleName: b.styleName ?? null,
      headingLevel: null,
    }));

  return solveOverflowLayout({
    storyId: params.storyId,
    blocks,
    initialFrames: [makeFrame(params.frameOverrides)],
    typography: DEFAULT_TURKISH_TYPOGRAPHY_LOCK,
    sourceDocumentSha256: params.docxSha256,
    planRevision: params.planRevision,
    policy: makePolicy(),
  });
}

function signApproval(params: {
  jobId: string;
  operationId: string;
  sourceDocxSha256: string;
  documentFingerprint: string;
  targetStoryId: string;
  expectedVersion: number;
  planVersion: number;
  outputScope: string;
}): NativePublishingApproval {
  const now = Date.now();
  const scope = {
    jobId: params.jobId,
    actorId: DEFAULT_ACTOR_ID,
    operationId: params.operationId,
    operation: 'native-publish',
    sourceDocxSha256: params.sourceDocxSha256,
    sourceIdmlSha256: params.sourceDocxSha256,
    templateInddSha256: null,
    documentFingerprint: params.documentFingerprint,
    targetStoryId: params.targetStoryId,
    expectedVersion: params.expectedVersion,
    planVersion: params.planVersion,
    outputScope: params.outputScope,
    pdfExportPreset: '[High Quality Print]',
    approvedAt: new Date(now - 1_000).toISOString(),
    expiresAt: new Date(now + 10 * 60_000).toISOString(),
  };
  const canonical = canonicalizeUtf8NfcJson(scope);
  return {
    ...scope,
    signature: createHmac('sha256', APPROVAL_KEY).update(canonical).digest('hex'),
  };
}

function makeAdmissionClaim(params: {
  jobId: string;
  operationId: string;
  sourceSha256: string;
  documentFingerprint: string;
  targetStoryId: string;
  expectedVersion: number;
  planVersion: number;
  outputScope: string;
}): AdmissionClaimBinding {
  return {
    claimId: `claim-${params.jobId}-${params.operationId}`,
    jobId: params.jobId,
    approvalId: `appr-${params.operationId}`,
    actorId: DEFAULT_ACTOR_ID,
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
    state: 'job_admitted',
  };
}

function makeClaimVerifier(admittedClaimIds: Set<string>): AdmissionClaimVerifier {
  return async (binding) => {
    if (!admittedClaimIds.has(binding.claimId)) {
      throw new Error(`ERR_ADMISSION_CLAIM_MISMATCH: claim ${binding.claimId} is not admitted`);
    }
  };
}

function makeTrackedLifecycleHooks(onBeforeDispatchSpy: () => void): NativeJobLifecycleHooks {
  return {
    async onBeforeDispatch({ jobId, hostLockId }) {
      onBeforeDispatchSpy();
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

test('buildPlacementGuardFields and buildDirectDocxPlacementRequest forward all guard keys explicitly', async () => {
  const docxBuf = await buildSyntheticDocxBuffer('simple-article');
  const docxSha256 = sha256Hex(docxBuf);
  const overflowLayout = await buildBoundOverflowLayout({
    docxBuf,
    docxSha256,
    storyId: '401',
    planRevision: 3,
  });

  const expectedKeys: ReadonlyArray<keyof PlacementGuardFields> = [
    'expectedVersion',
    'currentPlanVersion',
    'expectedDocumentFingerprint',
    'overflowLayout',
    'expectedOverflowPlanRevision',
    'expectedOverflowFrameAssignmentsHash',
  ];

  const guardsWithValues = buildPlacementGuardFields({
    expectedVersion: 3,
    currentPlanVersion: 3,
    expectedDocumentFingerprint: 'fp-explicit',
    overflowLayout,
    expectedOverflowPlanRevision: 3,
    expectedOverflowFrameAssignmentsHash: overflowLayout.binding.frameAssignmentsHash,
  });

  assert.deepEqual(Object.keys(guardsWithValues).sort(), [...expectedKeys].sort());
  assert.equal(guardsWithValues.expectedVersion, 3);
  assert.equal(guardsWithValues.currentPlanVersion, 3);
  assert.equal(guardsWithValues.expectedDocumentFingerprint, 'fp-explicit');
  assert.equal(guardsWithValues.overflowLayout, overflowLayout);
  assert.equal(guardsWithValues.expectedOverflowPlanRevision, 3);
  assert.equal(
    guardsWithValues.expectedOverflowFrameAssignmentsHash,
    overflowLayout.binding.frameAssignmentsHash,
  );

  // Even when optional guards are omitted on the source, the exhaustive builder
  // explicitly retains every key as an own property.
  const minimalGuards = buildPlacementGuardFields({
    expectedVersion: 1,
    currentPlanVersion: 1,
  });
  assert.deepEqual(Object.keys(minimalGuards).sort(), [...expectedKeys].sort());
  assert.equal(minimalGuards.overflowLayout, undefined);
  assert.equal(minimalGuards.expectedOverflowPlanRevision, undefined);
  assert.equal(minimalGuards.expectedOverflowFrameAssignmentsHash, undefined);

  const semanticContext: SemanticDocumentContext = {
    fingerprint: 'fp-explicit',
    activeStoryIds: new Set(['401']),
    orphanStoryIds: new Set(),
    knownFrameIds: new Set(['tf_main_1']),
    knownArchetypeIds: new Set(),
    approvedOperationIds: new Set(['op-1']),
  };

  const placementReq = buildDirectDocxPlacementRequest(
    {
      runDir: '/tmp/fw-guard-unit',
      docxBuffer: docxBuf,
      docxSha256,
      targetDocument: { nativeDocumentId: 1, filePath: '/tmp/fw-guard-unit/fixture.indd' },
      targetStoryId: '401',
      semanticContext,
      operationId: 'op-1',
      runner: async () => {
        throw new Error('runner should not be invoked in unit test');
      },
      timeoutMs: 5_000,
    },
    guardsWithValues,
  );

  for (const key of expectedKeys) {
    assert.equal(Object.prototype.hasOwnProperty.call(placementReq, key), true, `missing own key ${key}`);
  }
  assert.equal(placementReq.overflowLayout, overflowLayout);
  assert.equal(placementReq.expectedOverflowPlanRevision, 3);
  assert.equal(
    placementReq.expectedOverflowFrameAssignmentsHash,
    overflowLayout.binding.frameAssignmentsHash,
  );
});

test('Direct DOCX pipeline rejects invalid overflowLayout with OVERFLOW_YERLESIM_REDDEDILDI before onBeforeDispatch and runner dispatch', async () => {
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-direct-overflow-reject-')));
  const sourceDocxPath = path.join(tempDir, 'article.docx');
  const prevLockPath = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  const prevApprovalKey = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(tempDir, 'machine.lock');
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = APPROVAL_KEY;

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const validLayout = await buildBoundOverflowLayout({
      docxBuf,
      docxSha256: docxSha,
      storyId: '401',
      planRevision: 2,
    });
    assert.equal(validLayout.status, 'fit');

    const oversetLayout = await buildBoundOverflowLayout({
      docxBuf,
      docxSha256: docxSha,
      storyId: '401',
      planRevision: 2,
      frameOverrides: { widthPt: 60, heightPt: 18 },
    });
    assert.notEqual(oversetLayout.status, 'fit');

    const cases: ReadonlyArray<{
      readonly label: string;
      readonly overflowLayout: OverflowLayoutResult;
      readonly expectedOverflowPlanRevision?: number;
      readonly expectedOverflowFrameAssignmentsHash?: string;
    }> = [
      {
        label: 'overset/refused overflowLayout',
        overflowLayout: oversetLayout,
      },
      {
        label: 'stale sourceDocumentSha256 binding',
        overflowLayout: {
          ...validLayout,
          binding: { ...validLayout.binding, sourceDocumentSha256: 'a'.repeat(64) },
        },
      },
      {
        label: 'mutated typography result',
        overflowLayout: {
          ...validLayout,
          typographyCheck: { unchanged: false, mutations: ['fontSizePt mutated'] },
        },
      },
      {
        label: 'invalid thread status',
        overflowLayout: {
          ...validLayout,
          threadCheck: {
            ...validLayout.threadCheck,
            status: 'invalid',
            diagnostics: ['broken thread chain'],
          },
        },
      },
      {
        label: 'wrong target storyId',
        overflowLayout: await buildBoundOverflowLayout({
          docxBuf,
          docxSha256: docxSha,
          storyId: '999',
          planRevision: 2,
        }),
      },
      {
        label: 'mismatched expectedOverflowPlanRevision',
        overflowLayout: validLayout,
        expectedOverflowPlanRevision: 99,
      },
      {
        label: 'mismatched expectedOverflowFrameAssignmentsHash',
        overflowLayout: validLayout,
        expectedOverflowFrameAssignmentsHash: 'f'.repeat(64),
      },
    ];

    for (let idx = 0; idx < cases.length; idx += 1) {
      const testCase = cases[idx]!;
      const runId = `direct-reject-${idx}`;
      const jobId = `job-direct-reject-${idx}`;
      const opId = `op-direct-reject-${idx}`;
      const outputScope = path.join(tempDir, '.local', 'artifacts', 'publishing', runId);
      const fingerprint = 'fp-direct-reject';

      const semanticContext: SemanticDocumentContext = {
        fingerprint,
        activeStoryIds: new Set(['401']),
        orphanStoryIds: new Set(),
        knownFrameIds: new Set(['tf_main_1']),
        knownArchetypeIds: new Set(),
        approvedOperationIds: new Set([opId]),
      };

      const approval = signApproval({
        jobId,
        operationId: opId,
        sourceDocxSha256: docxSha,
        documentFingerprint: fingerprint,
        targetStoryId: '401',
        expectedVersion: 2,
        planVersion: 2,
        outputScope,
      });
      const claim = makeAdmissionClaim({
        jobId,
        operationId: opId,
        sourceSha256: docxSha,
        documentFingerprint: fingerprint,
        targetStoryId: '401',
        expectedVersion: 2,
        planVersion: 2,
        outputScope,
      });

      let onBeforeDispatchCalled = false;
      let runnerCalled = false;

      await assert.rejects(
        () =>
          executeSyntheticNativePublishingPipeline({
            jobId,
            docxPath: sourceDocxPath,
            targetStoryId: '401',
            semanticContext,
            expectedVersion: 2,
            currentPlanVersion: 2,
            expectedDocumentFingerprint: fingerprint,
            overflowLayout: testCase.overflowLayout,
            expectedOverflowPlanRevision: testCase.expectedOverflowPlanRevision,
            expectedOverflowFrameAssignmentsHash: testCase.expectedOverflowFrameAssignmentsHash,
            approvedOperationId: opId,
            approval,
            admissionClaim: claim,
            options: {
              workspaceRoot: tempDir,
              outputDir: outputScope,
              runId,
              durableLockOptions: { lockFilePath: path.join(tempDir, 'machine.lock') },
              admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])),
              jobLifecycleHooks: makeTrackedLifecycleHooks(() => {
                onBeforeDispatchCalled = true;
              }),
              runner: async () => {
                runnerCalled = true;
                throw new Error('RUNNER_MUST_NOT_BE_DISPATCHED');
              },
            },
          }),
        (err: unknown) =>
          err instanceof DocxPlacementError && err.code === 'OVERFLOW_YERLESIM_REDDEDILDI',
        `Expected OVERFLOW_YERLESIM_REDDEDILDI for case: ${testCase.label}`,
      );

      assert.equal(
        onBeforeDispatchCalled,
        false,
        `onBeforeDispatch must not run for invalid overflowLayout (${testCase.label})`,
      );
      assert.equal(
        runnerCalled,
        false,
        `runner must not be dispatched for invalid overflowLayout (${testCase.label})`,
      );
    }
  } finally {
    if (prevLockPath === undefined) delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    else process.env.FOLIOWEAVE_HOST_LOCK_PATH = prevLockPath;
    if (prevApprovalKey === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = prevApprovalKey;
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Direct DOCX pipeline with valid bound overflowLayout succeeds end-to-end', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-direct-overflow-ok-')));
  const sourceDocxPath = path.join(tempDir, 'article.docx');
  const prevLockPath = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  const prevApprovalKey = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(tempDir, 'machine.lock');
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = APPROVAL_KEY;

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    const validLayout = await buildBoundOverflowLayout({
      docxBuf,
      docxSha256: docxSha,
      storyId: '401',
      planRevision: 2,
    });
    assert.equal(validLayout.status, 'fit');

    const runId = 'direct-valid-overflow';
    const jobId = 'job-direct-valid-overflow';
    const opId = 'op-direct-valid-overflow';
    const outputScope = path.join(tempDir, '.local', 'artifacts', 'publishing', runId);
    const fingerprint = 'fp-direct-valid';

    const semanticContext: SemanticDocumentContext = {
      fingerprint,
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(),
      knownFrameIds: new Set(['tf_main_1']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set([opId]),
    };

    const approval = signApproval({
      jobId,
      operationId: opId,
      sourceDocxSha256: docxSha,
      documentFingerprint: fingerprint,
      targetStoryId: '401',
      expectedVersion: 2,
      planVersion: 2,
      outputScope,
    });
    const claim = makeAdmissionClaim({
      jobId,
      operationId: opId,
      sourceSha256: docxSha,
      documentFingerprint: fingerprint,
      targetStoryId: '401',
      expectedVersion: 2,
      planVersion: 2,
      outputScope,
    });

    let onBeforeDispatchCalled = false;
    const receipt = await executeSyntheticNativePublishingPipeline({
      jobId,
      docxPath: sourceDocxPath,
      targetStoryId: '401',
      semanticContext,
      expectedVersion: 2,
      currentPlanVersion: 2,
      expectedDocumentFingerprint: fingerprint,
      overflowLayout: validLayout,
      expectedOverflowFrameAssignmentsHash: validLayout.binding.frameAssignmentsHash,
      approvedOperationId: opId,
      approval,
      admissionClaim: claim,
      options: {
        workspaceRoot: tempDir,
        outputDir: outputScope,
        runId,
        durableLockOptions: { lockFilePath: path.join(tempDir, 'machine.lock') },
        admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])),
        jobLifecycleHooks: makeTrackedLifecycleHooks(() => {
          onBeforeDispatchCalled = true;
        }),
        runner: host.runDispatch,
      },
    });

    assert.equal(onBeforeDispatchCalled, true);
    assert.equal(receipt.ok, true);
    assert.equal(receipt.placement.targetStoryId, '401');
    assert.equal(receipt.placement.textMatchVerified, true);
  } finally {
    host.cleanup();
    if (prevLockPath === undefined) delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    else process.env.FOLIOWEAVE_HOST_LOCK_PATH = prevLockPath;
    if (prevApprovalKey === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = prevApprovalKey;
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Direct DOCX pipeline with targetStoryId="auto" enforces storyId binding before place-docx-target-story', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-direct-overflow-auto-')));
  const sourceDocxPath = path.join(tempDir, 'article.docx');
  const prevLockPath = process.env.FOLIOWEAVE_HOST_LOCK_PATH;
  const prevApprovalKey = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(tempDir, 'machine.lock');
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = APPROVAL_KEY;

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const docxSha = sha256Hex(docxBuf);
    // Bound to a different storyId ('wrong-auto-story') than the synthetic fixture's story ('401')
    const mismatchedStoryLayout = await buildBoundOverflowLayout({
      docxBuf,
      docxSha256: docxSha,
      storyId: 'wrong-auto-story',
      planRevision: 1,
    });
    assert.equal(mismatchedStoryLayout.status, 'fit');

    const runId = 'direct-auto-mismatch';
    const jobId = 'job-direct-auto-mismatch';
    const opId = 'op-direct-auto-mismatch';
    const outputScope = path.join(tempDir, '.local', 'artifacts', 'publishing', runId);
    const fingerprint = 'fp-direct-auto';

    const semanticContext: SemanticDocumentContext = {
      fingerprint,
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(),
      knownFrameIds: new Set(['tf_main_1']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set([opId]),
    };

    const approval = signApproval({
      jobId,
      operationId: opId,
      sourceDocxSha256: docxSha,
      documentFingerprint: fingerprint,
      targetStoryId: 'auto',
      expectedVersion: 1,
      planVersion: 1,
      outputScope,
    });
    const claim = makeAdmissionClaim({
      jobId,
      operationId: opId,
      sourceSha256: docxSha,
      documentFingerprint: fingerprint,
      targetStoryId: 'auto',
      expectedVersion: 1,
      planVersion: 1,
      outputScope,
    });

    const dispatchedSteps: string[] = [];
    let onBeforeDispatchCalled = false;
    await assert.rejects(
      () =>
        executeSyntheticNativePublishingPipeline({
          jobId,
          docxPath: sourceDocxPath,
          targetStoryId: 'auto',
          semanticContext,
          expectedVersion: 1,
          currentPlanVersion: 1,
          expectedDocumentFingerprint: fingerprint,
          overflowLayout: mismatchedStoryLayout,
          approvedOperationId: opId,
          approval,
          admissionClaim: claim,
          options: {
            workspaceRoot: tempDir,
            outputDir: outputScope,
            runId,
            durableLockOptions: { lockFilePath: path.join(tempDir, 'machine.lock') },
            admissionClaimVerifier: makeClaimVerifier(new Set([claim.claimId])),
            jobLifecycleHooks: makeTrackedLifecycleHooks(() => {
              onBeforeDispatchCalled = true;
            }),
            runner: async (input) => {
              dispatchedSteps.push(input.stepName);
              return host.runDispatch(input);
            },
          },
        }),
      (err: unknown) =>
        err instanceof DocxPlacementError && err.code === 'OVERFLOW_YERLESIM_REDDEDILDI',
    );

    assert.equal(
      dispatchedSteps.includes('place-docx-target-story'),
      false,
      'place-docx-target-story must never be dispatched when storyId binding fails',
    );
    assert.equal(onBeforeDispatchCalled, true, 'auto-target identity is resolved after lifecycle admission');
    assert.equal(
      dispatchedSteps.includes('02-create-fixture'),
      true,
      'auto-target qualification permits creation of the isolated fixture before story identity is known',
    );
  } finally {
    host.cleanup();
    if (prevLockPath === undefined) delete process.env.FOLIOWEAVE_HOST_LOCK_PATH;
    else process.env.FOLIOWEAVE_HOST_LOCK_PATH = prevLockPath;
    if (prevApprovalKey === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = prevApprovalKey;
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Compile-time contract: omitting any guard key from ExhaustivePlacementGuardFields fails tsc --noEmit', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-guard-tsc-'));
  const tscBin = path.resolve(process.cwd(), 'node_modules/.bin/tsc');
  const builderImportPath = path
    .resolve(process.cwd(), 'packages/native-bridge/src/placement-guard-builder.ts')
    .replace(/\\/g, '/');

  const guardEntries: ReadonlyArray<readonly [keyof PlacementGuardFields, string]> = [
    ['expectedVersion', 'expectedVersion: 1'],
    ['currentPlanVersion', 'currentPlanVersion: 1'],
    ['expectedDocumentFingerprint', 'expectedDocumentFingerprint: undefined'],
    ['overflowLayout', 'overflowLayout: undefined'],
    ['expectedOverflowPlanRevision', 'expectedOverflowPlanRevision: undefined'],
    ['expectedOverflowFrameAssignmentsHash', 'expectedOverflowFrameAssignmentsHash: undefined'],
  ];

  async function runTscProbe(probeFile: string): Promise<{ status: number; output: string }> {
    const tsconfigPath = path.join(tempDir, `${path.basename(probeFile, '.ts')}.tsconfig.json`);
    await writeFile(
      tsconfigPath,
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          allowImportingTsExtensions: true,
          noEmit: true,
          skipLibCheck: true,
          strict: true,
        },
        files: [probeFile],
      }),
    );
    const res = spawnSync(tscBin, ['--noEmit', '-p', tsconfigPath], {
      cwd: process.cwd(),
      encoding: 'utf8',
    });
    return {
      status: res.status ?? 1,
      output: `${res.stdout ?? ''}\n${res.stderr ?? ''}`,
    };
  }

  try {
    // 1. Positive control: all guard keys present compiles cleanly with tsc --noEmit
    const validFile = path.join(tempDir, 'valid-probe.ts');
    await writeFile(
      validFile,
      [
        `import type { ExhaustivePlacementGuardFields } from '${builderImportPath}';`,
        'export const complete = {',
        ...guardEntries.map(([, line]) => `  ${line},`),
        '} satisfies ExhaustivePlacementGuardFields;',
      ].join('\n'),
    );
    const validRes = await runTscProbe(validFile);
    assert.equal(
      validRes.status,
      0,
      `Expected tsc --noEmit to pass for complete guard mapping, got:\n${validRes.output}`,
    );

    // 2. Negative contract: omitting ANY single guard key must fail tsc --noEmit
    for (const [omittedKey] of guardEntries) {
      const invalidFile = path.join(tempDir, `omit-${omittedKey}.ts`);
      const remainingLines = guardEntries
        .filter(([key]) => key !== omittedKey)
        .map(([, line]) => `  ${line},`);
      await writeFile(
        invalidFile,
        [
          `import type { ExhaustivePlacementGuardFields } from '${builderImportPath}';`,
          'export const incomplete = {',
          ...remainingLines,
          '} satisfies ExhaustivePlacementGuardFields;',
        ].join('\n'),
      );

      const res = await runTscProbe(invalidFile);
      assert.notEqual(
        res.status,
        0,
        `Omitting guard key "${omittedKey}" must fail tsc --noEmit`,
      );
      assert.ok(
        res.output.includes(omittedKey),
        `Expected tsc --noEmit output to mention omitted key "${omittedKey}", got:\n${res.output}`,
      );
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
