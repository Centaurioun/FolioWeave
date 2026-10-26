import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SemanticDocumentContext } from '../../packages/contracts/src/index.ts';
import { buildSyntheticDocxBuffer } from '../../packages/fixtures/src/index.ts';
import type { AppleEventScriptRunner } from '../../packages/native-bridge/src/appleevent-runner.ts';
import {
  ensureSafePublishingDirectory,
  executeNativePublishingPipeline,
  type NativePublishingEngineReceipt,
  type NativePublishingApproval,
} from '../../packages/native-bridge/src/native-publishing-engine.ts';

interface CliArgs {
  readonly docxPath?: string;
  readonly targetStoryId?: string;
  readonly outputDir?: string;
  readonly runId?: string;
  readonly preset?: string;
  readonly help?: boolean;
  readonly approvalPath?: string;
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
    throw new Error(`Unknown option: ${arg}`);
  }
  return out as CliArgs;
}

export interface RunNativePublishingCliOptions {
  readonly workspaceRoot?: string;
  readonly runner?: AppleEventScriptRunner;
  readonly printStdout?: boolean;
  readonly approval?: NativePublishingApproval;
}

export async function runNativePublishingCli(
  rawArgs: string[],
  options?: RunNativePublishingCliOptions,
): Promise<{ runDir: string; receipt: NativePublishingEngineReceipt; manifestPath: string }> {
  const args = parseArgs(rawArgs);
  if (args.help) {
    process.stdout.write(
      'FolioWeave Native Publishing Engine CLI\n' +
        'Orchestrates DOCX placement, editable INDD production, and native PDF proof export.\n\n' +
        'Usage:\n' +
        '  npm run native:publish [-- [options]]\n\n' +
        'Options:\n' +
        '  --docx <path>        Path to input DOCX manuscript (generates synthetic DOCX if omitted)\n' +
        '  --story <id>         Target InDesign Story ID (default: "401" or first spread story)\n' +
        '  --output-dir <path>  Output directory for publication artifacts\n' +
        '  --run-id <id>        Unique publication run identifier\n' +
        '  --preset <name>      PDF export preset (default: "[High Quality Print]")\n' +
        '  --approval <path>    Pre-existing signed approval JSON (required)\n' +
        '  --help, -h           Show this help message\n',
    );
    return { runDir: '', receipt: null as any, manifestPath: '' };
  }

  const workspaceRoot = options?.workspaceRoot ?? process.cwd();
  const runId = args.runId ?? `publish-${Date.now().toString(16)}`;
  const runDir = await ensureSafePublishingDirectory(workspaceRoot, args.outputDir, runId);

  let docxPath = args.docxPath;
  if (!docxPath) {
    // Generate synthetic DOCX fixture in the runDir
    const syntheticBuffer = await buildSyntheticDocxBuffer('simple-article');
    docxPath = path.join(runDir, 'synthetic-article.docx');
    await writeFile(docxPath, syntheticBuffer);
  }

  const targetStoryId = args.targetStoryId ?? 'auto';
  const approval = options?.approval ?? (args.approvalPath
    ? JSON.parse(await readFile(args.approvalPath, 'utf8')) as NativePublishingApproval
    : undefined);
  if (!approval) throw new Error('ONAY_GEREKLI: pass a pre-existing signed approval with --approval <path>.');
  const approvedOperationId = approval.operationId;
  const semanticContext: SemanticDocumentContext = {
    fingerprint: 'fp-target-doc-live',
    activeStoryIds: new Set([targetStoryId]),
    orphanStoryIds: new Set(['uc29']),
    knownFrameIds: new Set(['501']),
    knownArchetypeIds: new Set(),
    approvedOperationIds: new Set(),
  };

  const receipt = await executeNativePublishingPipeline({
    jobId: `job-${runId}`,
    docxPath,
    targetStoryId,
    semanticContext,
    expectedVersion: 1,
    currentPlanVersion: 1,
    approvedOperationId,
    approval,
    options: {
      workspaceRoot,
      outputDir: runDir,
      runId,
      runner: options?.runner,
      pdfExportPreset: args.preset ?? '[High Quality Print]',
    },
  });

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
  await runNativePublishingCli(process.argv.slice(2));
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
