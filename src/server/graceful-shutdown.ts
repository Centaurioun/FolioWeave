import type { ProjectWriterLease } from './writer-authority.ts';

interface ShutdownListener {
  readonly listening: boolean;
  close(callback: (error?: Error) => void): unknown;
}

/** Stop request admission and keep the process alive until admitted writer work
 * has drained and the physical lease has been released. A stalled operation
 * intentionally keeps the lock and process alive rather than leaving a stale
 * lock by terminating underneath its finalizer. */
export async function closeServerAndDrainWriter(
  listener: ShutdownListener,
  spa: { close: () => Promise<void> },
  lease: ProjectWriterLease,
  options: { beforeWriterRelease?: () => Promise<void> } = {},
): Promise<{ spaError?: unknown; beforeReleaseError?: unknown }> {
  await new Promise<void>((resolve, reject) => {
    listener.close((error) => {
      if (!error) return resolve();
      // Node reports ERR_SERVER_NOT_RUNNING when close is requested after the
      // listener has already stopped. No new connection can be admitted then;
      // lease.release() below still waits for every admitted writer operation.
      if ((error as NodeJS.ErrnoException).code === 'ERR_SERVER_NOT_RUNNING' && !listener.listening) return resolve();
      reject(new ServerShutdownPhaseError('listener-close', error));
    });
  });

  let spaError: unknown;
  try {
    await spa.close();
  } catch (error) {
    spaError = error;
  }

  let beforeReleaseError: unknown;
  if (options.beforeWriterRelease) {
    try {
      await options.beforeWriterRelease();
    } catch (error) {
      beforeReleaseError = error;
    }
  }

  // No timeout here: a timeout followed by process termination would strand
  // the exclusive lock while an admitted operation still owns its finalizer.
  try {
    await lease.release();
  } catch (error) {
    throw new ServerShutdownPhaseError('writer-drain', error);
  }
  return {
    ...(spaError === undefined ? {} : { spaError }),
    ...(beforeReleaseError === undefined ? {} : { beforeReleaseError }),
  };
}

export class ServerShutdownPhaseError extends Error {
  constructor(readonly phase: 'listener-close' | 'writer-drain', cause: unknown) {
    super(`FOLIOWEAVE_SHUTDOWN_${phase.toUpperCase().replace('-', '_')}_FAILED`, { cause });
    this.name = 'ServerShutdownPhaseError';
  }
}
