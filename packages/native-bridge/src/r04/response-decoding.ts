import { chmod, readFile } from 'node:fs/promises';
import {
  MAX_IPC_RESULT_BYTES,
  RunnerSandboxError,
  type DecodedRunnerResponse,
  type FileDigestAndStat,
  type SubprocessRawOutcome,
} from './runner-types.ts';
import {
  sanitizeDiagnosticSnippet,
  verifyAndHashRegularFile,
} from './param-validation.ts';

export async function decodeRunnerIpcResponse(
  outcome: SubprocessRawOutcome,
  resultPath: string,
  heartbeatPath: string,
): Promise<DecodedRunnerResponse> {
  if (outcome.outputLimitError) {
    throw outcome.outputLimitError;
  }
  if (outcome.exitCode !== 0 || outcome.exitSignal !== null) {
    throw new RunnerSandboxError(
      'RUNNER_PROCESS_FAILED',
      `Runner exited abnormally (code=${String(outcome.exitCode)}, signal=${String(outcome.exitSignal)}).`,
      {
        exitCode: outcome.exitCode,
        exitSignal: outcome.exitSignal,
        stderrSnippet: sanitizeDiagnosticSnippet(outcome.stderrBytes.toString('utf8')),
      },
    );
  }

  const stdoutText = outcome.stdoutBytes.toString('utf8').trim();
  if (stdoutText.startsWith('ERR:')) {
    throw new RunnerSandboxError('RUNNER_PROCESS_FAILED', 'Host runtime reported an IPC error.');
  }

  await chmod(resultPath, 0o600).catch(() => undefined);
  await chmod(heartbeatPath, 0o600).catch(() => undefined);
  let resultStat: FileDigestAndStat;
  try {
    resultStat = await verifyAndHashRegularFile(resultPath);
  } catch (error) {
    throw new RunnerSandboxError(
      'RUNNER_PROCESS_FAILED',
      `Failed to verify IPC result file at ${resultPath}: ${error instanceof Error ? error.message : String(error)}`,
      {
        resultPath,
        ...(error instanceof RunnerSandboxError ? { causeCode: error.code } : {}),
      },
    );
  }
  if (resultStat.sizeBytes === 0 || resultStat.sizeBytes > MAX_IPC_RESULT_BYTES) {
    throw new RunnerSandboxError(
      'RUNNER_OUTPUT_LIMIT_EXCEEDED',
      `Invalid IPC result file size (${resultStat.sizeBytes} bytes) at ${resultPath}`,
    );
  }
  let resultJson: string;
  try {
    resultJson = await readFile(resultPath, 'utf8');
  } catch (error) {
    throw new RunnerSandboxError(
      'RUNNER_PROCESS_FAILED',
      `Failed to read IPC result file at ${resultPath}: ${error instanceof Error ? error.message : String(error)}`,
      { resultPath },
    );
  }
  let parsedResult: Record<string, any>;
  try {
    parsedResult = JSON.parse(resultJson) as Record<string, any>;
  } catch (error) {
    throw new RunnerSandboxError(
      'RUNNER_PROCESS_FAILED',
      `Malformed JSON in IPC result file at ${resultPath}: ${error instanceof Error ? error.message : String(error)}`,
      { resultPath },
    );
  }
  if (!parsedResult || typeof parsedResult !== 'object' || Array.isArray(parsedResult)) {
    throw new RunnerSandboxError('RUNNER_PROCESS_FAILED', 'IPC result file did not contain a JSON object.');
  }

  return {
    stdout: stdoutText,
    resultJson,
    parsedResult,
  };
}
