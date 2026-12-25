import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SemanticDocumentContext } from '../packages/contracts/src/index.ts';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import { buildSyntheticDocxBuffer } from '../packages/fixtures/src/index.ts';
import {
  executeCoordinatedNativePublishingPipeline,
  executeSyntheticNativePublishingPipeline,
  signNativePublishingApproval,
  type AdmissionClaimBinding,
  type NativeJobLifecycleHooks,
  type NativePublishingRequest,
} from '../packages/native-bridge/src/native-publishing-engine.ts';
import { inspectExportedPdfFile } from '../packages/native-bridge/src/pdf-proof-service.ts';
import { readBinaryPlistVersion } from '../packages/native-bridge/src/pilot-preflight.ts';
import { createAppServer } from '../server.ts';
import { createCoordinatedNativeWorker } from '../src/server/coordinated-native-worker.ts';
import { initializeNativeApprovalKey } from '../src/server/native-approval-key.ts';
import { runSyntheticNativePublishingCli } from '../tools/native-inspector/run-native-publishing-engine.ts';
import { createMockExtendScriptHost } from './helpers/extendscript-vm-harness.ts';

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to obtain ephemeral port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function makeNoopLifecycleHooks(): NativeJobLifecycleHooks {
  return {
    onBeforeDispatch: async ({ jobId, hostLockId }) => {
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
    onSucceeded: () => {},
    onFailed: () => {},
    onUnknownOutcome: () => {},
  };
}

async function buildSignedSyntheticRequest(params: {
  root: string;
  signingKey: string;
  runId: string;
  jobId?: string;
  runner?: AppleEventScriptRunner;
  admissionClaimVerifier?: (claim: AdmissionClaimBinding) => void;
}) {
  const uniqueSuffix = randomUUID().slice(0, 12);
  const jobId = params.jobId ?? `job-${params.runId}-${uniqueSuffix}`;
  const actorId = 'actor-editor-1';
  const operationId = `op-${params.runId}-${uniqueSuffix}`;
  const targetStoryId = '401';
  const expectedVersion = 1;
  const planVersion = 1;
  const docxPath = path.join(params.root, 'article.docx');
  const docxBuf = await buildSyntheticDocxBuffer('simple-article');
  await writeFile(docxPath, docxBuf);
  const sourceDocxSha256 = sha256Hex(docxBuf);
  const documentFingerprint = sha256Hex('synthetic-doc-fingerprint');
  const outputScope = path.join(params.root, '.local', 'artifacts', 'publishing', params.runId);
  const now = Date.now();

  const approval = signNativePublishingApproval({
    jobId,
    actorId,
    operationId,
    operation: 'native-publish',
    sourceDocxSha256,
    sourceIdmlSha256: sourceDocxSha256,
    templateInddSha256: null,
    documentFingerprint,
    targetStoryId,
    expectedVersion,
    planVersion,
    outputScope,
    pdfExportPreset: '[High Quality Print]',
    approvedAt: new Date(now - 1_000).toISOString(),
    expiresAt: new Date(now + 10 * 60_000).toISOString(),
  }, params.signingKey);

  const admissionClaim: AdmissionClaimBinding = {
    claimId: `claim-${jobId}`,
    jobId,
    approvalId: `appr-${operationId}`,
    actorId,
    operationId,
    requestDigest: sha256Hex(`req:${jobId}`),
    bindingDigest: sha256Hex(`bind:${documentFingerprint}`),
    operationDigest: sha256Hex(`op:${operationId}`),
    resolvedTargetDigest: sha256Hex(`target:${targetStoryId}`),
    sourceArtifactId: `artifact-${jobId}`,
    sourceSha256: sourceDocxSha256,
    documentFingerprint,
    targetStoryId,
    expectedVersion,
    planVersion,
    outputScope,
    nativePublishScope: {
      compositionId: `synthetic-${jobId}`,
      sourceDocxSha256,
      composedIdmlSha256: undefined as unknown as string,
      runId: params.runId,
      pdfExportPreset: '[High Quality Print]',
    },
    state: 'job_admitted',
  };

  const semanticContext: SemanticDocumentContext = {
    fingerprint: documentFingerprint,
    activeStoryIds: new Set([targetStoryId]),
    orphanStoryIds: new Set(),
    knownFrameIds: new Set(),
    knownArchetypeIds: new Set(),
    approvedOperationIds: new Set([operationId]),
  };

  const request: NativePublishingRequest = {
    jobId,
    docxPath,
    targetStoryId,
    semanticContext,
    expectedVersion,
    currentPlanVersion: planVersion,
    expectedDocumentFingerprint: documentFingerprint,
    approvedOperationId: operationId,
    approval,
    admissionClaim,
    options: {
      workspaceRoot: params.root,
      runId: params.runId,
      pdfExportPreset: '[High Quality Print]',
      admissionClaimVerifier: params.admissionClaimVerifier ?? (() => {}),
      jobLifecycleHooks: makeNoopLifecycleHooks(),
      ...(params.runner ? { runner: params.runner } : {}),
    },
  };

  return { request, docxPath, approval, admissionClaim, semanticContext, jobId, actorId, targetStoryId };
}

test('startup isolation: startServer and createAppServer keep mode-0600 HMAC key out of process.env', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-hmac-startup-')));
  const dataRoot = path.join(root, 'private-data');
  await mkdir(dataRoot, { mode: 0o700 });
  t.after(() => rm(root, { recursive: true, force: true }));

  const priorKey = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  const priorKeyFile = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
  delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
  t.after(() => {
    if (priorKey === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = priorKey;
    if (priorKeyFile === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = priorKeyFile;
  });

  await initializeNativeApprovalKey(dataRoot);

  // 1. Programmatic createAppServer loads the key into memory without mutating process.env
  await createAppServer({ dataRoot });
  assert.equal(process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY, undefined);

  // 2. Real startServer() in an isolated subprocess loads the mode-0600 key without setting process.env
  const port = await getFreePort();
  const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production', FOLIOWEAVE_DATA_DIR: dataRoot, PORT: String(port) };
  delete childEnv.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  delete childEnv.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;

  const probeScript = `
    import { startServer } from './server.ts';
    const listener = await startServer();
    if (!listener.listening) {
      await new Promise((resolve, reject) => {
        listener.once('listening', resolve);
        listener.once('error', reject);
      });
    }
    try {
      process.stdout.write(JSON.stringify({
        envKeyDefined: process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY !== undefined,
      }) + '\\n');
    } finally {
      await new Promise((resolve, reject) => listener.close((err) => err ? reject(err) : resolve()));
    }
  `;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', probeScript], {
    cwd: process.cwd(),
    env: childEnv,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(result.status, 0, `startServer probe failed: ${result.stderr}`);
  const lines = result.stdout.trim().split('\n');
  const parsed = JSON.parse(lines[lines.length - 1]!) as { envKeyDefined: boolean };
  assert.equal(parsed.envKeyDefined, false);
});

test('in-memory HMAC key verification succeeds with env unset, fails closed on mismatch, and supports explicit fallback', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-hmac-inmem-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const priorKey = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  t.after(() => {
    if (priorKey === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = priorKey;
  });

  const keyA = 'synthetic-in-memory-approval-key-alpha-32b';
  const keyB = 'synthetic-in-memory-approval-key-bravo-32b';

  // Positive: explicit in-memory key verifies approval when process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY is unset
  const host = createMockExtendScriptHost();
  t.after(() => host.cleanup());
  const { request: validReq } = await buildSignedSyntheticRequest({
    root,
    signingKey: keyA,
    runId: 'run-inmem-ok',
    runner: host.runDispatch,
  });
  const receipt = await executeSyntheticNativePublishingPipeline(validReq, keyA);
  assert.equal(receipt.ok, true);
  assert.equal(process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY, undefined);

  // Negative: different in-memory key fails closed with ONAY_GEREKLI
  const { request: mismatchReq } = await buildSignedSyntheticRequest({
    root,
    signingKey: keyA,
    runId: 'run-inmem-mismatch',
    runner: host.runDispatch,
  });
  await assert.rejects(
    () => executeSyntheticNativePublishingPipeline(mismatchReq, keyB),
    /ONAY_GEREKLI/,
  );

  // Negative: explicit empty string does NOT fall back to process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = keyA;
  const { request: emptyKeyReq } = await buildSignedSyntheticRequest({
    root,
    signingKey: keyA,
    runId: 'run-inmem-empty-explicit',
    runner: host.runDispatch,
  });
  await assert.rejects(
    () => executeSyntheticNativePublishingPipeline(emptyKeyReq, ''),
    /ONAY_GEREKLI/,
  );

  // Compatibility: omitted approvalHmacKey falls back to process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY
  const { request: fallbackReq } = await buildSignedSyntheticRequest({
    root,
    signingKey: keyA,
    runId: 'run-env-fallback',
    runner: host.runDispatch,
  });
  const fallbackReceipt = await executeSyntheticNativePublishingPipeline(fallbackReq);
  assert.equal(fallbackReceipt.ok, true);
});

test('coordinated native worker verifies approval using in-memory key without process.env', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-hmac-worker-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const priorKey = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  t.after(() => {
    if (priorKey === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = priorKey;
  });

  const keyA = 'synthetic-worker-approval-key-alpha-32bytes';
  const keyB = 'synthetic-worker-approval-key-bravo-32bytes';
  const sentinelError = new Error('SENTINEL_PASSED_HMAC_VERIFICATION');

  const buildWorker = async (workerKey: string, runId: string) => {
    const { request, jobId, actorId } = await buildSignedSyntheticRequest({
      root,
      signingKey: keyA,
      runId,
      admissionClaimVerifier: () => {
        // Reached ONLY after verifyNativePublishingApproval succeeds.
        throw sentinelError;
      },
    });
    const worker = createCoordinatedNativeWorker<{ tag: string }>({
      trustedDataRoot: root,
      approvalHmacKey: workerKey,
      resolveRequest: async (input) => ({
        request,
        assertFresh: () => {},
        binding: {
          runId: input.runId,
          actorId: input.actorId,
          admissionId: input.admissionId,
          reservationId: input.reservationId,
          scopeDigest: input.scopeDigest,
          jobId,
        },
      }),
    });
    return {
      worker,
      input: {
        runId,
        actorId,
        admissionId: 'adm-1',
        reservationId: 'res-1',
        scopeDigest: 'b'.repeat(64),
        scope: { tag: 'synthetic' },
        prepareHostLock: () => {},
        commitDispatchIntent: () => {},
      },
    };
  };

  // Positive: matching in-memory key passes HMAC verification even with process.env unset
  const matching = await buildWorker(keyA, 'run-worker-match');
  await assert.rejects(
    async () => await matching.worker(matching.input),
    (err: unknown) => err === sentinelError,
  );
  assert.equal(process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY, undefined);

  // Negative: mismatched in-memory key fails closed at HMAC verification before claim verifier
  const mismatched = await buildWorker(keyB, 'run-worker-mismatch');
  await assert.rejects(
    async () => await mismatched.worker(mismatched.input),
    /ONAY_GEREKLI/,
  );
});

test('synthetic CLI passes file-backed key in memory without exporting to process.env', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-hmac-cli-')));
  const dataRoot = path.join(root, 'private-data');
  await mkdir(dataRoot, { mode: 0o700 });
  t.after(() => rm(root, { recursive: true, force: true }));

  const priorKey = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  const priorKeyFile = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
  delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
  t.after(() => {
    if (priorKey === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = priorKey;
    if (priorKeyFile === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE = priorKeyFile;
  });

  const keyPath = await initializeNativeApprovalKey(dataRoot);
  const fileKey = (await readFile(keyPath, 'utf8')).trim();

  const host = createMockExtendScriptHost();
  t.after(() => host.cleanup());
  const built = await buildSignedSyntheticRequest({
    root,
    signingKey: fileKey,
    runId: 'run-cli-file-key',
    runner: host.runDispatch,
  });

  const result = await runSyntheticNativePublishingCli(
    [
      '--docx', built.docxPath,
      '--story', built.targetStoryId,
      '--run-id', 'run-cli-file-key',
      '--job-id', built.jobId,
      '--data-root', dataRoot,
    ],
    {
      workspaceRoot: root,
      approval: built.approval,
      admissionClaim: built.admissionClaim,
      semanticContext: built.semanticContext,
      admissionClaimVerifier: () => {},
      jobLifecycleHooks: makeNoopLifecycleHooks(),
      runner: host.runDispatch,
      printStdout: false,
    },
  );
  assert.equal(result.receipt.ok, true);
  assert.equal(process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY, undefined);
});

test('child process scrubbing: pdf-proof-service strips FOLIOWEAVE_APPROVAL_HMAC_KEY from pdfinfo and pdftotext', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-pdf-env-scrub-')));
  const binDir = path.join(root, 'bin');
  await mkdir(binDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const priorKey = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = 'synthetic-parent-secret-must-not-leak-32b';
  t.after(() => {
    if (priorKey === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = priorKey;
  });

  const infoLog = path.join(root, 'pdfinfo.env.log');
  const textLog = path.join(root, 'pdftotext.env.log');

  const pdfinfoScript = `#!/bin/sh
env > "${infoLog}"
echo "Pages: 1"
`;
  const pdftotextScript = `#!/bin/sh
env > "${textLog}"
echo "Synthetic extracted paragraph"
`;
  await writeFile(path.join(binDir, 'pdfinfo'), pdfinfoScript, 'utf8');
  await writeFile(path.join(binDir, 'pdftotext'), pdftotextScript, 'utf8');
  await chmod(path.join(binDir, 'pdfinfo'), 0o755);
  await chmod(path.join(binDir, 'pdftotext'), 0o755);

  const dummyPdf = path.join(root, 'sample.pdf');
  await writeFile(dummyPdf, '%PDF-1.4\n%%EOF\n', 'utf8');

  const res = await inspectExportedPdfFile(dummyPdf, { searchDirs: [binDir] });
  assert.equal(res.pageCount, 1);
  assert.equal(res.pagesText[0]?.trim(), 'Synthetic extracted paragraph');

  for (const logPath of [infoLog, textLog]) {
    const dumpedEnv = await readFile(logPath, 'utf8');
    assert.doesNotMatch(dumpedEnv, /FOLIOWEAVE_APPROVAL_HMAC_KEY/);
    assert.doesNotMatch(dumpedEnv, /synthetic-parent-secret-must-not-leak-32b/);
    assert.match(dumpedEnv, /^PATH=\/usr\/bin:\/bin$/m);
  }
});

test('child process scrubbing: pilot-preflight passes minimal scrubbed env to /usr/bin/plutil', async (t) => {
  const priorKey = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = 'synthetic-parent-secret-must-not-leak-32b';
  t.after(() => {
    if (priorKey === undefined) delete process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
    else process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = priorKey;
  });

  let capturedFile = '';
  let capturedOptions: { env?: NodeJS.ProcessEnv; shell?: boolean } | undefined;

  const mockExecFile = ((
    file: string,
    _args: readonly string[],
    options: { env?: NodeJS.ProcessEnv; shell?: boolean },
    callback: (error: Error | null, stdout: string, stderr: string) => void,
  ) => {
    capturedFile = file;
    capturedOptions = options;
    callback(null, '21.6.0.57\n', '');
    return {} as ReturnType<typeof execFile>;
  }) as unknown as typeof execFile;

  const version = await readBinaryPlistVersion('/Applications/Adobe InDesign.app/Contents/Info.plist', mockExecFile);
  assert.equal(version, '21.6.0.57');
  assert.equal(capturedFile, '/usr/bin/plutil');
  assert.equal(capturedOptions?.shell, false);
  const capturedEnv = capturedOptions?.env as Record<string, string | undefined> | undefined;
  assert.deepEqual(capturedEnv, { PATH: '/usr/bin:/bin' });
  assert.equal(Object.prototype.hasOwnProperty.call(capturedEnv, 'FOLIOWEAVE_APPROVAL_HMAC_KEY'), false);
});

test('option-override protection: executeCoordinatedNativePublishingPipeline rejects approvalHmacKey in request.options', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'fw-hmac-override-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const { request } = await buildSignedSyntheticRequest({
    root,
    signingKey: 'synthetic-override-test-key-32-bytes-long',
    runId: 'run-override-check',
  });

  const poisonedRequest: NativePublishingRequest = {
    ...request,
    options: {
      ...request.options,
      ...({ approvalHmacKey: 'attacker-injected-key-32-bytes-long' } as Record<string, unknown>),
    },
  };

  await assert.rejects(
    () => executeCoordinatedNativePublishingPipeline(
      poisonedRequest,
      () => { throw new Error('should not commit dispatch'); },
      root,
      () => {},
      () => {},
    ),
    /ERR_LIVE_NATIVE_OVERRIDE_FORBIDDEN/,
  );
});
