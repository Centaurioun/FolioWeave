import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  acquireDurableHostLock,
  COORDINATED_HOST_LOCK_PATH,
  DurableHostLockHandle,
  type DurableHostLockOptions,
  type HostLockPayload,
  isProcessRunning,
  withDurableHostLock,
  HostLockConflictError,
  HostLockStateError,
  type ReservationState,
} from './durable-host-lock.ts';

export {
  acquireDurableHostLock,
  COORDINATED_HOST_LOCK_PATH,
  DurableHostLockHandle,
  type DurableHostLockOptions,
  type HostLockPayload,
  isProcessRunning,
  withDurableHostLock,
  HostLockConflictError,
  HostLockStateError,
  type ReservationState,
};

export interface LockStatus {
  readonly locked: boolean;
  readonly payload?: HostLockPayload;
  readonly isStale?: boolean;
  readonly pidAlive?: boolean;
  readonly barrierActive?: boolean;
}

export class NativeHostLock {
  private readonly options: DurableHostLockOptions;

  constructor(options: DurableHostLockOptions) {
    if (
      !options ||
      typeof options.lockFilePath !== 'string' ||
      options.lockFilePath.length === 0 ||
      /[\u0000-\u001f\u007f]/.test(options.lockFilePath) ||
      !path.isAbsolute(options.lockFilePath)
    ) {
      throw new HostLockStateError('Invalid lockFilePath: explicit absolute lockFilePath is required.');
    }
    this.options = options;
  }

  async acquire(jobId: string, timeoutMs = 0): Promise<DurableHostLockHandle> {
    const startTime = Date.now();
    let attempt = 0;
    while (true) {
      try {
        return await acquireDurableHostLock(jobId, this.options);
      } catch (err) {
        if (err instanceof HostLockConflictError && timeoutMs > 0) {
          const elapsed = Date.now() - startTime;
          if (elapsed < timeoutMs) {
            attempt += 1;
            const backoff = Math.min(100 * Math.pow(1.5, attempt), 1000);
            await new Promise((resolve) => setTimeout(resolve, backoff));
            continue;
          }
        }
        throw err;
      }
    }
  }

  async release(handle: DurableHostLockHandle, reason?: string): Promise<void> {
    await handle.release(reason);
  }

  async inspect(): Promise<LockStatus> {
    const lockFilePath = this.options.lockFilePath;

    const st = await lstat(lockFilePath).catch(() => null);
    if (!st) {
      return { locked: false };
    }

    try {
      const raw = await readFile(lockFilePath, 'utf8');
      const payload = JSON.parse(raw) as HostLockPayload;
      const pidAlive = isProcessRunning(payload.pid);
      const lastHeartbeatMs = Date.parse(payload.heartbeatAt);
      const elapsed = Number.isFinite(lastHeartbeatMs) ? Date.now() - lastHeartbeatMs : Infinity;
      const staleTimeoutMs = this.options.staleTimeoutMs ?? 60_000;
      const isStale = !pidAlive || elapsed > staleTimeoutMs;
      const barrierActive = payload.state === 'unknown-outcome' || payload.state === 'reconciliation-required' || Boolean(payload.barrier);

      return {
        locked: true,
        payload,
        isStale,
        pidAlive,
        barrierActive,
      };
    } catch {
      return {
        locked: true,
        isStale: true,
        barrierActive: true,
      };
    }
  }
}
