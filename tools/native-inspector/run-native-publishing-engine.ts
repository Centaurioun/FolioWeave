import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SemanticDocumentContext } from '../../packages/contracts/src/index.ts';
import type { AppleEventScriptRunner } from '../../packages/native-bridge/src/appleevent-runner.ts';
import type { ExpectedStyleMetric } from '../../packages/native-bridge/src/composed-idml-verification.ts';
import {
  assertApprovedPdfExportPreset,
  executeSyntheticNativePublishingPipeline,
  type AdmissionClaimBinding,
  type AdmissionClaimVerifier,
  type NativeJobLifecycleHooks,
  type NativePublishingEngineReceipt,
  type NativePublishingApproval,
  type VerifyNativePublishingApproval,
  verifyNativePublishingApprovalWithKey,
} from '../../packages/native-bridge/src/native-publishing-engine.ts';
import type { OverflowLayoutResult } from '../../packages/story-flow/src/index.ts';
import { ApprovalClaimJournal } from '../../src/server/approval-claim-journal.ts';
import { LocalApprovalStore } from '../../src/server/approval-store.ts';
import {
  createDurableAdmissionClaimVerifier,
  createDurableJobLifecycleHooks,
} from '../../src/server/native-admission-verifier.ts';
import { NativeJobStore } from '../../src/server/native-job-store.ts';
import { loadNativeApprovalKey } from '../../src/server/native-approval-key.ts';

export const PILOT_REQUIRED_INDESIGN_HOST_IDENTITY = 'Adobe InDesign 2027';

export const DEFAULT_COMPOSED_STYLE_METRICS: Readonly<Record<string, ExpectedStyleMetric>> = Object.freeze({
  Baslik_Ana: Object.freeze({ pointSize: 16, leading: 20 }),
  Spot_Giris: Object.freeze({ pointSize: 11, leading: 15 }),
  Govde_Metin: Object.freeze({ pointSize: 10, leading: 14 }),
});

export function assertAllowedPilotHostIdentity(
  hostIdentity: string | undefined,
  allowedHostIdentities?: readonly string[],
): string {
  const effective = hostIdentity?.trim() ?? '';
  const allowlist =
    allowedHostIdentities && allowedHostIdentities.length > 0
      ? allowedHostIdentities
      : [PILOT_REQUIRED_INDESIGN_HOST_IDENTITY];
  if (!effective || !allowlist.includes(effective)) {
    throw new Error(
      `ERR_PILOT_HOST_IDENTITY_UNSUPPORTED: host identity "${effective || '<empty>'}" is not in approved pilot allowlist (${allowlist.join(', ')})`,
    );
  }
  return effective;
}

interface CliArgs {
  readonly docxPath?: string;
  readonly composedIdmlPath?: string;
  readonly overflowLayoutPath?: string;
  readonly targetStoryId?: string;
  readonly outputDir?: string;
  readonly authorizedOutputRoot?: string;
  readonly runId?: string;
  readonly preset?: string;
  readonly help?: boolean;
  readonly approvalPath?: string;
  readonly claimPath?: string;
  readonly contextPath?: string;
  readonly jobId?: string;
  readonly dataRoot?: string;
  readonly claimsDir?: string;
  readonly approvalsFile?: string;
  readonly jobsDir?: string;
  readonly hostIdentity?: string;
}

function parseArgs(argv: string[]): CliArgs {
  const out: Record<string, any> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      out.help = true;
      continue;
    }
    if (arg === '--docx') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--docx requires a path value.');
      out.docxPath = path.resolve(val);
      continue;
    }
    if (arg === '--composed-idml') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--composed-idml requires a path value.');
      out.composedIdmlPath = path.resolve(val);
      continue;
    }
    if (arg === '--overflow-layout') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--overflow-layout requires a path value.');
      out.overflowLayoutPath = path.resolve(val);
      continue;
    }
    if (arg === '--story') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--story requires a story ID.');
      out.targetStoryId = val;
      continue;
    }
    if (arg === '--output-dir') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--output-dir requires a path value.');
      out.outputDir = path.resolve(val);
      continue;
    }
    if (arg === '--run-id') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--run-id requires a value.');
      out.runId = val;
      continue;
    }
    if (arg === '--preset') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--preset requires a preset name.');
      out.preset = val;
      continue;
    }
    if (arg === '--approval') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--approval requires a path to a signed approval JSON file.');
      out.approvalPath = path.resolve(val);
      continue;
    }
    if (arg === '--claim') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--claim requires a path to a server-issued admission claim JSON file.');
      out.claimPath = path.resolve(val);
      continue;
    }
    if (arg === '--context') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--context requires a path to a semantic document context JSON file.');
      out.contextPath = path.resolve(val);
      continue;
    }
    if (arg === '--job-id') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--job-id requires a job identifier.');
      out.jobId = val;
      continue;
    }
    if (arg === '--authorized-output-root') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--authorized-output-root requires a path value.');
      out.authorizedOutputRoot = path.resolve(val);
      continue;
    }
    if (arg === '--data-root') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--data-root requires a path value.');
      out.dataRoot = path.resolve(val);
      continue;
    }
    if (arg === '--claims-dir') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--claims-dir requires a path value.');
      out.claimsDir = path.resolve(val);
      continue;
    }
    if (arg === '--approvals-file') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--approvals-file requires a path value.');
      out.approvalsFile = path.resolve(val);
      continue;
    }
    if (arg === '--jobs-dir' || arg === '--jobs-file') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error(`${arg} requires a path value.`);
      out.jobsDir = path.resolve(val);
      continue;
    }
    if (arg === '--host-identity') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--host-identity requires a host identity string.');
      out.hostIdentity = val;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  return out as CliArgs;
}

