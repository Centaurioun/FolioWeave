import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { SCHEMA_VERSION, type VersionedIssuePlan } from '../../../contracts/src/index.ts';
import {
  A4NativeInspectionRequestSchema,
  safeParseA4NativeInspectionResponse,
  safeParseNativeInspectionExtension,
  type NativeInspectionExtension,
} from '../../../renderer-contracts/src/native-inspection.ts';
import { normalizeNativeInspectorReport } from '../../../renderer-contracts/src/native-inspector-report-normalizer.ts';
import { validateModalObservation } from '../modal-observation.ts';
import { resolveNativeTarget, type TrustedTargetEvidence } from '../target-resolver.ts';
import type {
  AppleEventDispatchOutput,
  AppleEventScriptRunner,
  CreateOsascriptRunnerOptions,
  FileDigestAndStat,
} from './runner-types.ts';
import {
  verifyAndHashRegularFile,
  writePrivateFileExclusive,
} from './param-validation.ts';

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

export interface GoalATask02RuntimeDefaults {
  readonly defaultWorkspaceRoot: string;
  readonly defaultHostRuntimeJsxPath: string;
  readonly createDefaultRunner: (options?: CreateOsascriptRunnerOptions) => AppleEventScriptRunner;
}

interface HostPreflightInfo {
  name: string;
  version: string;
  modalState: boolean;
  documentCount: number;
}

interface SyntheticFixtureReceipt {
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
}

interface ExperimentIdentifiers {
  readonly projectId: string;
  readonly sourceArtifactId: string;
  readonly derivativeArtifactId: string;
  readonly issuePlanId: string;
  readonly issuePlanVersion: number;
  readonly requestId: string;
  readonly opaqueTargetId: string;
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

async function runHostPreflightStep(
  runner: AppleEventScriptRunner,
  outputDir: string,
): Promise<{ dispatch: AppleEventDispatchOutput; hostInfo: HostPreflightInfo }> {
  const preflightDispatch = await runner({
    runDir: outputDir,
    stepName: '01-preflight',
    params: { operation: 'preflight-host' },
    timeoutMs: 10_000,
  });
  if (!preflightDispatch.parsedResult.ok) {
    throw new Error(`Host preflight failed: ${String(preflightDispatch.parsedResult.error ?? 'unknown')}`);
  }
  const hostInfo = preflightDispatch.parsedResult.host as HostPreflightInfo;
  if (validateModalObservation(preflightDispatch.parsedResult).state !== 'clear') {
    throw new Error('Refusing experiment: a fresh explicit clear InDesign modal state observation is required.');
  }
  if (hostInfo.documentCount !== 0) {
    throw new Error(
      `Refusing experiment: Adobe InDesign has ${hostInfo.documentCount} open document(s); zero open documents required to protect user work.`,
    );
  }
  return { dispatch: preflightDispatch, hostInfo };
}

async function createSyntheticFixtureStep(
  runner: AppleEventScriptRunner,
  outputDir: string,
  runId: string,
): Promise<{
  dispatch: AppleEventDispatchOutput;
  savedInddPath: string;
  receipt: SyntheticFixtureReceipt;
}> {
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
  const receipt = createDispatch.parsedResult.receipt as SyntheticFixtureReceipt;
  if (receipt.fullName !== savedInddPath) {
    throw new Error(`Saved path mismatch: expected ${savedInddPath}, got ${receipt.fullName}`);
  }
  await chmod(savedInddPath, 0o600);
  return { dispatch: createDispatch, savedInddPath, receipt };
}

function buildTrustedTargetEvidence(params: {
  runId: string;
  ids: ExperimentIdentifiers;
  documentId: string;
  sourceGeneratorBefore: FileDigestAndStat;
  derivativeBefore: FileDigestAndStat;
}): TrustedTargetEvidence {
  const { runId, ids, documentId, sourceGeneratorBefore, derivativeBefore } = params;
  const nowIso = new Date().toISOString();
  const syntheticPlan: VersionedIssuePlan = {
    schemaVersion: SCHEMA_VERSION,
    planId: ids.issuePlanId,
    projectId: ids.projectId,
    publicationId: `pub-goal-a-${runId}`,
    issueTitle: 'FolioWeave Synthetic Native Inspection Issue',
    issueNumber: '1',
    version: ids.issuePlanVersion,
    updatedAt: nowIso,
    status: 'proposed',
    targetPageBudget: 4,
    articles: [],
    createdBy: 'sample-seed',
    nativeLayoutVerified: false,
    isSampleData: true,
  };
  return {
    projectId: ids.projectId,
    source: {
      schemaVersion: 1,
      artifactId: ids.sourceArtifactId,
      kind: 'source',
      sha256: sourceGeneratorBefore.sha256,
      sizeBytes: sourceGeneratorBefore.sizeBytes,
      createdAt: nowIso,
      projectId: ids.projectId,
      validationStatus: 'unverified',
      cleanupEligible: false,
    },
    sourceCanonicalPath: sourceGeneratorBefore.canonicalPath,
    derivative: {
      schemaVersion: 1,
      artifactId: ids.derivativeArtifactId,
      kind: 'derivative',
      sha256: derivativeBefore.sha256,
      sizeBytes: derivativeBefore.sizeBytes,
      createdAt: nowIso,
      projectId: ids.projectId,
      sourceArtifactId: ids.sourceArtifactId,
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
        documentId,
        canonicalPath: derivativeBefore.canonicalPath,
        state: 'open-saved',
        opaqueTargetId: ids.opaqueTargetId,
      },
    ],
  };
}

