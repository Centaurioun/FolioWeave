/**
 * Explicit local operator action only. This may contact InDesign and release
 * the exact host lock after reconciliation. Never invoke without separate
 * authorization for that native recovery. No automatic retry is performed.
 * A failed or interrupted attempt may leave a durable in-progress marker.
 */
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { DurableRecoveryStore } from '../../packages/native-bridge/src/recovery-engine.js';
import { createOsascriptAppleEventRunner } from '../../packages/native-bridge/src/appleevent-runner.js';
import { loadNativeApprovalKey } from '../../src/server/native-approval-key.js';
import { openExecutionAuthority } from '../../src/server/execution-authority-store.js';
import { createCoordinatedRecoveryReceipts } from '../../src/server/coordinated-recovery-verifier.js';
import { COORDINATED_HOST_LOCK_PATH, recoveryBindingDigest, type RecoveryBinding } from '../../src/server/execution-authority-reconciliation.js';
import { postCoordinatorRequest, readCoordinatorCookie, validateCoordinatorOrigin } from './execution-coordinator-client.js';
import { reconcileCoordinatedExecution } from './reconcile-coordinated-execution.js';

const bindingSchema = z.strictObject({
  generation: z.string().min(1), runId: z.string().min(1), actorId: z.string().min(1),
  admissionId: z.string().min(1), reservationId: z.string().min(1),
  scopeDigest: z.string().regex(/^[a-f0-9]{64}$/), jobId: z.string().min(1),
  hostLockId: z.string().min(1), runDir: z.string().min(1), lockPath: z.literal(COORDINATED_HOST_LOCK_PATH),
});

export async function runCoordinatedRecovery(args: string[]): Promise<unknown> {
  if (args.length !== 9 || args[0] !== '--origin' || args[2] !== '--session-file' ||
      args[4] !== '--run-id' || args[6] !== '--reservation-id' ||
      args[8] !== '--confirm-native-reconciliation') {
    throw new Error('Explicit native reconciliation confirmation and exact identifiers are required.');
  }
  const [, origin, , sessionFile, , runId, , reservationId] = args;
  validateCoordinatorOrigin(origin!);
  const cookie = await readCoordinatorCookie(sessionFile!);
  const fetchBinding = async (): Promise<RecoveryBinding> => bindingSchema.parse(
    await postCoordinatorRequest(origin!, 'recovery-binding', cookie, { runId: runId!, reservationId: reservationId! }),
  );
  const binding = await fetchBinding();
  const dataRoot = path.resolve(process.env.FOLIOWEAVE_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'folioweave'));
  const root = path.join(dataRoot, 'execution-authority-v1');
  const key = await loadNativeApprovalKey({ dataRoot });
  if (!key) throw new Error('Existing approval key is required.');
  const receipts = createCoordinatedRecoveryReceipts({ directory: path.join(root, 'recovery-receipts'), key: Buffer.from(key, 'utf8') });
  const authority = openExecutionAuthority({ dataRoot: root, recoveryVerifier: receipts.verifier });
  try {
    const localBinding = authority.getRecoveryBinding({ runId: runId!, actorId: binding.actorId, reservationId: reservationId! });
    if (recoveryBindingDigest(localBinding) !== recoveryBindingDigest(binding)) throw new Error('Authority identity mismatch.');
    return await reconcileCoordinatedExecution({
      binding, authority, receipts, recoveryStore: new DurableRecoveryStore(root),
      runner: createOsascriptAppleEventRunner(),
      authorizeOperator: async expected => {
        const current = await fetchBinding();
        return recoveryBindingDigest(current) === recoveryBindingDigest(expected)
          ? { operatorId: current.actorId, bindingDigest: recoveryBindingDigest(current) } : null;
      },
    });
  } finally { authority.close(); }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const result = await runCoordinatedRecovery(process.argv.slice(2));
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch {
    process.stderr.write('Coordinated recovery refused or remains uncertain. Inspect durable evidence before any further action.\n');
    process.exitCode = 1;
  }
}
