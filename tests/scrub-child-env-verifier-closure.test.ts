import assert from 'node:assert/strict';
import type { SpawnOptions, spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  canonicalizeIssueCompositionProposal,
  SCHEMA_VERSION,
} from '../packages/contracts/src/index.ts';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import {
  createOsascriptAppleEventRunner,
  DEFAULT_INDESIGN_APP_NAME,
  DEFAULT_OSASCRIPT_PATH,
} from '../packages/native-bridge/src/appleevent-runner.ts';
import {
  buildScrubbedChildEnv,
  DEFAULT_SCRUBBED_CHILD_PATH,
} from '../packages/native-bridge/src/child-env.ts';
import { withDurableHostLock } from '../packages/native-bridge/src/durable-host-lock.ts';
import {
  executeCoordinatedNativePublishingPipeline,
  signNativePublishingApproval,
  verifyNativePublishingApprovalWithKey,
  type NativePublishingApproval,
  type NativePublishingRequest,
  type VerifyNativePublishingApproval,
} from '../packages/native-bridge/src/native-publishing-engine.ts';
import { inspectExportedPdfFile } from '../packages/native-bridge/src/pdf-proof-service.ts';
import {
  readBinaryPlistVersion,
  type BinaryPlistExecFile,
} from '../packages/native-bridge/src/pilot-preflight.ts';
import { runSyntheticReadinessWorker } from '../packages/native-bridge/src/synthetic-readiness-worker.ts';
import { createAppServer } from '../server.ts';
import { LocalApprovalStore } from '../src/server/approval-store.ts';
import { ApprovalClaimJournal } from '../src/server/approval-claim-journal.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { createCoordinatedNativeWorker } from '../src/server/coordinated-native-worker.ts';
import { ExecutionCoordinator } from '../src/server/execution-coordinator.ts';
import {
  executionAdmissionRequestDigest,
  openExecutionAuthority,
} from '../src/server/execution-authority-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';
import { provisionExecutionAuthority } from '../tools/native-inspector/provision-execution-authority.ts';

const SYNTHETIC_HMAC_KEY = 'synthetic-test-hmac-key-for-closure-verification-0123456789';
const WRONG_HMAC_KEY = 'wrong-synthetic-hmac-key-for-negative-verification-9876543210';
const SYNTHETIC_PAIRING_SECRET = 'synthetic-pairing-secret-for-closure-test-32bytes';