async function resolveAndCloseSyntheticFixture(params: {
  readonly runId: string;
  readonly ids: ExperimentIdentifiers;
  readonly outputDir: string;
  readonly runner: AppleEventScriptRunner;
  readonly documentId: string;
  readonly sourceGeneratorBefore: FileDigestAndStat;
  readonly derivativeBefore: FileDigestAndStat;
}): Promise<AppleEventDispatchOutput> {
  const { runId, ids, outputDir, runner, documentId, sourceGeneratorBefore, derivativeBefore } = params;

  const trustedEvidence = buildTrustedTargetEvidence({
    runId,
    ids,
    documentId,
    sourceGeneratorBefore,
    derivativeBefore,
  });

  const baseInspectionRequest = {
    schemaVersion: SCHEMA_VERSION,
    projectId: ids.projectId,
    sourceArtifactId: ids.sourceArtifactId,
    sourceSha256: sourceGeneratorBefore.sha256,
    derivativeArtifactId: ids.derivativeArtifactId,
    derivativeSha256: derivativeBefore.sha256,
    expectedIssuePlanId: ids.issuePlanId,
    expectedIssuePlanVersion: ids.issuePlanVersion,
    requestId: ids.requestId,
    opaqueTargetId: ids.opaqueTargetId,
    nativeDocumentId: documentId,
    mode: 'inspect' as const,
    capabilities: ['inspect-geometry', 'inspect-stories', 'inspect-styles'] as const,
  };
  const resolvedTarget = await resolveNativeTarget(baseInspectionRequest, trustedEvidence);
  if ('code' in resolvedTarget) {
    throw new Error(`Trusted target resolver rejected synthetic target: ${resolvedTarget.code} - ${resolvedTarget.message}`);
  }

  const closeDispatch = await runner({
    runDir: outputDir,
    stepName: '04-close-fixture',
    params: {
      operation: 'close-synthetic-fixture',
      expectedOutputDir: outputDir,
      expectedPath: derivativeBefore.canonicalPath,
      expectedNativeDocumentId: documentId,
    },
    timeoutMs: 10_000,
  });
  if (!closeDispatch.parsedResult.ok || closeDispatch.parsedResult.remainingDocumentCount !== 0) {
    throw new Error(`Synthetic fixture close did not restore zero-document state: ${JSON.stringify(closeDispatch.parsedResult)}`);
  }
  return closeDispatch;
}

