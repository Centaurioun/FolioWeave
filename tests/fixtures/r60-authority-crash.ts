import { DatabaseSync } from 'node:sqlite';
import { writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { openExecutionAuthority } from '../../src/server/execution-authority-store.js';
import { recoveryBindingDigest, preIntentBindingDigest } from '../../src/server/execution-authority-reconciliation.js';

export const testAuthorityOptions = {
  now: () => 1000,
  recoveryVerifier: {
    async verifyRecovery(binding: Parameters<typeof recoveryBindingDigest>[0]) {
      return { bindingDigest: recoveryBindingDigest(binding), outcome: 'failed' as const,
        reconciledAt: 1000, sealedProofDigest: 'a'.repeat(64) };
    },
    async verifyReleased(binding: Parameters<typeof recoveryBindingDigest>[0], proof: { sealedProofDigest: string }) {
      return { bindingDigest: recoveryBindingDigest(binding), sealedProofDigest: proof.sealedProofDigest,
        releasedAt: 1000, releaseReceiptDigest: 'b'.repeat(64) };
    },
  },
  preIntentVerifier: {
    async verifyPreIntentReleased(binding: Parameters<typeof preIntentBindingDigest>[0]) {
      return { bindingDigest: preIntentBindingDigest(binding), releaseReceiptDigest: 'c'.repeat(64) };
    },
  },
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const input = JSON.parse(process.argv[2]!) as {
    root: string; action: string; side: 'before' | 'after'; args: Record<string, any>;
  };
  const store = openExecutionAuthority({ dataRoot: input.root, ...testAuthorityOptions });
  const { args, action } = input;
  // Dispatch requires the same process to own the prebinding.
  if (action === 'beginDispatch') store.prepareHostLock(args as Parameters<typeof store.prepareHostLock>[0]);
  process.send?.({ type: 'ready' });
  process.once('message', async () => {
    const original = DatabaseSync.prototype.exec;
    let commits = 0;
    // Recovery completion first commits a read snapshot. Stop at its write commit.
    const target = action === 'completeRecovery' || action === 'completePreIntentRecovery' ? 2 : 1;
    DatabaseSync.prototype.exec = function (sql: string) {
      const boundary = sql === 'COMMIT' && ++commits === target;
      const halt = () => {
        writeSync(1, 'R60_COMMIT_BARRIER\n');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      };
      if (boundary && input.side === 'before') halt();
      const result = original.call(this, sql);
      if (boundary && input.side === 'after') halt();
      return result;
    };
    try {
      switch (action) {
        case 'successor': case 'issueApproval': store.issueApproval(args as Parameters<typeof store.issueApproval>[0]); break;
        case 'admit': case 'successorAdmit': store.admit(args as Parameters<typeof store.admit>[0]); break;
        case 'reserve': store.reserve(args as Parameters<typeof store.reserve>[0]); break;
        case 'prepareHostLock': store.prepareHostLock(args as Parameters<typeof store.prepareHostLock>[0]); break;
        case 'beginDispatch': store.beginDispatch(args as Parameters<typeof store.beginDispatch>[0]); break;
        case 'retire': store.retire(args as Parameters<typeof store.retire>[0]); break;
        case 'completeRecovery': await store.completeRecovery(args as Parameters<typeof store.completeRecovery>[0]); break;
        case 'completePreIntentRecovery': await store.completePreIntentRecovery(args as Parameters<typeof store.completePreIntentRecovery>[0]); break;
        default: throw new Error('unknown action');
      }
      throw new Error('commit barrier not reached');
    } catch (error) {
      process.send?.({ type: 'error', error: String(error) });
      store.close();
      process.disconnect?.();
    }
  });
}
