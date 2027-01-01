import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { HostLockPayload } from '../packages/native-bridge/src/durable-host-lock.ts';
import type { NativeStageRecord } from '../src/server/production/neon106/native-run-stages.ts';
import { releaseStoppedDraftLock } from '../src/server/production/neon106/native-stage-recovery.ts';

function privateJson(path: string, data: unknown) {
  return writeFile(path, JSON.stringify(data), { mode: 0o600 });
}

async function stoppedDraft(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fw-draft-recovery-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runDir = join(root, 'run');
  await mkdir(runDir, { mode: 0o700 });
  const lockPath = join(root, 'native-indesign-host.lock');
  const resultPath = join(runDir, 'place-fixed-pages-result.json');
  const now = Date.now();
  const executionRunId = randomUUID();
  const jobId = randomUUID();
  const hostIdentity = 'Adobe InDesign 2026';
  const digest = 'a'.repeat(64);
  const record: NativeStageRecord = {
    stage: 'native_image_qc', status: 'reconciliation-required', errorCode: 'RUNNER_PROCESS_FAILED',
    executionRunId, jobId, hostIdentity, digest, updatedAt: new Date(now).toISOString(), documentId: '42',
  };
  const lock: HostLockPayload = {
    lockId: executionRunId, jobId, hostIdentity, sessionId: randomUUID(), worktreePath: process.cwd(),
    pid: 99_999_999, acquiredAt: new Date(now - 5_000).toISOString(), heartbeatAt: record.updatedAt,
    state: 'reconciliation-required', barrier: false,
    details: {
      stage: record.stage, step: 'place-fixed-pages', digest,
      error: 'RunnerSandboxError: RUNNER_PROCESS_FAILED: Host runtime reported an IPC error.',
    },
  };
  const result = {
    ok: false, capturedAt: new Date(now - 1_000).toISOString(), error: 'fixed-page-link-mismatch:2', line: 1482,
  };
  await privateJson(lockPath, lock);
  await privateJson(resultPath, result);
  const checked: string[] = [];
  const input = {
    runDir, lockPath, record, expectedDigest: digest, executionRunId,
    selectedAppName: async () => hostIdentity,
    isRunning: async (host: string) => host === hostIdentity,
    checkIdle: async (host: string) => { checked.push(host); },
  };
  return { input, lock, result, resultPath, checked };
}

test('a late open-only reply requires the exact disposable derivative and a clean host', async t => {
  const { input, lock, checked } = await stoppedDraft(t);
  Object.assign(input.record, { stage: 'native_compose', errorCode: 'RUNNER_TIMEOUT_UNKNOWN_OUTCOME' });
  const details = { ...lock.details, stage: 'native_compose', step: 'open-composed-idml',
    error: 'RunnerSandboxError: RUNNER_TIMEOUT_UNKNOWN_OUTCOME: Runner timed out after 30000ms; outcome unknown.' };
  await privateJson(input.lockPath, { ...lock, details });
  const bytes = Buffer.from('synthetic derivative');
  const name = 'composed-' + createHash('sha256').update(bytes).digest('hex').slice(0, 12);
  const filePath = join(input.runDir, name + '.idml');
  const prefix = join(input.runDir, 'open-composed-idml-');
  await privateJson(prefix + 'params.json', { operation: 'open-target-document', filePath, allowedFolder: input.runDir, allowUnsaved: true });
  await assert.rejects(releaseStoppedDraftLock(input), { code: 'ENOENT' });
  const reply = { ok: true, operation: 'open-target-document', capturedAt: new Date().toISOString(), name,
    documentId: '7', saved: false, filePath: null, pageCount: 1 };
  await privateJson(prefix + 'result.json', reply);
  await writeFile(filePath, 'different derivative');
  await assert.rejects(releaseStoppedDraftLock(input), /NATIVE_RECOVERY_SCOPE_CHANGED/);
  await writeFile(filePath, bytes);
  await privateJson(prefix + 'result.json', { ...reply, saved: true });
  await assert.rejects(releaseStoppedDraftLock(input));
  assert.deepEqual(checked, []);
  await privateJson(prefix + 'result.json', reply);
  await assert.rejects(releaseStoppedDraftLock({ ...input, checkIdle: async () => { throw new Error('still open'); } }), /still open/);
  assert.equal((await releaseStoppedDraftLock(input)).released, true);
  assert.deepEqual(checked, [lock.hostIdentity]);
});

