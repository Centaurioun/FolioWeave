import { execFile as execFileCallback } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SCHEMA_VERSION, type VersionedIssuePlan } from '../../contracts/src/index.ts';
import {
  A4NativeInspectionRequestSchema,
  safeParseA4NativeInspectionResponse,
  safeParseNativeInspectionExtension,
  type NativeInspectionExtension,
} from '../../renderer-contracts/src/native-inspection.ts';
import { normalizeNativeInspectorReport } from '../../renderer-contracts/src/native-inspector-report-normalizer.ts';
import { resolveNativeTarget, type TrustedTargetEvidence } from './target-resolver.ts';

const execFileAsync = promisify(execFileCallback);
const PACKAGE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_WORKSPACE_ROOT = path.resolve(PACKAGE_DIR, '../../..');
export const DEFAULT_HOST_RUNTIME_JSX_PATH = path.join(
  DEFAULT_WORKSPACE_ROOT,
  'tools',
  'native-inspector',
  'extendscript',
  'folioweave-host-runtime.jsx',
);
export const DEFAULT_INDESIGN_APP_NAME = 'Adobe InDesign 2026';

export interface FileDigestAndStat {
  readonly canonicalPath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly device: number;
  readonly inode: number;
  readonly links: number;
}

export interface AppleEventDispatchInput {
  readonly runDir: string;
  readonly stepName: string;
  readonly params: Record<string, unknown>;
  readonly timeoutMs?: number;
}

export interface AppleEventDispatchOutput {
  readonly stdout: string;
  readonly resultJson: string;
  readonly parsedResult: Record<string, any>;
  readonly durationMs: number;
  readonly paramsPath: string;
  readonly resultPath: string;
  readonly bootstrapPath: string;
  readonly heartbeatPath: string;
}

export type AppleEventScriptRunner = (input: AppleEventDispatchInput) => Promise<AppleEventDispatchOutput>;

export interface SingleFlightQueue {
  enqueue<T>(task: () => Promise<T>): Promise<T>;
  readonly pendingCount: number;
}

export function createSingleFlightQueue(): SingleFlightQueue {
  let chain: Promise<unknown> = Promise.resolve();
  let pending = 0;
  return {
    enqueue<T>(task: () => Promise<T>): Promise<T> {
      pending += 1;
      const next = chain.then(task, task).finally(() => {
        pending -= 1;
      });
      chain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    get pendingCount(): number {
      return pending;
    },
  };
}

const defaultHostQueue = createSingleFlightQueue();

export async function verifyAndHashRegularFile(filePath: string): Promise<FileDigestAndStat> {
  const absolute = path.resolve(filePath);
  const root = path.parse(absolute).root;
  const parts = absolute.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (let i = 0; i < parts.length; i += 1) {
    current = path.resolve(current, parts[i]!);
    const st = await lstat(current);
    if (st.isSymbolicLink() || (i < parts.length - 1 && !st.isDirectory())) {
      throw new Error(`Unsafe path component (symlink or non-directory) at ${current}`);
    }
  }
  const canonicalPath = await realpath(absolute);
  if (canonicalPath !== absolute) {
    throw new Error(`Path alias mismatch: ${absolute} !== ${canonicalPath}`);
  }
  const initial = await lstat(absolute);
  if (!initial.isFile() || initial.isSymbolicLink() || initial.nlink !== 1) {
    throw new Error(`Target is not a single-linked regular file: ${absolute}`);
  }
  const handle = await open(absolute, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== initial.dev || opened.ino !== initial.ino || opened.nlink !== 1) {
      throw new Error(`Opened file identity changed for ${absolute}`);
    }
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.nlink !== 1 || after.size !== bytes.byteLength) {
      throw new Error(`File changed during read: ${absolute}`);
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return {
      canonicalPath,
      sha256,
      sizeBytes: bytes.byteLength,
      device: opened.dev,
      inode: opened.ino,
      links: opened.nlink,
    };
  } finally {
    await handle.close();
  }
}