interface SerializedSemanticDocumentContext {
  readonly fingerprint: string;
  readonly activeStoryIds: readonly string[];
  readonly orphanStoryIds?: readonly string[];
  readonly knownFrameIds?: readonly string[];
  readonly knownArchetypeIds?: readonly string[];
  readonly approvedOperationIds?: readonly string[];
}

function hydrateSemanticContext(raw: SerializedSemanticDocumentContext): SemanticDocumentContext {
  if (!raw || typeof raw.fingerprint !== 'string' || !Array.isArray(raw.activeStoryIds)) {
    throw new Error('ERR_SEMANTIC_CONTEXT_REQUIRED: invalid semantic document context JSON.');
  }
  return {
    fingerprint: raw.fingerprint,
    activeStoryIds: new Set(raw.activeStoryIds),
    orphanStoryIds: new Set(raw.orphanStoryIds ?? []),
    knownFrameIds: new Set(raw.knownFrameIds ?? []),
    knownArchetypeIds: new Set(raw.knownArchetypeIds ?? []),
    approvedOperationIds: new Set(raw.approvedOperationIds ?? []),
  };
}

export interface RunNativePublishingCliOptions {
  readonly workspaceRoot?: string;
  readonly runner?: AppleEventScriptRunner;
  readonly printStdout?: boolean;
  readonly approval?: NativePublishingApproval;
  readonly admissionClaim?: AdmissionClaimBinding;
  readonly admissionClaimVerifier?: AdmissionClaimVerifier;
  readonly jobLifecycleHooks?: NativeJobLifecycleHooks;
  readonly semanticContext?: SemanticDocumentContext;
  readonly composedIdmlPath?: string;
  readonly overflowLayout?: OverflowLayoutResult;
  readonly expectedStyleMetrics?: Readonly<Record<string, ExpectedStyleMetric>>;
  readonly expectedFontFamilies?: readonly string[];
  readonly jobId?: string;
  readonly expectedVersion?: number;
  readonly currentPlanVersion?: number;
  readonly verifyReopen?: boolean;
  readonly hostIdentity?: string;
  readonly allowedHostIdentities?: readonly string[];
  readonly lockFilePath?: string;
}

export async function runNativePublishingCli(
  _rawArgs: string[],
  _options?: RunNativePublishingCliOptions,
): Promise<{ runDir: string; receipt: NativePublishingEngineReceipt; manifestPath: string }> {
  throw new Error('ERR_COORDINATED_NATIVE_DISPATCH_REQUIRED: direct CLI publishing is disabled');
}