test('a rejected image payload requires proof of an open-only conversion and no dispatch files', async t => {
  const { input, lock, checked, resultPath } = await stoppedDraft(t);
  await unlink(resultPath);
  const error = 'RunnerSandboxError: RUNNER_INVALID_INPUT: Dispatch params contain unsupported value type: undefined';
  const details = { ...lock.details, stage: 'native_compose', step: '02b-place-images', error };
  const name = 'composed-' + createHash('sha256').update('untouched').digest('hex').slice(0, 12);
  const filePath = join(input.runDir, name + '.idml');
  await writeFile(filePath, 'untouched');
  await privateJson(join(input.runDir, 'open-composed-idml-params.json'), {
    operation: 'open-target-document', filePath, allowedFolder: input.runDir, allowUnsaved: true,
  });
  const capturedAt = new Date(Date.parse(input.record.updatedAt) - 100).toISOString();
  await privateJson(join(input.runDir, 'open-composed-idml-result.json'), {
    ok: true, operation: 'open-target-document', capturedAt, name, documentId: '5', saved: false, filePath: null, pageCount: 4,
  });
  Object.assign(input.record, { stage: details.stage, errorCode: 'RUNNER_INVALID_INPUT', reason: error.slice('RunnerSandboxError: '.length) });
  await privateJson(input.lockPath, { ...lock, details: { ...details, step: 'compose-multi-article' } });
  await assert.rejects(releaseStoppedDraftLock(input));
  await privateJson(input.lockPath, { ...lock, details });
  const dispatched = join(input.runDir, details.step + '-params.json');
  await privateJson(dispatched, {});
  await assert.rejects(releaseStoppedDraftLock(input));
  await unlink(dispatched);
  assert.deepEqual(checked, []);
  assert.equal((await releaseStoppedDraftLock(input)).released, true);
  assert.deepEqual(checked, [lock.hostIdentity]);
});

test('recovery never sends an idle AppleEvent to a closed InDesign installation', async t => {
  const { input, lock, checked } = await stoppedDraft(t);
  const lockBytes = await readFile(input.lockPath);
  const record = structuredClone(input.record);
  const processes: string[] = [];
  input.isRunning = async host => { processes.push(host); return false; };
  await assert.rejects(releaseStoppedDraftLock(input), /NATIVE_HOST_UNAVAILABLE/);
  assert.deepEqual(processes, [lock.hostIdentity]);
  assert.deepEqual(checked, []);
  assert.deepEqual(await readFile(input.lockPath), lockBytes);
  assert.deepEqual(input.record, record);
});

test('recovery releases only the stopped, identified attempt after checking its host', async t => {
  const { input, lock, result, resultPath, checked } = await stoppedDraft(t);
  const receipt = await releaseStoppedDraftLock(input);
  assert.deepEqual(receipt, {
    released: true, executionRunId: lock.lockId, stage: input.record.stage,
    publicationApproved: false, printReady: false, resumable: false, next: 'start_issue_run',
  });
  assert.deepEqual(checked, [lock.hostIdentity]);
  await assert.rejects(readFile(input.lockPath), { code: 'ENOENT' });
  assert.equal(await readFile(resultPath, 'utf8'), JSON.stringify(result));
});

type Draft = Awaited<ReturnType<typeof stoppedDraft>>;
type Refusal = [string, RegExp | { code: string } | { name: string }, (draft: Draft) => void | Promise<void>];
const scopeChanged = /NATIVE_RECOVERY_SCOPE_CHANGED/;
const invalidEvidence = { name: 'ZodError' };
const refusals: Refusal[] = [
  ['wrong operator digest', scopeChanged, ({ input }) => { input.expectedDigest = 'b'.repeat(64); }],
  ['another execution', scopeChanged, ({ input }) => { input.executionRunId = randomUUID(); }],
  ['another job', scopeChanged, ({ input }) => { input.record.jobId = randomUUID(); }],
  ['another host', scopeChanged, ({ input }) => { input.record.hostIdentity = 'Adobe InDesign 2025'; }],
  ['changed installation', /NATIVE_HOST_IDENTITY_CHANGED/, ({ input }) => {
    input.selectedAppName = async () => 'Adobe InDesign 2025';
    input.isRunning = async () => assert.fail('must match the installation before checking its process');
  }],
  ['another lock digest', scopeChanged, ({ input, lock }) =>
    privateJson(input.lockPath, { ...lock, details: { ...lock.details, digest: 'c'.repeat(64) } })],
  ['running stage', scopeChanged, ({ input }) => { input.record.status = 'running'; }],
  ['timeout', scopeChanged, ({ input }) => { input.record.errorCode = 'RUNNER_TIMEOUT_UNKNOWN_OUTCOME'; }],
  ['live owner', /NATIVE_HOST_BUSY/, ({ input, lock }) => privateJson(input.lockPath, { ...lock, pid: process.pid })],
  ['crash during dispatch', invalidEvidence, ({ input, lock }) =>
    privateJson(input.lockPath, { ...lock, state: 'dispatched' })],
  ['no host response', { code: 'ENOENT' }, ({ resultPath }) => unlink(resultPath)],
  ['response predating this attempt', /NATIVE_RECOVERY_RECEIPT_STALE/, ({ resultPath, result }) =>
    privateJson(resultPath, { ...result, capturedAt: new Date(0).toISOString() })],
  ['response after the recorded failure', /NATIVE_RECOVERY_RECEIPT_STALE/, ({ input, resultPath, result }) =>
    privateJson(resultPath, { ...result, capturedAt: new Date(Date.parse(input.record.updatedAt) + 1).toISOString() })],
  ['successful response', invalidEvidence, ({ resultPath, result }) => privateJson(resultPath, { ...result, ok: true })],
  ['nonprivate response', /RECIPE_UNSAFE/, ({ resultPath }) => chmod(resultPath, 0o644)],
];