export async function writePrivateFileExclusive(filePath: string, content: string): Promise<void> {
  const handle = await open(
    filePath,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    await handle.writeFile(content, { encoding: 'utf8' });
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function escapeExtendScriptString(value: string): string {
  return JSON.stringify(value);
}

export function createOsascriptAppleEventRunner(options?: {
  readonly appName?: string;
  readonly hostRuntimeJsxPath?: string;
  readonly queue?: SingleFlightQueue;
}): AppleEventScriptRunner {
  const appName = options?.appName ?? DEFAULT_INDESIGN_APP_NAME;
  const hostRuntimeJsxPath = path.resolve(options?.hostRuntimeJsxPath ?? DEFAULT_HOST_RUNTIME_JSX_PATH);
  const queue = options?.queue ?? defaultHostQueue;

  return async (input: AppleEventDispatchInput): Promise<AppleEventDispatchOutput> => {
    return queue.enqueue(async () => {
      const stepSlug = input.stepName.replace(/[^a-zA-Z0-9_-]/g, '_');
      const paramsPath = path.join(input.runDir, `${stepSlug}-params.json`);
      const resultPath = path.join(input.runDir, `${stepSlug}-result.json`);
      const heartbeatPath = path.join(input.runDir, `${stepSlug}-heartbeat.json`);
      const bootstrapPath = path.join(input.runDir, `${stepSlug}-bootstrap.jsx`);
      const timeoutSeconds = Math.max(5, Math.ceil((input.timeoutMs ?? 15_000) / 1000));

      await writePrivateFileExclusive(paramsPath, `${JSON.stringify(input.params, null, 2)}\n`);
      const bootstrapCode = [
        `var __FW_PARAMS_PATH = ${escapeExtendScriptString(paramsPath)};`,
        `var __FW_RESULT_PATH = ${escapeExtendScriptString(resultPath)};`,
        `var __FW_HEARTBEAT_PATH = ${escapeExtendScriptString(heartbeatPath)};`,
        `$.evalFile(new File(${escapeExtendScriptString(hostRuntimeJsxPath)}));`,
        '',
      ].join('\n');
      await writePrivateFileExclusive(bootstrapPath, bootstrapCode);

      const appleScriptLines = [
        `with timeout of ${timeoutSeconds} seconds`,
        `  tell application ${JSON.stringify(appName)}`,
        `    do script POSIX file ${JSON.stringify(bootstrapPath)} language javascript`,
        `  end tell`,
        `end timeout`,
      ];
      const osascriptArgs = appleScriptLines.flatMap((line) => ['-e', line]);

      const startMs = performance.now();
      const { stdout } = await execFileAsync('osascript', osascriptArgs, {
        timeout: (timeoutSeconds + 5) * 1000,
        maxBuffer: 4 * 1024 * 1024,
      });
      const durationMs = Math.max(0, Math.round((performance.now() - startMs) * 1000) / 1000);

      await chmod(resultPath, 0o600).catch(() => undefined);
      await chmod(heartbeatPath, 0o600).catch(() => undefined);
      const resultStat = await verifyAndHashRegularFile(resultPath);
      if (resultStat.sizeBytes === 0 || resultStat.sizeBytes > 512 * 1024) {
        throw new Error(`Invalid IPC result file size (${resultStat.sizeBytes} bytes) at ${resultPath}`);
      }
      const resultJson = await readFile(resultPath, 'utf8');
      const parsedResult = JSON.parse(resultJson) as Record<string, any>;

      return {
        stdout: stdout.trim(),
        resultJson,
        parsedResult,
        durationMs,
        paramsPath,
        resultPath,
        bootstrapPath,
        heartbeatPath,
      };
    });
  };
}

export interface GoalATask02ExperimentOptions {
  readonly workspaceRoot?: string;
  readonly outputDir?: string;
  readonly hostRuntimeJsxPath?: string;
  readonly runner?: AppleEventScriptRunner;
  readonly runId?: string;
}

export interface GoalATask02ExperimentResult {
  readonly ok: true;
  readonly runId: string;
  readonly outputDir: string;
  readonly evidenceReportPath: string;
  readonly savedInddPath: string;
  readonly rawPanelReportPath: string;
  readonly normalizedEnvelopePath: string;
  readonly inspectionRequestPath: string;
  readonly host: {
    readonly name: string;
    readonly version: string;
    readonly preflightDocumentCount: number;
    readonly postCloseDocumentCount: number;
  };
  readonly artifacts: {
    readonly sourceGeneratorPath: string;
    readonly sourceGeneratorSha256: string;
    readonly sourceGeneratorSizeBytes: number;
    readonly derivativeInddPath: string;
    readonly derivativeSha256Before: string;
    readonly derivativeSha256After: string;
    readonly derivativeSizeBytes: number;
    readonly derivativeInode: number;
    readonly derivativeDevice: number;
  };
  readonly nativeIds: {
    readonly documentId: string;
    readonly spreadId: string;
    readonly pageId: string;
    readonly storyId: string;
    readonly textFrameId: string;
    readonly paragraphStyleId: string;
    readonly characterStyleId: string | null;
    readonly objectStyleId: string | null;
  };
  readonly timingsMs: {
    readonly preflightMs: number;
    readonly createFixtureMs: number;
    readonly inspectMs: number;
    readonly closeFixtureMs: number;
  };
  readonly validation: {
    readonly targetResolverPassed: boolean;
    readonly normalizerPassed: boolean;
    readonly a4ResponseValidatorPassed: boolean;
    readonly strictExtensionSchemaPassed: boolean;
    readonly preAndPostInspectionHashMatched: boolean;
    readonly recordCount: number;
  };
  readonly rawPanelReport: Record<string, any>;
  readonly nativeDiagnostics: Record<string, any>;
  readonly normalizedEnvelope: NativeInspectionExtension;
}

async function ensureSafeExperimentDirectory(workspaceRoot: string, outputDir: string): Promise<string> {
  const resolvedRoot = await realpath(path.resolve(workspaceRoot));
  const task02Root = path.join(resolvedRoot, '.local', 'artifacts', 'goal-a', 'task-02');
  const ancestors = [
    path.join(resolvedRoot, '.local'),
    path.join(resolvedRoot, '.local', 'artifacts'),
    path.join(resolvedRoot, '.local', 'artifacts', 'goal-a'),
    task02Root,
  ];
  for (const dir of ancestors) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const st = await lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new Error(`Experiment directory ancestry contains a symlink or non-directory: ${dir}`);
    }
  }
  const resolvedOut = path.resolve(outputDir);
  const rel = path.relative(task02Root, resolvedOut);
  if (!rel || rel === '.' || rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel)) {
    throw new Error(`Experiment outputDir must be inside ${task02Root} (got ${resolvedOut})`);
  }
  await mkdir(resolvedOut, { mode: 0o700 });
  const outStat = await lstat(resolvedOut);
  if (!outStat.isDirectory() || outStat.isSymbolicLink() || (outStat.mode & 0o077) !== 0) {
    throw new Error(`Experiment outputDir must be a fresh private directory with mode 0700: ${resolvedOut}`);
  }
  return await realpath(resolvedOut);
}

