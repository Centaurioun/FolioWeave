import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SemanticDocumentContext } from '../packages/contracts/src/index.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import {
  safeCleanupDerivativeFiles,
  safeCloseTargetDocument,
} from '../packages/native-bridge/src/cleanup.ts';
import {
  HostLockConflictError,
  NativeHostLock,
} from '../packages/native-bridge/src/host-lock.ts';
import { acquireDurableHostLock } from '../packages/native-bridge/src/durable-host-lock.ts';
import {
  InddDerivativeError,
  produceEditableInddDerivative,
} from '../packages/native-bridge/src/indd-derivative-service.ts';
import {
  assertHostIdleAndClean,
  HostPreflightError,
  validateTargetDocument,
} from '../packages/native-bridge/src/preflight.ts';
import {
  DurableRecoveryStore,
  reconcileJob,
  releaseReconciledHostLock,
} from '../packages/native-bridge/src/recovery-engine.ts';
import {
  DocxPlacementError,
  placeDocxIntoNativeStory,
} from '../packages/native-bridge/src/story-placement-service.ts';
import { createMockExtendScriptHost } from './helpers/extendscript-vm-harness.ts';

test('Native Recovery: NativeHostLock acquire, inspect, and release', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-recovery-lock-'));
  const lockFilePath = path.join(tempDir, 'machine.lock');

  try {
    const lock = new NativeHostLock({ lockFilePath, heartbeatIntervalMs: 0 });

    const statusBefore = await lock.inspect();
    assert.equal(statusBefore.locked, false);

    const handle = await lock.acquire('job-recovery-01');
    assert.equal(handle.state, 'reserved');
    assert.equal(handle.payload.jobId, 'job-recovery-01');
    assert.equal(handle.payload.pid, process.pid);
    assert(handle.payload.worktreePath.length > 0);

    const statusWhileLocked = await lock.inspect();
    assert.equal(statusWhileLocked.locked, true);
    assert.equal(statusWhileLocked.payload?.jobId, 'job-recovery-01');
    assert.equal(statusWhileLocked.isStale, false);

    await lock.release(handle, 'normal-completion');
    assert.equal(handle.isReleased, true);

    const statusAfter = await lock.inspect();
    assert.equal(statusAfter.locked, false);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Recovery: Preflight assertHostIdleAndClean passes when 0 documents and not modal', async () => {
  const host = createMockExtendScriptHost([], false);
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-preflight-'));

  try {
    const res = await assertHostIdleAndClean(host.runDispatch, { runDir: tempDir });
    assert.equal(res.ok, true);
    assert.equal(res.idle, true);
    assert.equal(res.openDocCount, 0);
    assert.equal(res.modalState, false);
    assert.equal(res.hostName, 'Adobe InDesign');
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Recovery: Preflight assertHostIdleAndClean fails closed when user documents are open', async () => {
  // Pre-seed mock host with an open user document
  const host = createMockExtendScriptHost([]);
  const userDoc = host.app.documents.add();
  userDoc.name = 'ImportantClientMagazine.indd';

  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-preflight-dirty-'));

  try {
    await assert.rejects(
      async () => {
        await assertHostIdleAndClean(host.runDispatch, { runDir: tempDir });
      },
      (err: unknown) => {
        assert(err instanceof HostPreflightError);
        assert.equal(err.code, 'HOST_DIRTY_OPEN_DOCUMENTS');
        assert(err.message.includes('Refusing publish: Adobe InDesign host has 1 open document(s)'));
        return true;
      },
    );

    // Guard: The user's document was NEVER touched or closed
    assert.equal(host.app.documents.length, 1);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Recovery: Preflight assertHostIdleAndClean fails closed when host is in modal state', async () => {
  const host = createMockExtendScriptHost([], true); // modalState = true
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-preflight-modal-'));

  try {
    await assert.rejects(
      async () => {
        await assertHostIdleAndClean(host.runDispatch, { runDir: tempDir });
      },
      (err: unknown) => {
        assert(err instanceof HostPreflightError);
        assert.equal(err.code, 'HOST_MODAL_STATE');
        return true;
      },
    );
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Recovery: validateTargetDocument ensures exact document identity and file path', () => {
  const doc = { id: 1042, fullName: '/path/to/target.indd', filePath: '/path/to' };

  // Exact ID and path matches
  assert.equal(validateTargetDocument(doc, 1042, '/path/to/target.indd'), true);
  assert.equal(validateTargetDocument(doc, '1042', '/path/to/target.indd'), true);

  // ID mismatch fails
  assert.equal(validateTargetDocument(doc, 9999, '/path/to/target.indd'), false);

  // Path mismatch fails
  assert.equal(validateTargetDocument(doc, 1042, '/different/path.indd'), false);

  // Missing ID fails
  assert.equal(validateTargetDocument({ id: null }, 1042), false);
});

test('Native Recovery: Safe close closes ONLY the targeted document and protects foreign docs', async () => {
  const host = createMockExtendScriptHost([]);
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-safe-close-'));

  try {
    // 1. Create a user document (must stay open)
    const foreignDoc = host.app.documents.add();
    foreignDoc.name = 'UnrelatedUserWork.indd';
    foreignDoc.save({ fsName: path.join(tempDir, 'UnrelatedUserWork.indd') });

    // 2. Create target synthetic derivative
    const targetDoc = host.app.documents.add();
    const targetPath = path.join(tempDir, 'disposable-target.indd');
    targetDoc.save({ fsName: targetPath });

    assert.equal(host.app.documents.length, 2);

    // 3. Safe close target document
    const closeReceipt = await safeCloseTargetDocument({
      runDir: tempDir,
      runner: host.runDispatch,
      expectedNativeDocumentId: targetDoc.id,
      expectedPath: targetPath,
    });

    assert.equal(closeReceipt.ok, true);
    assert.equal(closeReceipt.remainingDocumentCount, 1);

    // Verify foreign document is still open and untouched!
    assert.equal(host.app.documents.length, 1);
    assert.equal(host.app.documents.item(0).id, foreignDoc.id);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Recovery: safeCleanupDerivativeFiles protects source templates and outside files', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-cleanup-'));
  const runDir = path.join(tempDir, 'run-dir');
  const outsideDir = path.join(tempDir, 'outside');
  await writeFile(path.join(tempDir, 'run-dir-temp.txt'), 'content');

  try {
    const protectedTemplatePath = path.join(runDir, 'template.indd');
    const disposableDerivativePath = path.join(runDir, 'derivative.indd');
    const outsideFilePath = path.join(outsideDir, 'important.docx');

    await mkdir(runDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(protectedTemplatePath, 'TEMPLATE-BYTES');
    await writeFile(disposableDerivativePath, 'DISPOSABLE-BYTES');
    await writeFile(outsideFilePath, 'DO-NOT-DELETE');

    const result = await safeCleanupDerivativeFiles(
      runDir,
      [protectedTemplatePath, disposableDerivativePath, outsideFilePath],
      [protectedTemplatePath],
    );

    // Only disposable derivative inside runDir is deleted
    assert.deepEqual(result.deleted, [disposableDerivativePath]);
    assert.deepEqual([...result.skipped].sort(), [outsideFilePath, protectedTemplatePath].sort());

    const templateExists = await readFile(protectedTemplatePath, 'utf8').catch(() => null);
    assert.equal(templateExists, 'TEMPLATE-BYTES');

    const outsideExists = await readFile(outsideFilePath, 'utf8').catch(() => null);
    assert.equal(outsideExists, 'DO-NOT-DELETE');
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Recovery: DurableRecoveryStore persists state transitions and recovery barrier', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-recovery-store-'));

  try {
    const store = new DurableRecoveryStore(tempDir);

    await store.recordTransition('job-rec-001', 'PENDING', {
      runId: 'run-rec-001',
      targetStoryId: '401',
      docxSha256: 'abc123sha',
    });

    const pending = await store.getJobRecord('job-rec-001');
    assert.equal(pending?.state, 'PENDING');
    assert.equal(pending?.barrierActive, false);
    assert.equal(pending?.transitions.length, 1);

    await store.recordTransition('job-rec-001', 'ACQUIRED');
    await store.recordTransition('job-rec-001', 'EXECUTING');

    // Ambiguous timeout creates recovery barrier
    await store.recordTransition('job-rec-001', 'UNKNOWN_RECOVERY_BARRIER', {
      details: { error: 'AppleEvent timeout after 15000ms' },
    });

    const barrierRec = await store.getJobRecord('job-rec-001');
    assert.equal(barrierRec?.state, 'UNKNOWN_RECOVERY_BARRIER');
    assert.equal(barrierRec?.barrierActive, true);
    assert(barrierRec?.barrierReason?.includes('AppleEvent timeout'));
    assert.equal(barrierRec?.transitions.length, 4);

    const activeBarrier = await store.getActiveBarrier('job-rec-001');
    assert.equal(activeBarrier?.jobId, 'job-rec-001');
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Recovery: reconcileJob reconciles crashed job to success when artifacts verified', async () => {
  const host = createMockExtendScriptHost([]);
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-reconcile-success-')));
  const runDir = path.join(tempDir, 'run-1');
  await mkdir(runDir, { recursive: true });

  try {
    const store = new DurableRecoveryStore(tempDir);
    const lockFilePath = path.join(tempDir, 'machine-wide.lock');
    await store.recordTransition('job-crashed-01', 'PENDING', {
      runId: 'run-1', runDir, targetStoryId: '401', docxSha256: 'd'.repeat(64), expectedVersion: 2,
    });
    const uncertainLock = await acquireDurableHostLock('job-crashed-01', { lockFilePath, heartbeatIntervalMs: 0 });
    await uncertainLock.transitionState('dispatched');
    await uncertainLock.transitionState('unknown-outcome');
    await uncertainLock.transitionState('reconciliation-required');
    const hostLockId = uncertainLock.payload.lockId;
    const persistedLock = JSON.parse(await readFile(lockFilePath, 'utf8'));
    persistedLock.pid = 99999999; // Synthetic crash: original owner is no longer running.
    persistedLock.heartbeatAt = new Date(Date.now() - 3_600_000).toISOString();
    await writeFile(lockFilePath, JSON.stringify(persistedLock));

    const inddPath = path.join(runDir, 'derivative.indd');
    const pdfPath = path.join(runDir, 'proof.pdf');
    const manifestPath = path.join(runDir, 'manifest.json');

    await writeFile(inddPath, 'SYNTHETIC-INDD-CONTENT');
    await writeFile(pdfPath, '%PDF-1.4\n%Proof\n%%EOF');
    const inddSha256 = createHash('sha256').update('SYNTHETIC-INDD-CONTENT').digest('hex');
    const pdfSha256 = createHash('sha256').update('%PDF-1.4\n%Proof\n%%EOF').digest('hex');
    const manifestBytes = JSON.stringify({ status: 'native-publishing-complete', receipt: {
      jobId: 'job-crashed-01', runId: 'run-1', sourceDocx: { sha256: 'd'.repeat(64) },
      derivativeIndd: { sha256: inddSha256 }, pdfProof: { sha256: pdfSha256 }, provenanceDigest: 'f'.repeat(64),
    } });
    await writeFile(manifestPath, manifestBytes);

    await store.recordTransition('job-crashed-01', 'ACQUIRED', { hostLockId, destinationInddPath: inddPath, destinationPdfPath: pdfPath });
    await store.recordTransition('job-crashed-01', 'EXECUTING', { details: { host: { name: 'Adobe InDesign', version: '21.6.0.57' } } });
    await store.recordTransition('job-crashed-01', 'UNKNOWN_RECOVERY_BARRIER', {
      runId: 'run-1',
      runDir,
      hostLockId,
      destinationInddPath: inddPath,
      destinationPdfPath: pdfPath,
      expectedInddSha256: inddSha256,
      expectedPdfSha256: pdfSha256,
      details: { error: 'Network blip during publish' },
    });

    const outcome = await reconcileJob('job-crashed-01', {
      recoveryStore: store,
      runner: host.runDispatch,
      runDir,
      lockFilePath,
    });

    assert.equal(outcome.status, 'reconciled-success', JSON.stringify(outcome.details));
    assert.equal(outcome.canReclaimLock, true);

    const reconciledRecord = await store.getJobRecord('job-crashed-01');
    assert.equal(reconciledRecord?.state, 'RECONCILED');
    assert.equal(reconciledRecord?.barrierActive, false);
    assert.equal(reconciledRecord?.reconciliationOutcome?.details.lockId, hostLockId);

    await assert.rejects(releaseReconciledHostLock('job-crashed-01', 'wrong-lock-identity', {
      recoveryStore: store, lockFilePath, runner: host.runDispatch,
    }), /RECONCILIATION_PROOF_MISMATCH/);
    await writeFile(inddPath, 'tampered-after-reconciliation');
    await assert.rejects(releaseReconciledHostLock('job-crashed-01', hostLockId, {
      recoveryStore: store, lockFilePath, runner: host.runDispatch,
    }), /ARTIFACT_EVIDENCE_MISMATCH/);
    await writeFile(inddPath, 'SYNTHETIC-INDD-CONTENT');
    const recordFilePath = path.join(store.storeDirectory, 'job-job-crashed-01.json');
    const originalRecordBytes = await readFile(recordFilePath, 'utf8');
    const alteredRecord = JSON.parse(originalRecordBytes);
    alteredRecord.reconciliationOutcome.details.artifactDetails.pdfSha256 = '0'.repeat(64);
    await writeFile(recordFilePath, JSON.stringify(alteredRecord));
    await assert.rejects(releaseReconciledHostLock('job-crashed-01', hostLockId, {
      recoveryStore: store, lockFilePath, runner: host.runDispatch,
    }), /RECONCILIATION_PROOF_MISMATCH/);
    await writeFile(recordFilePath, originalRecordBytes);
    const lockBytes = await readFile(lockFilePath, 'utf8');
    const alteredLock = JSON.parse(lockBytes);
    alteredLock.state = 'reserved';
    await writeFile(lockFilePath, JSON.stringify(alteredLock));
    await assert.rejects(releaseReconciledHostLock('job-crashed-01', hostLockId, {
      recoveryStore: store, lockFilePath, runner: host.runDispatch,
    }), /HOST_LOCK_IDENTITY_MISMATCH/);
    await writeFile(lockFilePath, lockBytes);
    await writeFile(manifestPath, JSON.stringify({ status: 'native-publishing-complete' }));
    await assert.rejects(releaseReconciledHostLock('job-crashed-01', hostLockId, {
      recoveryStore: store, lockFilePath, runner: host.runDispatch,
    }), /RECONCILIATION_PROOF_MISMATCH|ARTIFACT_EVIDENCE_MISMATCH/);
    await writeFile(manifestPath, manifestBytes);
    const releaseSteps: string[] = [];
    const legacyRunner: typeof host.runDispatch = async input => {
      releaseSteps.push(input.stepName);
      const result = await host.runDispatch(input);
      delete result.parsedResult.host.modalObservation;
      return result;
    };
    await assert.rejects(releaseReconciledHostLock('job-crashed-01', hostLockId, {
      recoveryStore: store, lockFilePath, runner: legacyRunner,
    }), /HOST_EVIDENCE_MISMATCH/);
    assert.equal(await readFile(lockFilePath, 'utf8'), lockBytes);

    const released = await releaseReconciledHostLock('job-crashed-01', hostLockId, {
      recoveryStore: store, lockFilePath, runner: async input => {
        releaseSteps.push(input.stepName);
        return host.runDispatch(input);
      },
    });
    assert.equal(releaseSteps.length, 2);
    assert.notEqual(releaseSteps[0], releaseSteps[1]);
    assert.match(releaseSteps[0]!, /^operator-release-preflight-/);
    assert.equal(released.released, true);
    assert.equal(released.lockId, hostLockId);
    assert.equal(await readFile(lockFilePath, 'utf8').catch(() => null), null);
    await assert.rejects(releaseReconciledHostLock('job-crashed-01', hostLockId, {
      recoveryStore: store, lockFilePath, runner: host.runDispatch,
    }), /HOST_LOCK_IDENTITY_MISMATCH/);

    const nextLock = await acquireDurableHostLock('job-after-recovery', { lockFilePath, heartbeatIntervalMs: 0 });
    assert.equal(nextLock.payload.jobId, 'job-after-recovery');
    await nextLock.release();
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Recovery: complete manifest reconciles success after a lost response before terminal job persistence', async () => {
  const host = createMockExtendScriptHost([]);
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-reconcile-lost-response-')));
  const runDir = path.join(tempDir, 'run');
  const lockFilePath = path.join(tempDir, 'machine-wide.lock');
  await mkdir(runDir, { recursive: true });
  try {
    const store = new DurableRecoveryStore(tempDir);
    const inddPath = path.join(runDir, 'derivative.indd');
    const pdfPath = path.join(runDir, 'proof.pdf');
    const sourceSha256 = 'd'.repeat(64);
    await writeFile(inddPath, 'completed-indd-bytes');
    await writeFile(pdfPath, '%PDF-1.4\ncomplete\n%%EOF');
    const inddSha256 = createHash('sha256').update('completed-indd-bytes').digest('hex');
    const pdfSha256 = createHash('sha256').update('%PDF-1.4\ncomplete\n%%EOF').digest('hex');
    await writeFile(path.join(runDir, 'manifest.json'), JSON.stringify({ status: 'native-publishing-complete', receipt: {
      jobId: 'lost-response-job', runId: 'run-lost-response', sourceDocx: { sha256: sourceSha256 },
      derivativeIndd: { sha256: inddSha256 }, pdfProof: { sha256: pdfSha256 }, provenanceDigest: 'f'.repeat(64),
    } }));

    await store.recordTransition('lost-response-job', 'PENDING', {
      runId: 'run-lost-response', runDir, targetStoryId: '401', docxSha256: sourceSha256, expectedVersion: 1,
      workingInddPath: path.join(runDir, 'fixture.indd'), destinationInddPath: inddPath, destinationPdfPath: pdfPath,
    });
    const lock = await acquireDurableHostLock('lost-response-job', { lockFilePath, heartbeatIntervalMs: 0 });
    await lock.transitionState('dispatched');
    const persistedLock = JSON.parse(await readFile(lockFilePath, 'utf8'));
    persistedLock.pid = 99999999;
    await writeFile(lockFilePath, JSON.stringify(persistedLock));
    await store.recordTransition('lost-response-job', 'ACQUIRED', { hostLockId: lock.payload.lockId });
    await store.recordTransition('lost-response-job', 'EXECUTING', {
      details: { host: { name: 'Adobe InDesign', version: '21.6.0.57' } },
    });

    const outcome = await reconcileJob('lost-response-job', { recoveryStore: store, lockFilePath, runner: host.runDispatch });
    assert.equal(outcome.status, 'reconciled-success');
    await releaseReconciledHostLock('lost-response-job', lock.payload.lockId, {
      recoveryStore: store, lockFilePath, runner: host.runDispatch,
    });
    assert.equal(await readFile(inddPath, 'utf8'), 'completed-indd-bytes');
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Recovery: offline assessment never clears a recovery barrier', async () => {
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-reconcile-offline-')));
  const store = new DurableRecoveryStore(tempDir);
  try {
    await store.recordTransition('offline-job', 'UNKNOWN_RECOVERY_BARRIER', { runDir: tempDir });
    const outcome = await reconcileJob('offline-job', {
      recoveryStore: store,
      lockFilePath: path.join(tempDir, 'offline-host.lock'),
    });
    assert.equal(outcome.status, 'reconciliation-blocked');
    assert.equal(outcome.canReclaimLock, false);
    assert.equal((await store.getJobRecord('offline-job'))?.barrierActive, true);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Recovery: a stale reserved job with durable pre-dispatch evidence can be cleaned without host access', async () => {
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-reconcile-pre-dispatch-')));
  const lockFilePath = path.join(tempDir, 'machine-wide.lock');
  try {
    const store = new DurableRecoveryStore(tempDir);
    const lock = await acquireDurableHostLock('pre-dispatch-job', { lockFilePath, heartbeatIntervalMs: 0 });
    const lockId = lock.payload.lockId;
    const persistedLock = JSON.parse(await readFile(lockFilePath, 'utf8'));
    persistedLock.pid = 99999999;
    await writeFile(lockFilePath, JSON.stringify(persistedLock));
    await store.recordTransition('pre-dispatch-job', 'PENDING', { runDir: tempDir });
    await store.recordTransition('pre-dispatch-job', 'ACQUIRED', { hostLockId: lockId });

    const outcome = await reconcileJob('pre-dispatch-job', { recoveryStore: store, lockFilePath });
    assert.equal(outcome.status, 'reconciled-failure-cleaned');
    assert.equal(outcome.canReclaimLock, true);
    assert.equal((await store.getJobRecord('pre-dispatch-job'))?.barrierActive, false);

    const [releaseResult, acquisitionResult] = await Promise.allSettled([
      releaseReconciledHostLock('pre-dispatch-job', lockId, { recoveryStore: store, lockFilePath }),
      acquireDurableHostLock('next-job', { lockFilePath, heartbeatIntervalMs: 0 }),
    ]);
    assert.equal(releaseResult.status, 'fulfilled');
    if (acquisitionResult.status === 'fulfilled') {
      assert.equal(acquisitionResult.value.payload.jobId, 'next-job');
      await acquisitionResult.value.release();
    } else {
      assert(acquisitionResult.reason instanceof HostLockConflictError);
      const nextLock = await acquireDurableHostLock('next-job', { lockFilePath, heartbeatIntervalMs: 0 });
      await nextLock.release();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Recovery: ambiguous post-dispatch partial output requires operator quiescence and preserves bytes', async () => {
  const host = createMockExtendScriptHost([]);
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-reconcile-quiescence-')));
  const runDir = path.join(tempDir, 'run');
  const lockFilePath = path.join(tempDir, 'machine-wide.lock');
  await mkdir(runDir, { recursive: true });
  try {
    const store = new DurableRecoveryStore(tempDir);
    const lock = await acquireDurableHostLock('ambiguous-job', { lockFilePath, heartbeatIntervalMs: 0 });
    const lockId = lock.payload.lockId;
    await lock.transitionState('dispatched');
    await lock.transitionState('unknown-outcome');
    await lock.transitionState('reconciliation-required');
    const persistedLock = JSON.parse(await readFile(lockFilePath, 'utf8'));
    persistedLock.pid = 99999999;
    await writeFile(lockFilePath, JSON.stringify(persistedLock));

    const partialIndd = path.join(runDir, 'partial.indd');
    await store.recordTransition('ambiguous-job', 'ACQUIRED', { runDir, hostLockId: lockId });
    await store.recordTransition('ambiguous-job', 'EXECUTING', { details: { host: { name: 'Adobe InDesign', version: '21.6.0.57' } } });
    await store.recordTransition('ambiguous-job', 'UNKNOWN_RECOVERY_BARRIER', {
      destinationInddPath: partialIndd,
      details: { error: 'fixture response was lost' },
    });

    const blocked = await reconcileJob('ambiguous-job', { recoveryStore: store, lockFilePath, runner: host.runDispatch });
    assert.equal(blocked.status, 'reconciliation-blocked');
    assert.equal((await store.getJobRecord('ambiguous-job'))?.barrierActive, true);

    await writeFile(partialIndd, 'synthetic partial native output');
    const blockedPartial = await reconcileJob('ambiguous-job', { recoveryStore: store, lockFilePath, runner: host.runDispatch });
    assert.equal(blockedPartial.status, 'reconciliation-blocked');

    const operatorQuiescence = {
      jobId: 'ambiguous-job', lockId, operatorId: 'synthetic-operator',
      method: 'manual-quit-and-relaunch' as const, confirmedAt: new Date().toISOString(),
      hostName: 'Adobe InDesign', hostVersion: '21.6.0.57',
    };
    const reconciled = await reconcileJob('ambiguous-job', {
      recoveryStore: store, lockFilePath, runner: host.runDispatch, operatorQuiescence,
    });
    assert.equal(reconciled.status, 'reconciled-failure-cleaned', JSON.stringify(reconciled.details));
    assert.equal(reconciled.canReclaimLock, true);
    assert.equal(await readFile(partialIndd, 'utf8'), 'synthetic partial native output');

    await writeFile(partialIndd, 'tampered after reconciliation');
    await assert.rejects(releaseReconciledHostLock('ambiguous-job', lockId, {
      recoveryStore: store, lockFilePath, runner: host.runDispatch,
    }), /ARTIFACT_EVIDENCE_MISMATCH/);
    await writeFile(partialIndd, 'synthetic partial native output');

    await releaseReconciledHostLock('ambiguous-job', lockId, {
      recoveryStore: store, lockFilePath, runner: host.runDispatch,
    });
    assert.equal(await readFile(partialIndd, 'utf8'), 'synthetic partial native output');
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Recovery: hash mismatch blocks even with a clean live host', async () => {
  const host = createMockExtendScriptHost([]);
  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-reconcile-hash-')));
  const runDir = path.join(tempDir, 'run');
  const lockFilePath = path.join(tempDir, 'machine-wide.lock');
  await mkdir(runDir, { recursive: true });
  try {
    const inddPath = path.join(runDir, 'derivative.indd');
    const pdfPath = path.join(runDir, 'proof.pdf');
    await writeFile(inddPath, 'actual-indd');
    await writeFile(pdfPath, 'actual-pdf');
    await writeFile(path.join(runDir, 'manifest.json'), JSON.stringify({ status: 'native-publishing-complete' }));
    const store = new DurableRecoveryStore(tempDir);
    const uncertainLock = await acquireDurableHostLock('hash-job', { lockFilePath, heartbeatIntervalMs: 0 });
    await uncertainLock.transitionState('dispatched');
    await uncertainLock.transitionState('unknown-outcome');
    await uncertainLock.transitionState('reconciliation-required');
    const deadOwnerPayload = JSON.parse(await readFile(lockFilePath, 'utf8'));
    deadOwnerPayload.pid = 99999999;
    await writeFile(lockFilePath, JSON.stringify(deadOwnerPayload));
    await store.recordTransition('hash-job', 'EXECUTING', { details: { host: { name: 'Adobe InDesign', version: '21.6.0.57' } } });
    await store.recordTransition('hash-job', 'UNKNOWN_RECOVERY_BARRIER', {
      hostLockId: uncertainLock.payload.lockId,
      runDir, destinationInddPath: inddPath, destinationPdfPath: pdfPath,
      expectedInddSha256: '0'.repeat(64), expectedPdfSha256: createHash('sha256').update('actual-pdf').digest('hex'),
    });
    const outcome = await reconcileJob('hash-job', { recoveryStore: store, runner: host.runDispatch, lockFilePath });
    assert.equal(outcome.status, 'reconciliation-blocked');
    assert.equal(outcome.canReclaimLock, false);
    assert.equal((await store.getJobRecord('hash-job'))?.barrierActive, true);
    await assert.rejects(releaseReconciledHostLock('hash-job', uncertainLock.payload.lockId, {
      recoveryStore: store, lockFilePath,
    }), /RECONCILIATION_PROOF_MISMATCH/);
    await assert.rejects(acquireDurableHostLock('must-remain-blocked', {
      lockFilePath, heartbeatIntervalMs: 0,
    }), HostLockConflictError);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Native Recovery: reconcileJob blocks reclamation if unrelated user documents are open', async () => {
  const host = createMockExtendScriptHost([]);
  const foreignDoc = host.app.documents.add();
  foreignDoc.name = 'PrivateUserDocument.indd';

  const tempDir = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-reconcile-blocked-')));
  const runDir = path.join(tempDir, 'run-2');
  await mkdir(runDir, { recursive: true });

  try {
    const store = new DurableRecoveryStore(tempDir);
    const lockFilePath = path.join(tempDir, 'machine-wide.lock');
    const foreignLock = await acquireDurableHostLock('job-crashed-02', { lockFilePath, heartbeatIntervalMs: 0 });
    await foreignLock.transitionState('dispatched');
    await foreignLock.transitionState('unknown-outcome');
    await foreignLock.transitionState('reconciliation-required');
    const deadOwnerPayload = JSON.parse(await readFile(lockFilePath, 'utf8'));
    deadOwnerPayload.pid = 99999999;
    await writeFile(lockFilePath, JSON.stringify(deadOwnerPayload));
    await store.recordTransition('job-crashed-02', 'ACQUIRED', { hostLockId: foreignLock.payload.lockId });
    await store.recordTransition('job-crashed-02', 'EXECUTING', { details: { host: { name: 'Adobe InDesign', version: '21.6.0.57' } } });
    await store.recordTransition('job-crashed-02', 'UNKNOWN_RECOVERY_BARRIER', {
      runId: 'run-2',
      hostLockId: foreignLock.payload.lockId,
      runDir,
      nativeDocId: 99999,
      details: { error: 'Crashed worker process' },
    });

    const outcome = await reconcileJob('job-crashed-02', {
      recoveryStore: store,
      runner: host.runDispatch,
      runDir,
      lockFilePath,
    });

    assert.equal(outcome.status, 'reconciliation-blocked');
    assert.equal(outcome.canReclaimLock, false);
    assert((outcome.details.reason as string).includes('foreign user documents cannot be touched automatically'));

    // Invariant: User document remains open and untouched!
    assert.equal(host.app.documents.length, 1);
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('Data Integrity: produceEditableInddDerivative refuses in-place template overwrite', async () => {
  const host = createMockExtendScriptHost([]);
  const tempDir = await mkdtemp(path.join(tmpdir(), 'fw-template-guard-'));
  const templatePath = path.join(tempDir, 'original-template.indd');

  try {
    const doc = host.app.documents.add();
    doc.save({ fsName: templatePath });
    await writeFile(templatePath, 'ORIGINAL-TEMPLATE-BYTES');

    await assert.rejects(
      async () => {
        await produceEditableInddDerivative({
          runDir: tempDir,
          targetDocument: {
            nativeDocumentId: doc.id,
            filePath: templatePath,
          },
          destinationInddPath: templatePath, // Overwriting template!
          allowedFolder: tempDir,
          sourceFilesToProtect: [templatePath],
          runner: host.runDispatch,
        });
      },
      (err: unknown) => {
        assert(err instanceof InddDerivativeError);
        assert.equal(err.code, 'KAYNAK_UZERINE_YAZILAMAZ');
        assert(err.message.includes('Overwriting source template in-place is forbidden'));
        return true;
      },
    );

    // Template remains untouched
    const content = await readFile(templatePath, 'utf8');
    assert.equal(content, 'ORIGINAL-TEMPLATE-BYTES');
  } finally {
    host.cleanup();
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
});
