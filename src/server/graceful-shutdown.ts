import type { ProjectWriterLease } from './writer-authority.ts';

interface ShutdownListener {
  readonly listening: boolean;
  close(callback: (error?: Error) => void): unknown;
}

export interface GracefulShutdownOptions {
  readonly beforeLeaseRelease?: () => Promise<void>;
}

async function closeListener(listener: ShutdownListener): Promise<void> {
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
}

async function captureAsyncError(fn?: () => Promise<void>): Promise<unknown> {
  if (!fn) return undefined;
  try {
    await fn();
    return undefined;
  } catch (error) {
    return error;
  }
}

/** Stop request admission and keep the process alive until admitted writer work
 * has drained and the physical lease has been released. A stalled operation
 * intentionally keeps the lock and process alive rather than leaving a stale
 * lock by terminating underneath its finalizer. */
export async function closeServerAndDrainWriter(
  listener: ShutdownListener,
  spa: { close: () => Promise<void> },
  lease: ProjectWriterLease,
  options: GracefulShutdownOptions = {},
): Promise<{ spaError?: unknown; cleanupError?: unknown }> {
  await closeListener(listener);
  const spaError = await captureAsyncError(() => spa.close());
  const cleanupError = await captureAsyncError(options.beforeLeaseRelease);

  // No timeout here: a timeout followed by process termination would strand
  // the exclusive lock while an admitted operation still owns its finalizer.
  try {
    await lease.release();
  } catch (error) {
    throw new ServerShutdownPhaseError('writer-drain', error);
  }
  return {
    ...(spaError !== undefined ? { spaError } : {}),
    ...(cleanupError !== undefined ? { cleanupError } : {}),
  };
}

export class ServerShutdownPhaseError extends Error {
  constructor(readonly phase: 'listener-close' | 'writer-drain', cause: unknown) {
    super(`FOLIOWEAVE_SHUTDOWN_${phase.toUpperCase().replace('-', '_')}_FAILED`, { cause });
    this.name = 'ServerShutdownPhaseError';
  }
}

export interface ServerShutdownHandlerOptions {
  readonly drain: () => Promise<{ spaError?: unknown; cleanupError?: unknown }>;
  readonly onExit: () => void;
  readonly stopLocalQueue?: () => void;
  readonly removeAnnouncement?: () => Promise<void> | void;
}

function reportShutdownError(error: unknown): void {
  const phase = error instanceof ServerShutdownPhaseError ? error.phase : 'shutdown';
  console.error(
    `FolioWeave shutdown failed during ${phase}; process termination was withheld and writer authority was not confirmed released.`,
    error,
  );
}

function completeShutdown(
  signal: NodeJS.Signals,
  spaError: unknown,
  detachSignals: () => void,
): void {
  if (spaError !== undefined) {
    console.error('FolioWeave SPA shutdown reported an error after the writer lease drained.', spaError);
  }
  detachSignals();
  process.kill(process.pid, signal);
}

export function registerServerShutdownHandlers(options: ServerShutdownHandlerOptions): void {
  let shutdownStarted = false;
  const handleSignal = () => shutdown('SIGTERM');
  const handleInterrupt = () => shutdown('SIGINT');
  const detachSignals = () => {
    process.removeListener('SIGTERM', handleSignal);
    process.removeListener('SIGINT', handleInterrupt);
  };
  const shutdown = (signal: NodeJS.Signals) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    options.stopLocalQueue?.();
    const shutdownKeepAlive = setInterval(() => {
      console.warn('FolioWeave shutdown is still waiting for listener close or admitted writer work; the writer lease remains held.');
    }, 30_000);
    void Promise.resolve(options.removeAnnouncement?.())
      .catch(() => undefined)
      .then(() => options.drain())
      .then(({ spaError }) => {
        clearInterval(shutdownKeepAlive);
        completeShutdown(signal, spaError, detachSignals);
      }, reportShutdownError);
  };
  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleInterrupt);
  process.once('exit', options.onExit);
}