export async function executeGoalATask02NativeExperiment(
  options?: GoalATask02ExperimentOptions,
): Promise<GoalATask02ExperimentResult> {
  const workspaceRoot = await realpath(path.resolve(options?.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT));
  const runId = options?.runId ?? `a02-native-${Date.now().toString(16)}-${randomUUID().slice(0, 8)}`;
  const defaultOutDir = path.join(workspaceRoot, '.local', 'artifacts', 'goal-a', 'task-02', runId);
  const outputDir = await ensureSafeExperimentDirectory(workspaceRoot, options?.outputDir ?? defaultOutDir);

  const hostRuntimeJsxPath = path.resolve(options?.hostRuntimeJsxPath ?? DEFAULT_HOST_RUNTIME_JSX_PATH);
  const sourceGeneratorBefore = await verifyAndHashRegularFile(hostRuntimeJsxPath);
  const runner = options?.runner ?? createOsascriptAppleEventRunner({ hostRuntimeJsxPath: sourceGeneratorBefore.canonicalPath });

  // 1. Non-destructive host preflight
  const preflightDispatch = await runner({
    runDir: outputDir,
    stepName: '01-preflight',
    params: { operation: 'preflight-host' },
    timeoutMs: 10_000,
  });
  if (!preflightDispatch.parsedResult.ok) {
    throw new Error(`Host preflight failed: ${String(preflightDispatch.parsedResult.error ?? 'unknown')}`);
  }
  const hostInfo = preflightDispatch.parsedResult.host as {
    name: string;
    version: string;
    modalState: boolean;
    documentCount: number;
  };
  if (hostInfo.modalState) {
    throw new Error('Refusing experiment: Adobe InDesign is currently in a modal state.');
  }
  if (hostInfo.documentCount !== 0) {
    throw new Error(
      `Refusing experiment: Adobe InDesign has ${hostInfo.documentCount} open document(s); zero open documents required to protect user work.`,
    );
  }

  // 2. Create and save disposable synthetic INDD fixture
  const savedInddPath = path.join(outputDir, `folio-weave-goal-a-task-02-${runId}.indd`);
  const createDispatch = await runner({
    runDir: outputDir,
    stepName: '02-create-fixture',
    params: {
      operation: 'create-synthetic-fixture',
      expectedOutputDir: outputDir,
      expectedOutputPath: savedInddPath,
    },
    timeoutMs: 15_000,
  });
  if (!createDispatch.parsedResult.ok) {
    throw new Error(
      `Synthetic fixture creation failed: ${String(createDispatch.parsedResult.error ?? 'unknown')} (${JSON.stringify(createDispatch.parsedResult.receipt ?? null)})`,
    );
  }
  const receipt = createDispatch.parsedResult.receipt as {
    fullName: string;
    documentId: string;
    spreadId: string;
    pageId: string;
    pageCount: number;
    spreadCount: number;
    storyId: string;
    textFrameId: string;
    paragraphStyleId: string;
    characterStyleId: string | null;
    objectStyleId: string | null;
  };
  if (receipt.fullName !== savedInddPath) {
    throw new Error(`Saved path mismatch: expected ${savedInddPath}, got ${receipt.fullName}`);
  }
  await chmod(savedInddPath, 0o600);

  // 3. Independent external pre-inspection hash & file verification
  const derivativeBefore = await verifyAndHashRegularFile(savedInddPath);

  // 4. Construct FolioWeave A4 Native Inspection Request & Target Binding
  const projectId = `proj-goal-a-task-02-${runId}`;
  const sourceArtifactId = `art-source-generator-${runId}`;
  const derivativeArtifactId = `art-derivative-indd-${runId}`;
  const issuePlanId = `plan-goal-a-task-02-${runId}`;
  const issuePlanVersion = 1;
  const requestId = `req-inspect-${runId}`;
  const opaqueTargetId = `target-opaque-${runId}`;

  const inspectionRequest = A4NativeInspectionRequestSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    projectId,
    sourceArtifactId,
    sourceSha256: sourceGeneratorBefore.sha256,
    derivativeArtifactId,
    derivativeSha256: derivativeBefore.sha256,
    expectedIssuePlanId: issuePlanId,
    expectedIssuePlanVersion: issuePlanVersion,
    requestId,
    opaqueTargetId,
    nativeDocumentId: receipt.documentId,
    mode: 'inspect',
    capabilities: ['inspect-geometry', 'inspect-stories', 'inspect-styles'],
    limits: {
      maxRecords: 250,
      maxPayloadBytes: 262144,
      deadlineMs: 5000,
    },
  });

  const panelTarget = {
    projectId,
    sourceArtifactId,
    sourceSha256: sourceGeneratorBefore.sha256,
    derivativeArtifactId,
    derivativeSha256: derivativeBefore.sha256,
    issuePlanId,
    issuePlanVersion,
    requestId,
    expectedPath: derivativeBefore.canonicalPath,
    expectedNativeDocumentId: receipt.documentId,
  };

  let inspectDispatch: AppleEventDispatchOutput;
  try {
    inspectDispatch = await runner({
      runDir: outputDir,
      stepName: '03-inspect-target',
      params: {
        operation: 'inspect-target-document',
        target: panelTarget,
      },
      timeoutMs: 10_000,
    });
  } finally {
    // Always attempt safe cleanup close of the synthetic fixture if it is still open
  }

  if (!inspectDispatch.parsedResult.ok) {
    // Attempt cleanup before throwing
    await runner({
      runDir: outputDir,
      stepName: '04-close-fixture-on-error',
      params: {
        operation: 'close-synthetic-fixture',
        expectedOutputDir: outputDir,
        expectedPath: derivativeBefore.canonicalPath,
        expectedNativeDocumentId: receipt.documentId,
      },
      timeoutMs: 10_000,
    }).catch(() => undefined);
    throw new Error(`Native target inspection failed: ${String(inspectDispatch.parsedResult.error ?? 'unknown')}`);
  }

  // 5. Independent external post-inspection hash & immutability verification
  const derivativeAfter = await verifyAndHashRegularFile(savedInddPath);
  const sourceGeneratorAfter = await verifyAndHashRegularFile(hostRuntimeJsxPath);
  const preAndPostInspectionHashMatched =
    derivativeBefore.sha256 === derivativeAfter.sha256 &&
    derivativeBefore.sizeBytes === derivativeAfter.sizeBytes &&
    derivativeBefore.inode === derivativeAfter.inode &&
    derivativeBefore.device === derivativeAfter.device &&
    sourceGeneratorBefore.sha256 === sourceGeneratorAfter.sha256;
  if (!preAndPostInspectionHashMatched) {
    throw new Error('Post-inspection artifact hash or inode changed during read-only inspection.');
  }

  // 6. Validate with Trusted Target Resolver (packages/native-bridge/src/target-resolver.ts)
  const nowIso = new Date().toISOString();
  const syntheticPlan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: issuePlanId,
    projectId,
    publicationId: `pub-goal-a-${runId}`,
    issueTitle: 'FolioWeave Synthetic Native Inspection Issue',
    issueNumber: '1',
    version: issuePlanVersion,
    updatedAt: nowIso,
    status: 'proposed',
    targetPageBudget: 4,
    articles: [],
    createdBy: 'sample-seed',
    nativeLayoutVerified: false,
    isSampleData: true,
  };
  const trustedEvidence: TrustedTargetEvidence = {
    projectId,
    source: {
      schemaVersion: 1,
      artifactId: sourceArtifactId,
      kind: 'source',
      sha256: sourceGeneratorBefore.sha256,
      sizeBytes: sourceGeneratorBefore.sizeBytes,
      createdAt: nowIso,
      projectId,
      validationStatus: 'unverified',
      cleanupEligible: false,
    },
    sourceCanonicalPath: sourceGeneratorBefore.canonicalPath,
    derivative: {
      schemaVersion: 1,
      artifactId: derivativeArtifactId,
      kind: 'derivative',
      sha256: derivativeBefore.sha256,
      sizeBytes: derivativeBefore.sizeBytes,
      createdAt: nowIso,
      projectId,
      sourceArtifactId,
      validationStatus: 'native-app-verified',
      cleanupEligible: true,
      canonicalPath: derivativeBefore.canonicalPath,
      nativeEligible: true,
      fileIdentity: {
        device: derivativeBefore.device,
        inode: derivativeBefore.inode,
        links: derivativeBefore.links,
      },
    },
    issuePlan: syntheticPlan,
    documents: [
      {
        documentId: receipt.documentId,
        canonicalPath: derivativeBefore.canonicalPath,
        state: 'open-saved',
        opaqueTargetId,
      },
    ],
  };

  const baseInspectionRequest = {
    schemaVersion: SCHEMA_VERSION,
    projectId,
    sourceArtifactId,
    sourceSha256: sourceGeneratorBefore.sha256,
    derivativeArtifactId,
    derivativeSha256: derivativeBefore.sha256,
    expectedIssuePlanId: issuePlanId,
    expectedIssuePlanVersion: issuePlanVersion,
    requestId,
    opaqueTargetId,
    nativeDocumentId: receipt.documentId,
    mode: 'inspect' as const,
    capabilities: ['inspect-geometry', 'inspect-stories', 'inspect-styles'] as const,
  };
  const resolvedTarget = await resolveNativeTarget(baseInspectionRequest, trustedEvidence);
  if ('code' in resolvedTarget) {
    throw new Error(`Trusted target resolver rejected synthetic target: ${resolvedTarget.code} - ${resolvedTarget.message}`);
  }

  // 7. Close the synthetic fixture so InDesign returns to zero open documents
  const closeDispatch = await runner({
    runDir: outputDir,
    stepName: '04-close-fixture',
    params: {
      operation: 'close-synthetic-fixture',
      expectedOutputDir: outputDir,
      expectedPath: derivativeBefore.canonicalPath,
      expectedNativeDocumentId: receipt.documentId,
    },
    timeoutMs: 10_000,
  });
  if (!closeDispatch.parsedResult.ok || closeDispatch.parsedResult.remainingDocumentCount !== 0) {
    throw new Error(`Synthetic fixture close did not restore zero-document state: ${JSON.stringify(closeDispatch.parsedResult)}`);
  }

  // 8. Validate raw report through FolioWeave Normalizer & A4 Contracts
  const rawPanelReport = inspectDispatch.parsedResult.panelReport as Record<string, any>;
  const serializedPanelReport = JSON.stringify(rawPanelReport, null, 2);
  const serializedInspectionRequest = JSON.stringify(inspectionRequest, null, 2);

  const normalized = normalizeNativeInspectorReport(
    serializedPanelReport,
    serializedInspectionRequest,
    derivativeBefore.canonicalPath,
    inspectDispatch.durationMs,
  );
  if (!normalized.ok) {
    throw new Error(`normalizeNativeInspectorReport rejected native report: ${normalized.reason}`);
  }

  const a4Validation = safeParseA4NativeInspectionResponse(
    normalized.envelope,
    inspectionRequest,
    inspectDispatch.durationMs,
  );
  if (!a4Validation.ok) {
    throw new Error(`safeParseA4NativeInspectionResponse rejected normalized envelope: ${a4Validation.reason}`);
  }

  const strictParse = safeParseNativeInspectionExtension(normalized.envelope);
  if (!strictParse.success) {
    throw new Error(`safeParseNativeInspectionExtension failed: ${strictParse.error.message}`);
  }

  // 9. Persist evidence artifacts in the isolated run directory
  const rawPanelReportPath = path.join(outputDir, 'raw-panel-report.json');
  const normalizedEnvelopePath = path.join(outputDir, 'normalized-envelope.json');
  const inspectionRequestPath = path.join(outputDir, 'inspection-request.json');
  const evidenceReportPath = path.join(outputDir, 'evidence-report.json');

  await writePrivateFileExclusive(rawPanelReportPath, `${serializedPanelReport}\n`);
  await writePrivateFileExclusive(normalizedEnvelopePath, `${JSON.stringify(normalized.envelope, null, 2)}\n`);
  await writePrivateFileExclusive(inspectionRequestPath, `${serializedInspectionRequest}\n`);

  const resultSummary: GoalATask02ExperimentResult = {
    ok: true,
    runId,
    outputDir,
    evidenceReportPath,
    savedInddPath: derivativeBefore.canonicalPath,
    rawPanelReportPath,
    normalizedEnvelopePath,
    inspectionRequestPath,
    host: {
      name: hostInfo.name,
      version: hostInfo.version,
      preflightDocumentCount: hostInfo.documentCount,
      postCloseDocumentCount: Number(closeDispatch.parsedResult.remainingDocumentCount),
    },
    artifacts: {
      sourceGeneratorPath: sourceGeneratorBefore.canonicalPath,
      sourceGeneratorSha256: sourceGeneratorBefore.sha256,
      sourceGeneratorSizeBytes: sourceGeneratorBefore.sizeBytes,
      derivativeInddPath: derivativeBefore.canonicalPath,
      derivativeSha256Before: derivativeBefore.sha256,
      derivativeSha256After: derivativeAfter.sha256,
      derivativeSizeBytes: derivativeBefore.sizeBytes,
      derivativeInode: derivativeBefore.inode,
      derivativeDevice: derivativeBefore.device,
    },
    nativeIds: {
      documentId: receipt.documentId,
      spreadId: receipt.spreadId,
      pageId: receipt.pageId,
      storyId: receipt.storyId,
      textFrameId: receipt.textFrameId,
      paragraphStyleId: receipt.paragraphStyleId,
      characterStyleId: receipt.characterStyleId ?? null,
      objectStyleId: receipt.objectStyleId ?? null,
    },
    timingsMs: {
      preflightMs: preflightDispatch.durationMs,
      createFixtureMs: createDispatch.durationMs,
      inspectMs: inspectDispatch.durationMs,
      closeFixtureMs: closeDispatch.durationMs,
    },
    validation: {
      targetResolverPassed: true,
      normalizerPassed: true,
      a4ResponseValidatorPassed: true,
      strictExtensionSchemaPassed: true,
      preAndPostInspectionHashMatched: true,
      recordCount: normalized.recordCount,
    },
    rawPanelReport,
    nativeDiagnostics: (inspectDispatch.parsedResult.nativeDiagnostics ?? {}) as Record<string, any>,
    normalizedEnvelope: normalized.envelope,
  };

  await writePrivateFileExclusive(evidenceReportPath, `${JSON.stringify(resultSummary, null, 2)}\n`);
  return resultSummary;
}
