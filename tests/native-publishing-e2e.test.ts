import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SemanticDocumentContext } from '../packages/contracts/src/index.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import {
  executeNativePublishingPipeline,
} from '../packages/native-bridge/src/native-publishing-engine.ts';
import { DurableRecoveryStore } from '../packages/native-bridge/src/recovery-engine.ts';
import { runNativePublishingCli } from '../tools/native-inspector/run-native-publishing-engine.ts';
import { createMockExtendScriptHost } from './helpers/extendscript-vm-harness.ts';

const approvalKey = 'synthetic-test-only-approval-key';
function approval(operationId: string, fingerprint: string, targetStoryId: string, expectedVersion: number, planVersion: number) {
  const scope = { operationId, documentFingerprint: fingerprint, targetStoryId, expectedVersion, planVersion,
    approvedAt: new Date().toISOString() };
  return { ...scope, signature: createHmac('sha256', approvalKey).update(JSON.stringify(scope)).digest('hex') };
}

test('Native Publishing Engine: client operation IDs and forged scope cannot authorize writes', async () => {
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
  const semanticContext: SemanticDocumentContext = {
    fingerprint: 'doc-fingerprint', activeStoryIds: new Set(['401']), orphanStoryIds: new Set(),
    knownFrameIds: new Set(), knownArchetypeIds: new Set(), approvedOperationIds: new Set(['client-claimed-id']),
  };
  const request = {
    jobId: 'approval-gate', docxPath: '/does-not-need-to-exist-yet.docx', targetStoryId: '401',
    semanticContext, expectedVersion: 2, currentPlanVersion: 2, approvedOperationId: 'client-claimed-id',
    approval: approval('client-claimed-id', 'different-document', '401', 2, 2),
  };
  await assert.rejects(executeNativePublishingPipeline(request), /ONAY_GEREKLI/);
  await assert.rejects(executeNativePublishingPipeline({ ...request, approval: undefined }), /ONAY_GEREKLI/);
});