for (const [reason, expected, change] of refusals) {
  test(`recovery preserves the lock without probing the host for ${reason}`, async t => {
    const draft = await stoppedDraft(t);
    await change(draft);
    const before = await readFile(draft.input.lockPath);
    await assert.rejects(releaseStoppedDraftLock(draft.input), expected);
    assert.deepEqual(draft.checked, []);
    assert.deepEqual(await readFile(draft.input.lockPath), before);
  });
}

const duringIdleCheck: Refusal[] = [
  ['busy host', /NATIVE_HOST_NOT_IDLE/, () => { throw new Error('NATIVE_HOST_NOT_IDLE'); }],
  ['changed failure receipt', scopeChanged, ({ resultPath, result }) =>
    privateJson(resultPath, { ...result, error: 'fixed-page-link-mismatch:3' })],
  ['superseding success receipt', invalidEvidence, ({ resultPath, result }) =>
    privateJson(resultPath, { ...result, ok: true })],
  ['changed lock session', scopeChanged, ({ input, lock }) =>
    privateJson(input.lockPath, { ...lock, sessionId: randomUUID() })],
  ['byte-identical replacement lock', /HOST_LOCK_UPDATE_IDENTITY_MISMATCH/, async ({ input, lock }) => {
    const replacement = input.lockPath + '.new';
    await privateJson(replacement, lock);
    await rename(replacement, input.lockPath);
  }],
];

for (const [reason, expected, change] of duringIdleCheck) {
  test(`recovery preserves the current lock on ${reason} during the idle check`, async t => {
    const draft = await stoppedDraft(t);
    const { input, lock, checked } = draft;
    let current = await readFile(input.lockPath);
    await assert.rejects(releaseStoppedDraftLock({
      ...input,
      checkIdle: async host => {
        await input.checkIdle(host);
        await change(draft);
        current = await readFile(input.lockPath);
      },
    }), expected);
    assert.deepEqual(checked, [lock.hostIdentity]);
    assert.deepEqual(await readFile(input.lockPath), current);
  });
}

test('rejected PDF coverage requires the complete local save, reopen and export chain and stable bytes', async t => {
  const { input, lock, checked } = await stoppedDraft(t);
  const reason = 'PDF_TEXT_COVERAGE_FAILED: The rendered PDF contains an extra occurrence of supplemental Word text.';
  const step = 'export-pdf-proof';
  const stage = 'native_proof_render';
  Object.assign(input.record, { stage, errorCode: 'PDF_TEXT_COVERAGE_FAILED', reason });
  const details = { ...lock.details, step, stage, error: 'PdfProofExportError: ' + reason };
  await privateJson(input.lockPath, { ...lock, details });
  const stem = '012345abcdef-' + randomUUID();
  const expectedPath = join(input.runDir, 'derivative-' + stem + '.indd');
  const destinationPath = join(input.runDir, 'proof-' + stem + '.pdf');
  await writeFile(expectedPath, 'synthetic document');
  await writeFile(destinationPath, 'synthetic proof');
  const reply = { ok: true, capturedAt: input.record.updatedAt };
  const doc = { ...reply, saved: true, modified: false };
  await privateJson(join(input.runDir, 'save-indd-derivative-result.json'), {
    ...doc, operation: 'save-indd-derivative', documentId: '42', savedPath: expectedPath,
  });
  await privateJson(join(input.runDir, 'reopen-indd-derivative-result.json'), {
    ...doc, operation: 'open-target-document', documentId: '43', filePath: expectedPath, pageCount: 4,
  });
  await privateJson(join(input.runDir, step + '-params.json'), {
    operation: step, expectedNativeDocumentId: 43, expectedPath, destinationPath,
    allowedFolder: input.runDir, pdfExportPreset: 'preset',
  });
  const path = join(input.runDir, step + '-result.json');
  const exported = { ...reply, operation: step, documentId: '43', outputPath: destinationPath, pageCount: 4, pdfExportPreset: 'preset' };
  for (const mismatch of [{ documentId: '42' }, { pageCount: 3 }, { outputPath: expectedPath }, { capturedAt: '2020-01-01T00:00:00.000Z' }]) {
    await privateJson(path, { ...exported, ...mismatch });
    await assert.rejects(releaseStoppedDraftLock(input), /NATIVE_RECOVERY_SCOPE_CHANGED/);
  }
  assert.deepEqual(checked, []);
  await privateJson(path, exported);
  await assert.rejects(releaseStoppedDraftLock({
    ...input, checkIdle: async () => writeFile(destinationPath, 'concurrent change'),
  }), /NATIVE_RECOVERY_SCOPE_CHANGED/);
  const released = await releaseStoppedDraftLock(input);
  assert.equal(released.released, true);
  assert.equal(released.resumable, false);
  assert.equal(released.publicationApproved, false);
});
