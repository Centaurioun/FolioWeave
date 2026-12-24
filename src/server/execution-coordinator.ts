/**
 * Server-only orchestration for a trusted, locally configured worker. The caller
 * supplies identifiers only; actor identity must come from the authenticated
 * service. This module never performs native work itself.
 */
export type ExecutionOutcome = 'succeeded' | 'failed' | 'unknown';
export type DispatchHostBinding = { jobId: string; hostLockId: string; runDir: string };

type Awaitable<T> = T | Promise<T>;

export interface ExecutionAuthorityPort<Scope> {
  getRun(runId: string, actorId: string): Awaitable<{
    runId: string;
    actorId: string;
    scope: Scope;
    scopeDigest: string;
    state: unknown;
  }>;
  reserve(input: { runId: string; actorId: string; admissionId: string }): Awaitable<{ reservationId: string }>;
  /** Must commit synchronously, or throw. */
  beginDispatch(input: { runId: string; reservationId: string; hostBinding: DispatchHostBinding }): unknown;
  finish(input: { runId: string; reservationId: string; outcome: ExecutionOutcome }): Awaitable<unknown>;
}

export type FrozenScope<T> = T extends object ? { readonly [K in keyof T]: FrozenScope<T[K]> } : T;

export interface TrustedExecutionInput<Scope> {
  readonly runId: string;
  readonly actorId: string;
  readonly admissionId: string;
  readonly reservationId: string;
  readonly scope: FrozenScope<Scope>;
  readonly scopeDigest: string;
  /** Call once, synchronously, immediately before the first external dispatch. */
  readonly commitDispatchIntent: (hostBinding: DispatchHostBinding) => void;
}

/**
 * The worker must acquire the canonical host lease and revalidate immutable
 * source bytes and scope bindings before calling commitDispatchIntent. It must
 * dispatch only if that call returns normally, and hold the lease through the
 * external operation. A thrown error or uncertain result must never trigger a
 * retry. The worker is a trusted server dependency, never request data.
 */
export type TrustedExecutionWorker<Scope> = (input: TrustedExecutionInput<Scope>) => Awaitable<ExecutionOutcome>;

function freezeSnapshot<T>(value: T): FrozenScope<T> {
  const snapshot: T = structuredClone(value);
  const seen = new WeakSet<object>();
  function freeze(item: unknown): void {
    if (item === null || typeof item !== 'object' || seen.has(item)) return;
    // Authority scopes are JSON data. Reject mutable non-JSON containers.
    const prototype = Object.getPrototypeOf(item);
    if (!Array.isArray(item) && prototype !== Object.prototype && prototype !== null) {
      throw new Error('EXECUTION_SCOPE_NOT_JSON');
    }
    seen.add(item);
    for (const child of Object.values(item)) freeze(child);
    Object.freeze(item);
  }
  freeze(snapshot);
  return snapshot as FrozenScope<T>;
}

export class ExecutionCoordinator<Scope> {
  constructor(
    private readonly authority: ExecutionAuthorityPort<Scope>,
    private readonly worker: TrustedExecutionWorker<Scope>,
  ) {}

  async execute(input: { runId: string; actorId: string; admissionId: string }): Promise<{
    runId: string;
    reservationId: string;
    outcome: ExecutionOutcome;
  }> {
    const { runId, actorId, admissionId } = input;
    const run = await this.authority.getRun(runId, actorId);
    if (run.runId !== runId || run.actorId !== actorId) throw new Error('EXECUTION_RUN_IDENTITY_MISMATCH');
    const scope = freezeSnapshot(run.scope);
    const scopeDigest = run.scopeDigest;
    const { reservationId } = await this.authority.reserve({ runId, actorId, admissionId });
    let committed = false;
    let attempted = false;
    let invalid = false;
    let closed = false;
    const commitDispatchIntent = (hostBinding: DispatchHostBinding): void => {
      if (closed || attempted) {
        invalid = true;
        throw new Error('EXECUTION_DISPATCH_INTENT_ALREADY_USED');
      }
      attempted = true;
      try {
        const result = this.authority.beginDispatch({ runId, reservationId, hostBinding });
        if (result && typeof (result as { then?: unknown }).then === 'function') {
          throw new Error('EXECUTION_DISPATCH_INTENT_MUST_BE_SYNCHRONOUS');
        }
        committed = true;
      } catch (error) {
        invalid = true;
        // A failed commit may be uncertain. Leave recovery to authority reads.
        throw error;
      }
    };

    let outcome: ExecutionOutcome;
    try {
      outcome = await this.worker(Object.freeze({
        runId, actorId, admissionId, reservationId, scope, scopeDigest, commitDispatchIntent,
      }));
      if (invalid || !committed) throw new Error('EXECUTION_DISPATCH_INTENT_REQUIRED');
      if (outcome !== 'succeeded' && outcome !== 'failed' && outcome !== 'unknown') {
        throw new Error('EXECUTION_OUTCOME_INVALID');
      }
    } catch (error) {
      closed = true;
      if (committed) {
        try {
          await this.authority.finish({ runId, reservationId, outcome: 'unknown' });
        } catch (finishError) {
          throw new AggregateError([error, finishError], 'EXECUTION_OUTCOME_REQUIRES_RECOVERY');
        }
      }
      // Before intent, preserve the reservation for explicit recovery.
      throw error;
    } finally {
      closed = true;
    }
    // If recording the outcome fails, do not repeat the worker or the write.
    await this.authority.finish({ runId, reservationId, outcome });
    return { runId, reservationId, outcome };
  }
}