test('Native Publishing Engine E2E: complete end-to-end publishing pipeline', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-e2e-')));
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(tempDir, 'machine-wide-test.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');

  try {
    // 1. Prepare synthetic DOCX
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const originalDocxContent = await readFile(sourceDocxPath);

    const opId = 'op-e2e-approved-1';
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
      approvedOperationIds: new Set([opId]),
    };

    // 3. Execute integrated pipeline
    const receipt = await executeNativePublishingPipeline({
      jobId: 'job-e2e-001',
      docxPath: sourceDocxPath,
      targetStoryId: '401',
      semanticContext,
      expectedVersion: 1,
      currentPlanVersion: 1,
      approvedOperationId: opId,
      approval: approval(opId, semanticContext.fingerprint, '401', 1, 1),
      options: {
        workspaceRoot: tempDir,
        outputDir: path.join(tempDir, 'output-artifacts'),
        runner: countedRunner,
        pdfExportPreset: '[High Quality Print]',
        durableLockOptions: {
          lockFilePath: path.join(tempDir, 'e2e-host.lock'),
        },
      },
    });

    // 4. Assert end-to-end receipt
    assert.equal(receipt.ok, true);
    assert.equal(receipt.jobId, 'job-e2e-001');

    // Host assertions
    assert.equal(receipt.host.preflightDocumentCount, 0);
    assert.equal(receipt.host.postCloseDocumentCount, 0);

    // Story placement assertions (Task #06)
    assert.equal(receipt.placement.targetStoryId, '401');
    assert.equal(receipt.placement.textMatchVerified, true);
    assert(receipt.placement.placedBlockCount > 0);
    assert(receipt.placement.placedCharacterCount > 0);

    // Editable INDD derivative assertions (Task #07)
    assert(receipt.derivativeIndd.path.endsWith('.indd'));
    assert(receipt.derivativeIndd.sha256.length === 64);
    assert(receipt.derivativeIndd.sizeBytes > 0);
    assert.equal(receipt.derivativeIndd.saved, true);

    // Native PDF proof assertions (Task #08)
    assert(receipt.pdfProof.path.endsWith('.pdf'));
    assert(receipt.pdfProof.sha256.length === 64);
    assert(receipt.pdfProof.sizeBytes > 0);
    assert.equal(receipt.pdfProof.classification, 'native-produced-unreviewed');
    assert.equal(receipt.pdfProof.exportPreset, '[High Quality Print]');
    assert.equal(receipt.pdfProof.preflightSummary.hasOverset, false);

    // Provenance digest
    assert(receipt.provenanceDigest.length === 64);

    // Manifest JSON file created on disk (Remediation Task 1)
    const manifestOnDiskRaw = await readFile(path.join(receipt.runDir, 'manifest.json'), 'utf8');
    const manifestOnDisk = JSON.parse(manifestOnDiskRaw);
    assert.equal(manifestOnDisk.status, 'native-publishing-complete');
    assert.equal(manifestOnDisk.receipt.jobId, 'job-e2e-001');
    assert.equal(manifestOnDisk.receipt.provenanceDigest, receipt.provenanceDigest);

    // Source immutability check
    const docxContentAfter = await readFile(sourceDocxPath);
    assert.deepEqual(docxContentAfter, originalDocxContent);

    // Lock file cleaned up
    const lockExists = await readFile(path.join(tempDir, 'e2e-host.lock')).catch(() => null);
    assert.equal(lockExists, null);

    const dispatchesAfterSuccess = nativeDispatches;
    await assert.rejects(executeNativePublishingPipeline({
      jobId: 'job-e2e-001', docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
      expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: opId,
      approval: approval(opId, semanticContext.fingerprint, '401', 1, 1),
      options: { workspaceRoot: tempDir, runner: countedRunner, durableLockOptions: { lockFilePath: path.join(tempDir, 'e2e-host.lock') } },
    }), /NATIVE_JOB_REPLAY_REFUSED/);
    assert.equal(nativeDispatches, dispatchesAfterSuccess, 'repeated job ID must be rejected before native dispatch');

    const secondWorktreeRoot = path.join(tempDir, 'second-worktree');
    await mkdir(secondWorktreeRoot, { recursive: true });
    const newOperationId = 'op-e2e-approved-2';
    await assert.rejects(executeNativePublishingPipeline({
      jobId: 'job-e2e-001', docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
      expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: newOperationId,
      approval: approval(newOperationId, semanticContext.fingerprint, '401', 1, 1),
      options: { workspaceRoot: secondWorktreeRoot, runner: countedRunner },
    }), /durable job claim already exists/);
    await assert.rejects(executeNativePublishingPipeline({
      jobId: 'job-e2e-002', docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
      expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: opId,
      approval: approval(opId, semanticContext.fingerprint, '401', 1, 1),
      options: { workspaceRoot: secondWorktreeRoot, runner: countedRunner },
    }), /durable approval claim already exists/);
    assert.equal(nativeDispatches, dispatchesAfterSuccess, 'cross-worktree job and approval replays must stop before native dispatch');
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine: ambiguous fixture creation records a barrier and retains the host lock', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-ambiguous-create-')));
  const lockPath = path.join(tempDir, 'machine.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = lockPath;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
  try {
    await writeFile(sourceDocxPath, await buildSyntheticDocxBuffer('simple-article'));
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
    await assert.rejects(executeNativePublishingPipeline({
      jobId: 'ambiguous-create', docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
      expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: opId,
      approval: approval(opId, semanticContext.fingerprint, '401', 1, 1),
      options: { workspaceRoot: tempDir, runner, recoveryStore },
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
  const sourceDocxPath = path.join(tempDir, 'article.docx');
  const worktreeRoots = [path.join(tempDir, 'worktree-a'), path.join(tempDir, 'worktree-b')];
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(tempDir, 'machine.lock');
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
  try {
    await Promise.all(worktreeRoots.map((root) => mkdir(root, { recursive: true })));
    await writeFile(sourceDocxPath, await buildSyntheticDocxBuffer('simple-article'));
    const opId = 'cross-worktree-single-use-operation';
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'cross-worktree-fingerprint', activeStoryIds: new Set(['401']), orphanStoryIds: new Set(),
      knownFrameIds: new Set(), knownArchetypeIds: new Set(), approvedOperationIds: new Set([opId]),
    };
    const signedApproval = approval(opId, semanticContext.fingerprint, '401', 1, 1);
    const nativeDispatchCounts = [0, 0];
    const requests = worktreeRoots.map((workspaceRoot, index) => executeNativePublishingPipeline({
      jobId: 'cross-worktree-shared-job', docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
      expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: opId, approval: signedApproval,
      options: { workspaceRoot, runner: async (input) => {
        nativeDispatchCounts[index] += 1;
        return host.runDispatch(input);
      } },
    }));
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
  const lockPath = path.join(tempDir, 'machine.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = lockPath;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
  try {
    await writeFile(sourceDocxPath, await buildSyntheticDocxBuffer('simple-article'));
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
    await assert.rejects(executeNativePublishingPipeline({
      jobId: 'interrupted-close', docxPath: sourceDocxPath, targetStoryId: '401', semanticContext,
      expectedVersion: 1, currentPlanVersion: 1, approvedOperationId: opId,
      approval: approval(opId, semanticContext.fingerprint, '401', 1, 1),
      options: { workspaceRoot: tempDir, runner, recoveryStore },
    }), /Failed to safely close target document/);
    assert.equal((await recoveryStore.getJobRecord('interrupted-close'))?.barrierActive, true);
    assert.ok(await readFile(lockPath, 'utf8'));
    assert.equal(host.app.documents.length, 1);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine E2E: refuses execution if host has open user documents', async () => {
  // Pre-seed host with an existing open document
  const fakeUserDoc = { id: 999, name: 'SecretUnsavedUserWork.indd', saved: false, modified: true };
  const host = createMockExtendScriptHost([fakeUserDoc]);
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-e2e-')));
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(tempDir, 'machine-wide-test.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const opId = 'op-refusal-docs';
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-issue-2026',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };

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
          approval: approval(opId, semanticContext.fingerprint, '401', 1, 1),
          options: {
            workspaceRoot: tempDir,
            runner: host.runDispatch,
            durableLockOptions: {
              lockFilePath: path.join(tempDir, 'e2e-host.lock'),
            },
          },
        });
      },
      (err: any) => {
        assert(err.message.includes('Refusing publish: Adobe InDesign host has 1 open document(s)'));
        return true;
      },
    );

    // Verify user document was not touched or closed
    assert.equal(host.documents.length, 1);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Publishing Engine E2E: refuses execution if host is in modal state', async () => {
  const host = createMockExtendScriptHost([], true); // modalState = true
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-e2e-')));
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(tempDir, 'machine-wide-test.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const opId = 'op-refusal-modal';
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-issue-2026',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };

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
          approval: approval(opId, semanticContext.fingerprint, '401', 1, 1),
          options: {
            workspaceRoot: tempDir,
            runner: host.runDispatch,
            durableLockOptions: {
              lockFilePath: path.join(tempDir, 'e2e-host.lock'),
            },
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

test('Native Publishing Engine E2E: rejects orphan story (uc29) fail-closed', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-e2e-')));
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(tempDir, 'machine-wide-test.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);
    const opId = 'op-orphan-reject';
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;

    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-issue-2026',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']), // uc29 is orphan!
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set(),
    };

    await assert.rejects(
      async () => {
        await executeNativePublishingPipeline({
          jobId: 'job-orphan-reject',
          docxPath: sourceDocxPath,
          targetStoryId: 'uc29', // Target orphan!
          semanticContext,
          expectedVersion: 1,
          currentPlanVersion: 1,
          approvedOperationId: opId,
          approval: approval(opId, semanticContext.fingerprint, 'uc29', 1, 1),
          options: {
            workspaceRoot: tempDir,
            runner: host.runDispatch,
            durableLockOptions: {
              lockFilePath: path.join(tempDir, 'e2e-host.lock'),
            },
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

test('Native Publishing Engine CLI: runNativePublishingCli writes manifest.json to runDir', async () => {
  const host = createMockExtendScriptHost();
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pub-cli-')));
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(tempDir, 'machine-wide-test.lock');

  try {
    const runId = 'cli-test-run-001';
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
    const outputDir = path.join(tempDir, 'cli-output');

    const result = await runNativePublishingCli(
      [
        '--run-id',
        runId,
        '--output-dir',
        outputDir,
        '--preset',
        '[High Quality Print]',
      ],
      {
        workspaceRoot: tempDir,
        runner: host.runDispatch,
        printStdout: false,
        approval: approval('cli-approved-op', 'fp-target-doc-live', 'auto', 1, 1),
      },
    );

    assert.equal(result.receipt.ok, true);
    assert.equal(result.receipt.runId, runId);

    // Verify manifest.json on disk
    const manifestPath = path.join(result.runDir, 'manifest.json');
    assert.equal(result.manifestPath, manifestPath);
    const manifestRaw = await readFile(manifestPath, 'utf8');
    const manifest = JSON.parse(manifestRaw);
    assert.equal(manifest.status, 'native-publishing-complete');
    assert.equal(manifest.receipt.jobId, `job-${runId}`);
    assert.equal(manifest.receipt.provenanceDigest, result.receipt.provenanceDigest);

    // Verify INDD derivative and PDF proof on disk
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
  process.env.FOLIOWEAVE_HOST_LOCK_PATH = path.join(tempDir, 'machine-wide-test.lock');
  const sourceDocxPath = path.join(tempDir, 'article.docx');
  const templatePath = path.join(tempDir, 'template.indd');

  try {
    const docxBuf = await buildSyntheticDocxBuffer('simple-article');
    await writeFile(sourceDocxPath, docxBuf);

    // Create a mock template INDD file
    const initialTemplateBytes = Buffer.from('MOCK-TEMPLATE-INDD-CONTENT-BEFORE-RUN');
    await writeFile(templatePath, initialTemplateBytes);
    const templateSha256Before = createHash('sha256').update(initialTemplateBytes).digest('hex');

    const opId = 'op-template-approved-1';
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
    const semanticContext: SemanticDocumentContext = {
      fingerprint: 'fp-template-issue',
      activeStoryIds: new Set(['401']),
      orphanStoryIds: new Set(['uc29']),
      knownFrameIds: new Set(['501']),
      knownArchetypeIds: new Set(),
      approvedOperationIds: new Set([opId]),
    };

    const receipt = await executeNativePublishingPipeline({
      jobId: 'job-template-001',
      docxPath: sourceDocxPath,
      targetStoryId: '401',
      semanticContext,
      templateInddPath: templatePath,
      expectedVersion: 1,
      currentPlanVersion: 1,
      approvedOperationId: opId,
      approval: approval(opId, semanticContext.fingerprint, '401', 1, 1),
      options: {
        workspaceRoot: tempDir,
        outputDir: path.join(tempDir, 'template-output'),
        runner: host.runDispatch,
        durableLockOptions: {
          lockFilePath: path.join(tempDir, 'template-host.lock'),
        },
      },
    });

    assert.equal(receipt.ok, true);

    // Verify template INDD file bytes were preserved unchanged (Invariant 2)
    const templateBytesAfter = await readFile(templatePath);
    const templateSha256After = createHash('sha256').update(templateBytesAfter).digest('hex');
    assert.equal(templateSha256After, templateSha256Before);
    assert.deepEqual(templateBytesAfter, initialTemplateBytes);

    // Verify derivative INDD is at a separate destination
    assert.notEqual(receipt.derivativeIndd.path, templatePath);
    assert(receipt.derivativeIndd.path.endsWith('.indd'));

    // Verify manifest.json on disk
    const manifestRaw = await readFile(path.join(receipt.runDir, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw);
    assert.equal(manifest.status, 'native-publishing-complete');
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