async function withTempDir(t: test.TestContext, prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function withEnvOverride(
  t: test.TestContext,
  overrides: Record<string, string | undefined>,
): void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  t.after(() => {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
}

async function buildSignedCoordinatedRequest(
  workspaceRoot: string,
  key: string,
  overrides?: {
    runId?: string;
    approvalMutator?: (approval: NativePublishingApproval) => NativePublishingApproval;
  },
): Promise<{
  request: NativePublishingRequest;
  sourceDocxSha256: string;
  outputScope: string;
}> {
  const runId = overrides?.runId ?? 'closure-verify-run-1';
  const docxPath = path.join(workspaceRoot, 'article.docx');
  const docxBytes = await buildSyntheticDocxBuffer('plain-article');
  await writeFile(docxPath, docxBytes);
  const sourceDocxSha256 = createHash('sha256').update(docxBytes).digest('hex');
  const sourceIdmlSha256 = 'a'.repeat(64);
  const documentFingerprint = 'fp-closure-verify-001';
  const outputScope = path.join(workspaceRoot, '.local', 'artifacts', 'publishing', runId);
  const now = Date.now();
  const signed = signNativePublishingApproval({
    jobId: 'job-closure-verify-001',
    actorId: 'local-operator',
    operationId: 'op-closure-verify-001',
    operation: 'native-publish',
    sourceDocxSha256,
    sourceIdmlSha256,
    templateInddSha256: null,
    documentFingerprint,
    targetStoryId: 'u100',
    expectedVersion: 1,
    planVersion: 1,
    outputScope,
    pdfExportPreset: '[High Quality Print]',
    approvedAt: new Date(now - 5_000).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
  }, key);
  const approval = overrides?.approvalMutator ? overrides.approvalMutator(signed) : signed;

  const request: NativePublishingRequest = {
    jobId: 'job-closure-verify-001',
    docxPath,
    targetStoryId: 'u100',
    expectedVersion: 1,
    currentPlanVersion: 1,
    expectedDocumentFingerprint: documentFingerprint,
    approvedOperationId: 'op-closure-verify-001',
    semanticContext: {
      fingerprint: documentFingerprint,
      sourceSha256: sourceIdmlSha256,
      approvedOperationIds: new Set(['op-closure-verify-001']),
      activeStoryIds: new Set(['u100']),
      orphanStoryIds: new Set<string>(),
      knownFrameIds: new Set(['u100-frame']),
      knownArchetypeIds: new Set<string>(),
    },
    approval,
    options: {
      workspaceRoot,
      runId,
      pdfExportPreset: '[High Quality Print]',
    },
  };

  return { request, sourceDocxSha256, outputScope };
}

test('buildScrubbedChildEnv defaults to minimal PATH and strips all FOLIOWEAVE_* variables', (t) => {
  withEnvOverride(t, {
    FOLIOWEAVE_APPROVAL_HMAC_KEY: SYNTHETIC_HMAC_KEY,
    FOLIOWEAVE_LOCAL_PAIRING_SECRET: SYNTHETIC_PAIRING_SECRET,
    folioweave_lower_secret: 'must-be-stripped',
    SAFE_ALLOWED_VAR: 'allowed-value',
    UNRELATED_SECRET: 'must-not-appear',
  });

  const defaultEnv = buildScrubbedChildEnv();
  assert.deepEqual(defaultEnv, { PATH: DEFAULT_SCRUBBED_CHILD_PATH });
  assert.equal(Object.hasOwn(defaultEnv, 'FOLIOWEAVE_APPROVAL_HMAC_KEY'), false);
  assert.equal(Object.hasOwn(defaultEnv, 'FOLIOWEAVE_LOCAL_PAIRING_SECRET'), false);
  assert.equal(Object.hasOwn(defaultEnv, 'UNRELATED_SECRET'), false);

  const emptyEnv = buildScrubbedChildEnv([]);
  assert.deepEqual(emptyEnv, {});

  const allowlisted = buildScrubbedChildEnv([
    'SAFE_ALLOWED_VAR',
    'FOLIOWEAVE_APPROVAL_HMAC_KEY',
    'folioweave_lower_secret',
    '__proto__',
    'constructor',
    'prototype',
  ]);
  assert.deepEqual(allowlisted, { SAFE_ALLOWED_VAR: 'allowed-value' });
  assert.equal(Object.hasOwn(allowlisted, 'FOLIOWEAVE_APPROVAL_HMAC_KEY'), false);
  assert.equal(Object.hasOwn(allowlisted, 'folioweave_lower_secret'), false);
});

test('pdf-proof-service inspectExportedPdfFile spawns pdfinfo and pdftotext with scrubbed env omitting FOLIOWEAVE_APPROVAL_HMAC_KEY', async (t) => {
  const root = await withTempDir(t, 'fw-scrub-pdf-');
  withEnvOverride(t, {
    FOLIOWEAVE_APPROVAL_HMAC_KEY: SYNTHETIC_HMAC_KEY,
    FOLIOWEAVE_LOCAL_PAIRING_SECRET: SYNTHETIC_PAIRING_SECRET,
    SYNTHETIC_PARENT_SENTINEL: 'synthetic-unrelated-parent-sentinel-must-not-leak',
  });

  const binDir = path.join(root, 'fake-poppler');
  await mkdir(binDir, { recursive: true });
  const infoEnvDump = path.join(root, 'pdfinfo-env.json');
  const textEnvDump = path.join(root, 'pdftotext-env.json');

  // POSIX #! shebangs split on whitespace; use a space-free symlink to process.execPath
  // when the Node path contains spaces (e.g. "Application Support") so execve launches
  // Node directly without introducing shell variables into the scrubbed child environment.
  let nodeShebangPath = process.execPath;
  if (/\s/.test(nodeShebangPath)) {
    const shimDir = /\s/.test(root) ? await withTempDir(t, 'fw-node-shim-') : root;
    const shimPath = path.join(shimDir, 'node-runtime');
    await symlink(process.execPath, shimPath);
    nodeShebangPath = shimPath;
  }

  const pdfinfoScript = [
    `#!${nodeShebangPath}`,
    `const fs = require('node:fs');`,
    `fs.writeFileSync(${JSON.stringify(infoEnvDump)}, JSON.stringify(process.env), 'utf8');`,
    `process.stdout.write('Pages:          1\\n');`,
  ].join('\n');
  const pdftotextScript = [
    `#!${nodeShebangPath}`,
    `const fs = require('node:fs');`,
    `fs.writeFileSync(${JSON.stringify(textEnvDump)}, JSON.stringify(process.env), 'utf8');`,
    `process.stdout.write('Hello scrubbed child\\f');`,
  ].join('\n');

  await writeFile(path.join(binDir, 'pdfinfo'), pdfinfoScript, 'utf8');
  await writeFile(path.join(binDir, 'pdftotext'), pdftotextScript, 'utf8');
  await chmod(path.join(binDir, 'pdfinfo'), 0o755);
  await chmod(path.join(binDir, 'pdftotext'), 0o755);

  const pdfPath = path.join(root, 'sample.pdf');
  await writeFile(pdfPath, '%PDF-1.4\n%%EOF\n', 'utf8');

  const inspection = await inspectExportedPdfFile(pdfPath, { searchDirs: [binDir] });
  assert.equal(inspection.pageCount, 1);
  assert.equal(inspection.extractionMethod, 'poppler-pdfinfo-pdftotext');

  for (const dumpPath of [infoEnvDump, textEnvDump]) {
    const childEnv = JSON.parse(await readFile(dumpPath, 'utf8')) as Record<string, string>;
    assert.equal(childEnv.PATH, DEFAULT_SCRUBBED_CHILD_PATH);
    assert.equal(Object.hasOwn(childEnv, 'FOLIOWEAVE_APPROVAL_HMAC_KEY'), false);
    assert.equal(Object.hasOwn(childEnv, 'FOLIOWEAVE_LOCAL_PAIRING_SECRET'), false);
    assert.equal(Object.hasOwn(childEnv, 'SYNTHETIC_PARENT_SENTINEL'), false);
    assert.equal(Object.keys(childEnv).some((key) => key.toUpperCase().startsWith('FOLIOWEAVE_')), false);

    // On macOS (darwin), CoreFoundation/libSystem injects __CF_USER_TEXT_ENCODING into real child processes
    // even when spawned with a clean environment. Permit only that documented OS variable on darwin.
    const effectiveChildEnv = { ...childEnv };
    if (process.platform === 'darwin') {
      delete effectiveChildEnv.__CF_USER_TEXT_ENCODING;
    }
    assert.deepEqual(effectiveChildEnv, { PATH: DEFAULT_SCRUBBED_CHILD_PATH });
  }
});

test('pilot-preflight readBinaryPlistVersion passes scrubbed env without FOLIOWEAVE_APPROVAL_HMAC_KEY to /usr/bin/plutil', async (t) => {
  withEnvOverride(t, {
    FOLIOWEAVE_APPROVAL_HMAC_KEY: SYNTHETIC_HMAC_KEY,
    FOLIOWEAVE_LOCAL_PAIRING_SECRET: SYNTHETIC_PAIRING_SECRET,
  });

  let capturedFile = '';
  let capturedArgs: readonly string[] = [];
  let capturedEnv: Record<string, string> | undefined;
  let capturedShell: boolean | undefined;

  const spyExecFile: BinaryPlistExecFile = (file, args, options, callback) => {
    capturedFile = file;
    capturedArgs = args;
    capturedEnv = options.env;
    capturedShell = options.shell;
    callback(null, '20.1.0\n');
  };

  const version = await readBinaryPlistVersion('/Applications/Adobe InDesign.app/Contents/Info.plist', spyExecFile);
  assert.equal(version, '20.1.0');
  assert.equal(capturedFile, '/usr/bin/plutil');
  assert.deepEqual(capturedArgs, [
    '-extract',
    'CFBundleShortVersionString',
    'raw',
    '-o',
    '-',
    '/Applications/Adobe InDesign.app/Contents/Info.plist',
  ]);
  assert.equal(capturedShell, false);
  assert.deepEqual(capturedEnv, { PATH: '/usr/bin:/bin' });
  assert.equal(capturedEnv ? Object.hasOwn(capturedEnv, 'FOLIOWEAVE_APPROVAL_HMAC_KEY') : true, false);
  assert.equal(capturedEnv ? Object.hasOwn(capturedEnv, 'FOLIOWEAVE_LOCAL_PAIRING_SECRET') : true, false);
});

test('appleevent-runner createOsascriptAppleEventRunner passes scrubbed env without FOLIOWEAVE_* secrets to osascript spawn', async (t) => {
  const root = await withTempDir(t, 'fw-scrub-appleevent-');
  withEnvOverride(t, {
    FOLIOWEAVE_APPROVAL_HMAC_KEY: SYNTHETIC_HMAC_KEY,
    FOLIOWEAVE_LOCAL_PAIRING_SECRET: SYNTHETIC_PAIRING_SECRET,
  });

  const runDir = path.join(root, 'run');
  const scriptDir = path.join(root, 'scripts');
  await mkdir(runDir, { mode: 0o700 });
  await chmod(runDir, 0o700);
  await mkdir(scriptDir, { mode: 0o700 });
  await chmod(scriptDir, 0o700);

  const scriptPath = path.join(scriptDir, 'stub-runtime.jsx');
  await writeFile(scriptPath, '// synthetic stub runtime for scrubbed env test\n', { mode: 0o600 });

  let capturedCommand = '';
  let capturedArgs: readonly string[] = [];
  let capturedOptions: SpawnOptions | undefined;

  const fakeSpawn = ((command: string, args: readonly string[], options: SpawnOptions) => {
    capturedCommand = command;
    capturedArgs = [...args];
    capturedOptions = options;
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
      pid: number;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      kill: () => boolean;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = 52001;
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => true;

    setImmediate(async () => {
      child.emit('spawn');
      const resultPath = path.join(runDir, 'scrub-env-check-result.json');
      await writeFile(resultPath, JSON.stringify({ ok: true, mode: 'synthetic-fake-spawn' }), { mode: 0o600 });
      child.stdout.end('synthetic-osascript-ok\n');
      child.stderr.end();
      child.exitCode = 0;
      child.emit('close', 0, null);
    });
    return child;
  }) as unknown as typeof nodeSpawn;

  const lockFilePath = path.join(root, 'host.lock.json');
  const result = await withDurableHostLock('scrub-env-check', async (durableLock) => {
    const runner = createOsascriptAppleEventRunner({
      durableLock,
      expectedLockFilePath: lockFilePath,
      hostRuntimeJsxPath: scriptPath,
      allowedScriptRoot: scriptDir,
      spawn: fakeSpawn,
    });

    return await runner({
      runDir,
      stepName: 'scrub-env-check',
      params: { operation: 'preflight-host' },
      timeoutMs: 2_500,
    });
  }, { lockFilePath });

  assert.equal(result.stdout, 'synthetic-osascript-ok');
  assert.equal(result.parsedResult.ok, true);
  assert.equal(capturedCommand, DEFAULT_OSASCRIPT_PATH);
  assert.ok(capturedArgs.length >= 10 && capturedArgs.every((arg, index) => (index % 2 === 0 ? arg === '-e' : typeof arg === 'string')));
  assert.ok(capturedArgs.some((arg) => arg.includes(`tell application ${JSON.stringify(DEFAULT_INDESIGN_APP_NAME)}`)));
  assert.ok(capturedArgs.some((arg) => arg.includes(`do script POSIX file ${JSON.stringify(result.bootstrapPath)} language javascript`)));
  assert.ok(capturedOptions);
  assert.equal(capturedOptions.shell, false);
  assert.equal(capturedOptions.windowsHide, true);
  assert.deepEqual(capturedOptions.stdio, ['ignore', 'pipe', 'pipe']);
  assert.deepEqual(capturedOptions.env, { PATH: DEFAULT_SCRUBBED_CHILD_PATH });
  const childEnv = capturedOptions.env as Record<string, string>;
  assert.equal(Object.hasOwn(childEnv, 'FOLIOWEAVE_APPROVAL_HMAC_KEY'), false);
  assert.equal(Object.hasOwn(childEnv, 'FOLIOWEAVE_LOCAL_PAIRING_SECRET'), false);
  assert.equal(Object.keys(childEnv).some((key) => key.toUpperCase().startsWith('FOLIOWEAVE_')), false);
});

test('synthetic-readiness-worker runSyntheticReadinessWorker passes scrubbed empty env without FOLIOWEAVE_* secrets to child spawn', async (t) => {
  const root = await withTempDir(t, 'fw-scrub-synthetic-worker-');
  await chmod(root, 0o700);
  withEnvOverride(t, {
    FOLIOWEAVE_APPROVAL_HMAC_KEY: SYNTHETIC_HMAC_KEY,
    FOLIOWEAVE_LOCAL_PAIRING_SECRET: SYNTHETIC_PAIRING_SECRET,
  });

  const fileName = 'synthetic.idml';
  const filePath = path.join(root, fileName);
  const lockPath = path.join(root, 'worker.lock');
  const fileBytes = Buffer.from('synthetic IDML bytes for scrubbed env verification');
  await writeFile(filePath, fileBytes, { mode: 0o600 });
  const fileStat = await stat(filePath);
  const fileSha256 = createHash('sha256').update(fileBytes).digest('hex');

  let capturedCommand = '';
  let capturedArgs: readonly string[] = [];
  let capturedOptions: SpawnOptions | undefined;

  const fakeSpawn = ((command: string, args: readonly string[], options: SpawnOptions) => {
    capturedCommand = command;
    capturedArgs = [...args];
    capturedOptions = options;
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      pid: number;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      kill: () => boolean;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.pid = 52002;
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => true;

    setImmediate(() => child.emit('spawn'));
    const chunks: Buffer[] = [];
    child.stdin.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    child.stdin.on('finish', () => {
      const request = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const response = {
        requestId: request.requestId,
        sessionId: request.sessionId,
        nonce: request.nonce,
        requestDigest: request.requestDigest,
        parentPid: request.parentPid,
        capability: 'inspect-idml-bytes',
        target: request.target,
        receipt: {
          kind: 'mock',
          hostContacted: false,
          sha256: fileSha256,
          sizeBytes: fileBytes.length,
          device: fileStat.dev,
          inode: fileStat.ino,
          linkCount: 1,
        },
      };
      child.stdout.end(`${JSON.stringify(response)}\n`);
      child.exitCode = 0;
      setImmediate(() => child.emit('close', 0, null));
    });
    return child;
  }) as unknown as typeof nodeSpawn;

  const receipt = await runSyntheticReadinessWorker({
    jobId: 'job-scrub-worker-1',
    deadlineMs: 5_000,
    scope: {
      projectId: 'proj-scrub',
      documentId: 'doc-scrub',
      sourceArtifactId: 'src-scrub',
      sourceSha256: 'a'.repeat(64),
      derivativeArtifactId: 'deriv-scrub',
      issuePlanId: 'plan-scrub',
      issuePlanVersion: 1,
      catalogRequestDigest: 'b'.repeat(64),
    },
    materialization: {
      materializationId: 'mat-scrub-1',
      fileName,
      absolutePath: filePath,
      workspaceRoot: root,
      device: fileStat.dev,
      inode: fileStat.ino,
      linkCount: 1,
      sizeBytes: fileStat.size,
      sha256: fileSha256,
    },
  }, {
    lockPath,
    spawn: fakeSpawn,
  });

  assert.equal(receipt.kind, 'mock');
  assert.equal(receipt.hostContacted, false);
  assert.equal(receipt.requestId, 'job-scrub-worker-1');
  assert.equal(receipt.sha256, fileSha256);
  assert.equal(receipt.sizeBytes, fileBytes.length);
  assert.equal(capturedCommand, process.execPath);
  assert.equal(capturedArgs.length, 2);
  assert.equal(capturedArgs[0], '-e');
  assert.ok(typeof capturedArgs[1] === 'string' && capturedArgs[1].includes('inspect-idml-bytes'));
  assert.ok(capturedOptions);
  assert.equal(capturedOptions.shell, false);
  assert.equal(capturedOptions.windowsHide, true);
  assert.equal(capturedOptions.cwd, root);
  assert.deepEqual(capturedOptions.stdio, ['pipe', 'pipe', 'ignore']);
  assert.deepEqual(capturedOptions.env, {});
  const childEnv = capturedOptions.env as Record<string, string>;
  assert.equal(Object.hasOwn(childEnv, 'FOLIOWEAVE_APPROVAL_HMAC_KEY'), false);
  assert.equal(Object.hasOwn(childEnv, 'FOLIOWEAVE_LOCAL_PAIRING_SECRET'), false);
  assert.equal(Object.keys(childEnv).some((key) => key.toUpperCase().startsWith('FOLIOWEAVE_')), false);
});

test('verifyNativePublishingApprovalWithKey and closure-based coordinated verification succeed without process.env HMAC key and fail closed on tamper or wrong key', async (t) => {
  const root = await withTempDir(t, 'fw-closure-verify-');
  withEnvOverride(t, { FOLIOWEAVE_APPROVAL_HMAC_KEY: undefined });
  assert.equal(process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY, undefined);

  const { request, sourceDocxSha256, outputScope } = await buildSignedCoordinatedRequest(root, SYNTHETIC_HMAC_KEY);

  // Pure helper direct checks
  assert.equal(
    verifyNativePublishingApprovalWithKey(
      request.approval,
      request,
      sourceDocxSha256,
      null,
      outputScope,
      '[High Quality Print]',
      null,
      SYNTHETIC_HMAC_KEY,
    ),
    true,
  );
  assert.equal(
    verifyNativePublishingApprovalWithKey(
      request.approval,
      request,
      sourceDocxSha256,
      null,
      outputScope,
      '[High Quality Print]',
      null,
      WRONG_HMAC_KEY,
    ),
    false,
  );
  assert.equal(
    verifyNativePublishingApprovalWithKey(
      request.approval,
      request,
      sourceDocxSha256,
      null,
      outputScope,
      '[High Quality Print]',
      null,
      undefined,
    ),
    false,
  );

  const makeClosure = (key: string): VerifyNativePublishingApproval =>
    (approval, req, docxSha, templateSha, scope, preset, composedSha) =>
      verifyNativePublishingApprovalWithKey(approval, req, docxSha, templateSha, scope, preset, composedSha, key);

  const dummyCommit = () => {
    throw new Error('SHOULD_NOT_COMMIT');
  };
  const dummyPrepare = () => {};
  const dummyFresh = () => {};

  // 1. Valid approval with matching closure passes the approval gate (fails later at missing admission claim, NOT ONAY_GEREKLI)
  await assert.rejects(
    () => executeCoordinatedNativePublishingPipeline(
      request,
      dummyCommit,
      root,
      dummyPrepare,
      dummyFresh,
      makeClosure(SYNTHETIC_HMAC_KEY),
    ),
    /ERR_ADMISSION_CLAIM_REQUIRED/,
  );

  // 2. Wrong-key closure fails closed at approval gate with ONAY_GEREKLI
  await assert.rejects(
    () => executeCoordinatedNativePublishingPipeline(
      request,
      dummyCommit,
      root,
      dummyPrepare,
      dummyFresh,
      makeClosure(WRONG_HMAC_KEY),
    ),
    /ONAY_GEREKLI/,
  );

  // 3. Tampered approval fails closed at approval gate with ONAY_GEREKLI
  const tampered = await buildSignedCoordinatedRequest(root, SYNTHETIC_HMAC_KEY, {
    approvalMutator: (approval) => ({
      ...approval,
      signature: approval.signature.startsWith('0')
        ? `1${approval.signature.slice(1)}`
        : `0${approval.signature.slice(1)}`,
    }),
  });
  await assert.rejects(
    () => executeCoordinatedNativePublishingPipeline(
      tampered.request,
      dummyCommit,
      root,
      dummyPrepare,
      dummyFresh,
      makeClosure(SYNTHETIC_HMAC_KEY),
    ),
    /ONAY_GEREKLI/,
  );

  // 4. Omitting closure when process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY is unset fails closed with ONAY_GEREKLI
  await assert.rejects(
    () => executeCoordinatedNativePublishingPipeline(
      request,
      dummyCommit,
      root,
      dummyPrepare,
      dummyFresh,
    ),
    /ONAY_GEREKLI/,
  );

  // 5. Through createCoordinatedNativeWorker: forwards verifyApproval closure without touching process.env
  const authorityRoot = path.join(root, 'authority');
  await mkdir(authorityRoot, { recursive: true, mode: 0o700 });
  await chmod(authorityRoot, 0o700);
  provisionExecutionAuthority(['--data-root', authorityRoot, '--confirm-initialize-execution-authority']);
  const authority = openExecutionAuthority({ dataRoot: authorityRoot });
  t.after(() => authority.close());
  const run = authority.createRun({ actorId: 'local-operator', scope: { productionRunId: 'worker-closure-run' } });
  const approved = authority.issueApproval({
    runId: run.runId,
    actorId: 'local-operator',
    expiresAt: Date.now() + 60_000,
  });
  const admitted = authority.admit({
    runId: run.runId,
    actorId: 'local-operator',
    approvalId: approved.approvalId,
    idempotencyKey: 'worker-closure-idem',
    requestDigest: executionAdmissionRequestDigest(run.runId, run.scopeDigest, approved.approvalId, 'worker-closure-idem'),
  });

  const worker = createCoordinatedNativeWorker({
    trustedDataRoot: root,
    verifyApproval: makeClosure(SYNTHETIC_HMAC_KEY),
    resolveRequest: async (input) => {
      const { request: workerReq } = await buildSignedCoordinatedRequest(root, SYNTHETIC_HMAC_KEY, {
        runId: 'worker-closure-run',
      });
      const reboundApproval = signNativePublishingApproval({
        ...workerReq.approval!,
        jobId: admitted.jobId,
        actorId: input.actorId,
      }, SYNTHETIC_HMAC_KEY);
      return {
        request: {
          ...workerReq,
          jobId: admitted.jobId,
          approval: reboundApproval,
        },
        assertFresh: () => {},
        binding: {
          runId: input.runId,
          actorId: input.actorId,
          admissionId: input.admissionId,
          reservationId: input.reservationId,
          scopeDigest: input.scopeDigest,
          jobId: admitted.jobId,
        },
      };
    },
  });

  // Coordinator executes worker; approval verification succeeds via closure and fails later at ERR_ADMISSION_CLAIM_REQUIRED
  await assert.rejects(
    () => new ExecutionCoordinator(authority, worker).execute({
      actorId: 'local-operator',
      runId: run.runId,
      admissionId: admitted.admissionId,
    }),
    /ERR_ADMISSION_CLAIM_REQUIRED/,
  );
  assert.equal(process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY, undefined);
});

test('executeCoordinatedNativePublishingPipeline rejects untrusted verifyApproval overrides in request.options', async (t) => {
  const root = await withTempDir(t, 'fw-override-reject-');
  withEnvOverride(t, { FOLIOWEAVE_APPROVAL_HMAC_KEY: undefined });

  const { request } = await buildSignedCoordinatedRequest(root, SYNTHETIC_HMAC_KEY);
  const dummyCommit = () => {
    throw new Error('SHOULD_NOT_COMMIT');
  };
  const dummyPrepare = () => {};
  const dummyFresh = () => {};

  // Enumerable verifyApproval inside request.options MUST be rejected with ERR_LIVE_NATIVE_OVERRIDE_FORBIDDEN
  const forgedOptions = {
    ...request.options,
    verifyApproval: () => true,
  } as unknown as NativePublishingRequest['options'];
  await assert.rejects(
    () => executeCoordinatedNativePublishingPipeline(
      { ...request, options: forgedOptions },
      dummyCommit,
      root,
      dummyPrepare,
      dummyFresh,
    ),
    /ERR_LIVE_NATIVE_OVERRIDE_FORBIDDEN/,
  );

  // Non-enumerable verifyApproval inside request.options MUST also be rejected
  const hiddenOptions = { ...request.options } as Record<string, unknown>;
  Object.defineProperty(hiddenOptions, 'verifyApproval', {
    value: () => true,
    enumerable: false,
    configurable: true,
  });
  await assert.rejects(
    () => executeCoordinatedNativePublishingPipeline(
      { ...request, options: hiddenOptions as unknown as NativePublishingRequest['options'] },
      dummyCommit,
      root,
      dummyPrepare,
      dummyFresh,
    ),
    /ERR_LIVE_NATIVE_OVERRIDE_FORBIDDEN/,
  );

  // Non-function trusted verifyApproval parameter MUST be rejected with ERR_TRUSTED_NATIVE_COORDINATOR_REQUIRED
  await assert.rejects(
    () => executeCoordinatedNativePublishingPipeline(
      request,
      dummyCommit,
      root,
      dummyPrepare,
      dummyFresh,
      true as unknown as VerifyNativePublishingApproval,
    ),
    /ERR_TRUSTED_NATIVE_COORDINATOR_REQUIRED/,
  );
});

test('programmatic createAppServer({ approvalHmacKey }) verifies native approval via closure without mutating process.env', async (t) => {
  const root = await withTempDir(t, 'fw-programmatic-server-');
  withEnvOverride(t, { FOLIOWEAVE_APPROVAL_HMAC_KEY: undefined });
  assert.equal(process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY, undefined);

  const dataRoot = path.join(root, 'data');
  const executionAuthorityRoot = path.join(root, 'execution-authority');
  await mkdir(executionAuthorityRoot, { recursive: true, mode: 0o700 });
  await chmod(executionAuthorityRoot, 0o700);
  provisionExecutionAuthority(['--data-root', executionAuthorityRoot, '--confirm-initialize-execution-authority']);

  const repository = await createLeasedTestProjectRepository(dataRoot);
  t.after(() => releaseLeasedTestProjectRepository(repository));
  await repository.ensureInitialized();
  const jobStore = new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'));
  await jobStore.load();
  const artifactStore = new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'), {
    jobStateLookup: async (jobId) => (await jobStore.get(jobId))?.state ?? null,
  });
  await artifactStore.load();
  const approvalStore = new LocalApprovalStore(path.join(dataRoot, 'approval-records-v1.json'));
  await approvalStore.load();
  const claimJournal = new ApprovalClaimJournal(path.join(dataRoot, 'approval-claims-v1'), {
    approvalStorePath: approvalStore.getStoragePath(),
  });
  await claimJournal.load();

  const project = repository.createProject({ name: 'Programmatic Closure Test', publicationTitle: 'Issue 1' });
  const idmlBuffer = await buildSyntheticIdmlBuffer('three-active-stories');
  const docxBuffer = await buildSyntheticDocxBuffer('plain-article');
  const importedLayout = await repository.ingestBuffer(project.projectId, 'layout.idml', idmlBuffer, false);
  assert.ok(importedLayout.idmlReport);
  const importedDocx = await repository.ingestBuffer(project.projectId, 'article.docx', docxBuffer, false);
  assert.ok(importedDocx.article);
  const targetStory = importedLayout.idmlReport.stories.find((story) => story.isActive && story.editSafety === 'safe-editable')!;
  const activeFrame = importedLayout.idmlReport.textFrames.find((frame) => frame.parentStoryId === targetStory.storyId)!;
  const paragraphStyles = new Map(
    importedLayout.idmlReport.styles.filter((item) => item.kind === 'paragraph').map((item) => [item.name, item.styleId]),
  );

  const snapshot = repository.getWorkspaceSnapshot(project.projectId)!;
  const initialPlan = snapshot.issuePlans[0]!;
  const plan = {
    ...initialPlan,
    version: initialPlan.version + 1,
    updatedAt: new Date().toISOString(),
    articles: [{
      articleId: importedDocx.article.articleId,
      position: 1,
      sectionLabel: 'Feature',
      archetypeCandidates: ['synthetic-source-grounded'],
      estimatedPages: { min: 1, max: 2, source: 'heuristic-unmeasured' as const },
      targetIssueFileId: importedLayout.file.fileId,
      targetStoryId: targetStory.storyId,
      bindingStatus: 'confirmed' as const,
      locked: false,
      reviewRequired: false,
    }],
  };
  repository.saveIssuePlan(plan);

  const app = await createAppServer({
    dataRoot,
    executionAuthorityRoot,
    projectRepository: repository,
    artifactStore,
    jobStore,
    approvalStore,
    claimJournal,
    pairingSecret: SYNTHETIC_PAIRING_SECRET,
    approvalHmacKey: SYNTHETIC_HMAC_KEY,
  });

  // createAppServer must not mutate process.env
  assert.equal(process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY, undefined);
  const localApiToken = String(app.locals.localApiToken);

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  // Compose IDML via API
  const compiledRes = await fetch(
    `${baseUrl}/api/projects/${encodeURIComponent(project.projectId)}/articles/${encodeURIComponent(importedDocx.article.articleId)}/compiled-manuscript`,
    { headers: { 'X-FolioWeave-Local-Token': localApiToken } },
  );
  assert.equal(compiledRes.status, 200, await compiledRes.clone().text());
  const { lossReportDigest } = await compiledRes.json() as { lossReportDigest: string };

  const unsignedCompose = {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.projectId,
    idmlSourceFileId: importedLayout.file.fileId,
    idmlSourceSha256: importedLayout.file.sha256,
    planId: plan.planId,
    planVersion: plan.version,
    mode: 'single' as const,
    articles: [{
      articleId: importedDocx.article.articleId,
      docxFileId: importedDocx.file.fileId,
      docxSha256: importedDocx.file.sha256,
      lossReportDigest,
      targetStoryId: targetStory.storyId,
      roleStyleMappings: [...new Set(importedDocx.article.segments.map((s) => s.role))].map((role) => ({
        role,
        paragraphStyleId: paragraphStyles.get(
          ({ headline: 'Baslik_Ana', subtitle: 'Spot_Giris', pullQuote: 'Soru_Etiketi' } as Record<string, string>)[role] ?? 'Govde_Metin',
        )!,
      })),
      blocks: importedDocx.article.segments.map((segment, orderIndex) => ({
        sourceBlockId: segment.sourceBlockId,
        orderIndex,
        role: segment.role,
        preservationStatus: segment.preservationStatus,
      })),
    }],
    idempotencyKey: 'programmatic-closure-compose-1',
  };
  const proposalDigest = createHash('sha256')
    .update(canonicalizeIssueCompositionProposal(unsignedCompose), 'utf8')
    .digest('hex');
  const composeRes = await fetch(`${baseUrl}/api/issue-plans/${encodeURIComponent(plan.planId)}/compose-idml`, {
    method: 'POST',
    headers: { Origin: baseUrl, 'X-FolioWeave-Local-Token': localApiToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...unsignedCompose, proposalDigest }),
  });
  assert.equal(composeRes.status, 201, await composeRes.clone().text());
  const { composition } = await composeRes.json() as { composition: { compositionId: string } };

  // Pair local operator
  const pairRes = await fetch(`${baseUrl}/api/local-identity/pair`, {
    method: 'POST',
    headers: { Origin: baseUrl, 'X-FolioWeave-Local-Token': localApiToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairingSecret: SYNTHETIC_PAIRING_SECRET }),
  });
  assert.equal(pairRes.status, 200);
  const cookie = pairRes.headers.get('set-cookie')!.split(';', 1)[0]!;

  const operation = {
    schemaVersion: SCHEMA_VERSION,
    operationId: 'op-programmatic-closure-1',
    documentFingerprint: importedLayout.idmlReport.documentFingerprint,
    operation: 'replace_story_content',
    target: { storyId: targetStory.storyId, frameId: activeFrame.frameId },
    sourceArticleId: importedDocx.article.articleId,
    bindingState: 'confirmed',
    preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: importedLayout.file.sha256 }],
    preserve: [],
    requiresApproval: true,
  };

  const postAuth = (route: string, body: unknown) =>
    fetch(`${baseUrl}/api/operations/execution-authority/${route}`, {
      method: 'POST',
      headers: {
        Origin: baseUrl,
        'X-FolioWeave-Local-Token': localApiToken,
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

  const created = await postAuth('create-run', {
    scopeRequest: {
      compositionId: composition.compositionId,
      fileId: importedLayout.file.fileId,
      planId: plan.planId,
      expectedVersion: plan.version,
      operation,
    },
  });
  assert.equal(created.status, 200, await created.clone().text());
  const { runId } = await created.json() as { runId: string };

  const issued = await postAuth('issue-approval', { runId, expiresInSeconds: 60 });
  assert.equal(issued.status, 200, await issued.clone().text());
  const { approvalId } = await issued.json() as { approvalId: string };

  const admitted = await postAuth('admit', {
    runId,
    approvalId,
    idempotencyKey: 'programmatic-closure-admit-1',
  });
  assert.equal(admitted.status, 200, await admitted.clone().text());
  const { admissionId } = await admitted.json() as { admissionId: string };

  // Execute: must NOT fail with EXECUTION_AUTHORITY_NATIVE_KEY_UNAVAILABLE or ONAY_GEREKLI even though
  // process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY is unset. (On Linux/CI without macOS InDesign, it proceeds
  // past key check and HMAC approval verification to the host/osascript layer.)
  const executed = await postAuth('execute', { runId, admissionId });
  const executeBody = await executed.text();
  assert.doesNotMatch(executeBody, /EXECUTION_AUTHORITY_NATIVE_KEY_UNAVAILABLE/);
  assert.doesNotMatch(executeBody, /ONAY_GEREKLI/);
  assert.equal(process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY, undefined);
});