async function validateAndPersistExperimentEvidence(params: {
  readonly runId: string;
  readonly outputDir: string;
  readonly hostInfo: HostPreflightInfo;
  readonly receipt: SyntheticFixtureReceipt;
  readonly sourceGeneratorBefore: FileDigestAndStat;
  readonly derivativeBefore: FileDigestAndStat;
  readonly derivativeAfter: FileDigestAndStat;
  readonly preflightDispatch: AppleEventDispatchOutput;
  readonly createDispatch: AppleEventDispatchOutput;
  readonly inspectDispatch: AppleEventDispatchOutput;
  readonly closeDispatch: AppleEventDispatchOutput;
  readonly inspectionRequest: ReturnType<typeof A4NativeInspectionRequestSchema.parse>;
}): Promise<GoalATask02ExperimentResult> {
  const {
    runId,
    outputDir,
    hostInfo,
    receipt,
    sourceGeneratorBefore,
    derivativeBefore,
    derivativeAfter,
    preflightDispatch,
    createDispatch,
    inspectDispatch,
    closeDispatch,
    inspectionRequest,
  } = params;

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

export async function runGoalATask02NativeExperiment(
  options: GoalATask02ExperimentOptions | undefined,
  defaults: GoalATask02RuntimeDefaults,
): Promise<GoalATask02ExperimentResult> {
  const workspaceRoot = await realpath(path.resolve(options?.workspaceRoot ?? defaults.defaultWorkspaceRoot));
  const runId = options?.runId ?? `a02-native-${Date.now().toString(16)}-${randomUUID().slice(0, 8)}`;
  const defaultOutDir = path.join(workspaceRoot, '.local', 'artifacts', 'goal-a', 'task-02', runId);
  const outputDir = await ensureSafeExperimentDirectory(workspaceRoot, options?.outputDir ?? defaultOutDir);

  const hostRuntimeJsxPath = path.resolve(options?.hostRuntimeJsxPath ?? defaults.defaultHostRuntimeJsxPath);
  const sourceGeneratorBefore = await verifyAndHashRegularFile(hostRuntimeJsxPath);
  const runner = options?.runner ?? defaults.createDefaultRunner({ hostRuntimeJsxPath: sourceGeneratorBefore.canonicalPath });

  // 1. Non-destructive host preflight
  const { dispatch: preflightDispatch, hostInfo } = await runHostPreflightStep(runner, outputDir);

  // 2. Create and save disposable synthetic INDD fixture
  const { dispatch: createDispatch, savedInddPath, receipt } = await createSyntheticFixtureStep(
    runner,
    outputDir,
    runId,
  );

  // 3. Independent external pre-inspection hash & file verification
  const derivativeBefore = await verifyAndHashRegularFile(savedInddPath);

  // 4. Construct FolioWeave A4 Native Inspection Request & Target Binding
  const ids: ExperimentIdentifiers = {
    projectId: `proj-goal-a-task-02-${runId}`,
    sourceArtifactId: `art-source-generator-${runId}`,
    derivativeArtifactId: `art-derivative-indd-${runId}`,
    issuePlanId: `plan-goal-a-task-02-${runId}`,
    issuePlanVersion: 1,
    requestId: `req-inspect-${runId}`,
    opaqueTargetId: `target-opaque-${runId}`,
  };

  const inspectionRequest = A4NativeInspectionRequestSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    projectId: ids.projectId,
    sourceArtifactId: ids.sourceArtifactId,
    sourceSha256: sourceGeneratorBefore.sha256,
    derivativeArtifactId: ids.derivativeArtifactId,
    derivativeSha256: derivativeBefore.sha256,
    expectedIssuePlanId: ids.issuePlanId,
    expectedIssuePlanVersion: ids.issuePlanVersion,
    requestId: ids.requestId,
    opaqueTargetId: ids.opaqueTargetId,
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
    projectId: ids.projectId,
    sourceArtifactId: ids.sourceArtifactId,
    sourceSha256: sourceGeneratorBefore.sha256,
    derivativeArtifactId: ids.derivativeArtifactId,
    derivativeSha256: derivativeBefore.sha256,
    issuePlanId: ids.issuePlanId,
    issuePlanVersion: ids.issuePlanVersion,
    requestId: ids.requestId,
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

  // 6-7. Validate with Trusted Target Resolver and close synthetic fixture
  const closeDispatch = await resolveAndCloseSyntheticFixture({
    runId,
    ids,
    outputDir,
    runner,
    documentId: receipt.documentId,
    sourceGeneratorBefore,
    derivativeBefore,
  });

  // 8-9. Validate raw report through Normalizer & A4 Contracts, then persist evidence
  return validateAndPersistExperimentEvidence({
    runId,
    outputDir,
    hostInfo,
    receipt,
    sourceGeneratorBefore,
    derivativeBefore,
    derivativeAfter,
    preflightDispatch,
    createDispatch,
    inspectDispatch,
    closeDispatch,
    inspectionRequest,
  });
}
