import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeGoalATask02NativeExperiment } from '../../packages/native-bridge/src/appleevent-runner.ts';
import { COORDINATED_HOST_LOCK_PATH } from '../../packages/native-bridge/src/durable-host-lock.ts';

function parseArgs(argv: string[]): { outputDir?: string; runId?: string; help?: boolean } {
  const out: { outputDir?: string; runId?: string; help?: boolean } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      out.help = true;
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
    throw new Error(`Unknown option: ${arg}`);
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      'Run the Goal A Task 02 native InDesign synthetic fixture creation & inspection workflow.\n' +
        'Usage: npm run goal-a:inspect-native [-- --output-dir .local/artifacts/goal-a/task-02/<fresh-run>]\n',
    );
    return;
  }

  const result = await executeGoalATask02NativeExperiment({
    lockFilePath: COORDINATED_HOST_LOCK_PATH,
    ...(args.outputDir ? { outputDir: args.outputDir } : {}),
    ...(args.runId ? { runId: args.runId } : {}),
  });

  process.stdout.write(
    `${JSON.stringify(
      {
        status: 'goal-a-task-02-native-verified',
        runId: result.runId,
        outputDir: result.outputDir,
        evidenceReportPath: result.evidenceReportPath,
        savedInddPath: result.savedInddPath,
        rawPanelReportPath: result.rawPanelReportPath,
        normalizedEnvelopePath: result.normalizedEnvelopePath,
        host: result.host,
        artifacts: result.artifacts,
        nativeIds: result.nativeIds,
        timingsMs: result.timingsMs,
        validation: result.validation,
      },
      null,
      2,
    )}\n`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