export async function runSyntheticNativePublishingCli(
  rawArgs: string[],
  options?: RunNativePublishingCliOptions,
): Promise<{ runDir: string; receipt: NativePublishingEngineReceipt; manifestPath: string }> {
  if (!process.env.NODE_TEST_CONTEXT || typeof options?.runner !== 'function') {
    throw new Error('ERR_SYNTHETIC_NATIVE_TEST_RUNNER_REQUIRED');
  }
  const args = parseArgs(rawArgs);
  if (args.help) {
    process.stdout.write(
      'FolioWeave Native Publishing Engine CLI\n' +
        'Orchestrates DOCX placement, editable INDD production, and native PDF proof export.\n\n' +
        'Usage:\n' +
        '  npm run native:publish [-- [options]]\n\n' +
        'Options:\n' +
        '  --docx <path>             Path to input DOCX manuscript (required)\n' +
        '  --composed-idml <path>    Path to pre-composed multi-frame IDML (verifies without overwriting story)\n' +
        '  --overflow-layout <path>  Path to OverflowLayoutResult JSON bound to --composed-idml\n' +
        '  --story <id>              Target InDesign Story ID (required unless bound in approval)\n' +
        '  --output-dir <path>       Output directory inside <workspaceRoot>/.local/artifacts/publishing\n' +
        '  --run-id <id>             Unique publication run identifier\n' +
        '  --preset <name>           PDF export preset (default: "[High Quality Print]")\n' +
        '  --approval <path>         Pre-existing signed approval JSON (required)\n' +
        '  --claim <path>            Server-issued admission claim JSON (required)\n' +
        '  --context <path>          Verified semantic document context JSON (required)\n' +
        '  --job-id <id>             Admitted job ID matching approval and claim\n' +
        '  --data-root <path>        Server durable store root (claims, approvals, jobs)\n' +
        '  --claims-dir <path>       Override ApprovalClaimJournal directory\n' +
        '  --approvals-file <p>      Override LocalApprovalStore JSON file path\n' +
        '  --jobs-dir <path>         Override NativeJobStore directory path\n' +
        '  --host-identity <name>    Target InDesign application name (default: "Adobe InDesign 2027")\n' +
        '  --help, -h                Show this help message\n',
    );
    return { runDir: '', receipt: null as any, manifestPath: '' };
  }
  const configuredApprovalKey = await loadNativeApprovalKey({ dataRoot: args.dataRoot });
  const verifyApproval: VerifyNativePublishingApproval = (
    candidateApproval,
    request,
    sourceDocxSha256,
    templateInddSha256,
    outputScope,
    approvedPdfExportPreset,
    composedIdmlSha256,
  ) => verifyNativePublishingApprovalWithKey(
    candidateApproval,
    request,
    sourceDocxSha256,
    templateInddSha256,
    outputScope,
    approvedPdfExportPreset,
    composedIdmlSha256,
    configuredApprovalKey,
  );

  // Validate approval, admission claim, source DOCX, and semantic context BEFORE creating any directory.
  const approval = options?.approval ?? (args.approvalPath
    ? JSON.parse(await readFile(args.approvalPath, 'utf8')) as NativePublishingApproval
    : undefined);
  if (!approval) {
    throw new Error('ONAY_GEREKLI: pass a pre-existing signed approval with --approval <path>.');
  }

  const admissionClaim = options?.admissionClaim ?? (args.claimPath
    ? JSON.parse(await readFile(args.claimPath, 'utf8')) as AdmissionClaimBinding
    : undefined);
  if (!admissionClaim) {
    throw new Error('ERR_ADMISSION_CLAIM_REQUIRED: live CLI dispatch requires a server-issued admission claim (--claim <path>).');
  }

  const workspaceRoot = options?.workspaceRoot ?? process.cwd();
  const runId = args.runId ?? `publish-${Date.now().toString(16)}`;
  const authorizedOutputRoot =
    args.authorizedOutputRoot ??
    path.join(path.resolve(workspaceRoot), '.local', 'artifacts', 'publishing');

  let admissionClaimVerifier = options?.admissionClaimVerifier;
  let jobLifecycleHooks = options?.jobLifecycleHooks;
  if (!admissionClaimVerifier) {
    const claimsDir = args.claimsDir ?? (args.dataRoot ? path.join(args.dataRoot, 'approval-claims-v1') : undefined);
    const approvalsFile = args.approvalsFile ?? (args.dataRoot ? path.join(args.dataRoot, 'approval-records-v1.json') : undefined);
    const jobsDir = args.jobsDir ?? (args.dataRoot ? path.join(args.dataRoot, 'native-jobs-v1') : undefined);
    if (!claimsDir || !approvalsFile || !jobsDir) {
      throw new Error(
        'ERR_ADMISSION_CLAIM_REQUIRED: live CLI dispatch requires --data-root <path> (or explicit --claims-dir, --approvals-file, --jobs-dir) or a verified admissionClaimVerifier.',
      );
    }
    const approvalStore = new LocalApprovalStore(approvalsFile);
    await approvalStore.load();
    const jobStore = new NativeJobStore(jobsDir);
    await jobStore.load();
    const claimJournal = new ApprovalClaimJournal(claimsDir, { approvalStorePath: approvalsFile });
    await claimJournal.load();
    admissionClaimVerifier = createDurableAdmissionClaimVerifier({
      claimJournal,
      approvalStore,
      jobStore,
      authorizedOutputRoot,
    });
    jobLifecycleHooks = jobLifecycleHooks ?? createDurableJobLifecycleHooks(jobStore);
  }

  if (!args.docxPath) {
    throw new Error('ONAY_GEREKLI: --docx <path> is required; synthetic DOCX substitution is forbidden when approval binds sourceDocxSha256.');
  }
  const docxPath = args.docxPath;

  const semanticContext = options?.semanticContext ?? (args.contextPath
    ? hydrateSemanticContext(JSON.parse(await readFile(args.contextPath, 'utf8')) as SerializedSemanticDocumentContext)
    : undefined);
  if (!semanticContext) {
    throw new Error('ERR_SEMANTIC_CONTEXT_REQUIRED: pass a verified semantic document context with --context <path>.');
  }

  const jobId = options?.jobId ?? args.jobId;
  if (!jobId) {
    throw new Error('ERR_ADMISSION_CLAIM_REQUIRED: --job-id <id> matching the admitted claim and approval is required.');
  }

  const targetStoryId = args.targetStoryId ?? approval.targetStoryId;
  if (!targetStoryId) {
    throw new Error('ONAY_GEREKLI: --story <id> is required.');
  }

  const approvedPdfExportPreset = assertApprovedPdfExportPreset(args.preset);
  const effectiveHostIdentity = assertAllowedPilotHostIdentity(
    options?.hostIdentity ?? args.hostIdentity ?? PILOT_REQUIRED_INDESIGN_HOST_IDENTITY,
    options?.allowedHostIdentities,
  );
  const effectiveAllowedHostIdentities =
    options?.allowedHostIdentities && options.allowedHostIdentities.length > 0
      ? options.allowedHostIdentities
      : [PILOT_REQUIRED_INDESIGN_HOST_IDENTITY];

  const composedIdmlPath = options?.composedIdmlPath ?? args.composedIdmlPath;
  const overflowLayout = options?.overflowLayout ?? (args.overflowLayoutPath
    ? JSON.parse(await readFile(args.overflowLayoutPath, 'utf8')) as OverflowLayoutResult
    : undefined);
  const expectedFontFamilies = options?.expectedFontFamilies;

  // Delegate directory creation to executeNativePublishingPipeline so zero filesystem
  // side effects occur if approval, admission claim, or preset policy verification fails.
  const receipt = await executeSyntheticNativePublishingPipeline({
    jobId,
    docxPath,
    targetStoryId,
    semanticContext,
    expectedVersion: options?.expectedVersion ?? approval.expectedVersion,
    currentPlanVersion: options?.currentPlanVersion ?? approval.planVersion,
    ...(composedIdmlPath !== undefined ? { composedIdmlPath } : {}),
    ...(overflowLayout !== undefined ? { overflowLayout } : {}),
    ...(options?.expectedStyleMetrics !== undefined ? { expectedStyleMetrics: options.expectedStyleMetrics } : {}),
    ...(expectedFontFamilies !== undefined ? { expectedFontFamilies } : {}),
    approvedOperationId: approval.operationId,
    approval,
    admissionClaim,
    options: {
      workspaceRoot,
      outputDir: args.outputDir,
      authorizedOutputRoot: args.authorizedOutputRoot,
      runId,
      runner: options?.runner,
      pdfExportPreset: approvedPdfExportPreset,
      admissionClaimVerifier,
      jobLifecycleHooks,
      verifyReopen: options?.verifyReopen,
      durableLockOptions: {
        hostIdentity: effectiveHostIdentity,
        allowedHostIdentities: effectiveAllowedHostIdentities,
        ...(options?.lockFilePath ? { lockFilePath: options.lockFilePath } : {}),
      },
    },
  }, verifyApproval);

  const runDir = receipt.runDir;
  const manifestPath = path.join(runDir, 'manifest.json');
  const manifestContent = JSON.stringify(
    {
      status: 'native-publishing-complete',
      receipt,
    },
    null,
    2,
  );

  await writeFile(manifestPath, manifestContent, 'utf8');

  if (options?.printStdout !== false) {
    process.stdout.write(`${manifestContent}\n`);
  }

  return { runDir, receipt, manifestPath };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    process.stdout.write('The legacy native publishing CLI cannot dispatch. Use the authenticated /api/operations/execution-authority service.\n');
    return;
  }
  // The standalone command cannot participate in coordinated execution authority.
  // Refuse before reading caller-supplied paths or opening legacy stores.
  throw new Error('EXECUTION_AUTHORITY_REQUIRED: use the authenticated /api/operations/execution-authority service.');
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) ||
    process.argv[1].endsWith('run-native-publishing-engine.ts'));

if (isDirectRun) {
  main().catch((err: unknown) => {
    process.stderr.write(
      `Publishing pipeline execution failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
