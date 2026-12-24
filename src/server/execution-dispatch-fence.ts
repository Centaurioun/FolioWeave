import { createHash } from 'node:crypto';

/**
 * Snapshot application-owned JSON and byte digests before asynchronous
 * resolution. Recheck on the same JS turn as the synchronous intent commit.
 * This assumes one cooperative server process owns the repository. It cannot
 * fence another process, hostile same-UID filesystem writes, or mutation
 * during native execution. The reader must be synchronous and side-effect free.
 */
export function createExecutionDispatchFence(readSnapshot: () => unknown): () => void {
  const digest = (): string => {
    const snapshot = readSnapshot();
    if (snapshot && typeof (snapshot as { then?: unknown }).then === 'function') {
      throw new Error('EXECUTION_FRESHNESS_READER_MUST_BE_SYNCHRONOUS');
    }
    return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  };
  const expected = digest();
  return () => {
    if (digest() !== expected) throw new Error('EXECUTION_AUTHORITY_SCOPE_STALE');
  };
}
