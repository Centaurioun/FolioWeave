import type { ProjectWriterLease } from './writer-authority.ts';

interface ShutdownListener {
  readonly listening: boolean;
  close(callback: (error?: Error) => void): unknown;
}

function closeListener(listener: ShutdownListener): Promise<void> {
  return new Promise<void>((resolve, reject) => {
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

async function runOptionalCloseHook(hook?: () => Promise<void>): Promise<unknown> {
  if (!hook) return undefined;
  try {
    await hook();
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
  options: { beforeWriterRelease?: () => Promise<void> } = {},
): Promise<{ spaError?: unknown; beforeReleaseError?: unknown }> {
  await closeListener(listener);
  const spaError = await runOptionalCloseHook(() => spa.close());
  const beforeReleaseError = await runOptionalCloseHook(options.beforeWriterRelease);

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

export interface RegisterGracefulShutdownOptions {
  listener: ShutdownListener & { once(event: 'close', listener: () => void): unknown };
  spa: { close: () => Promise<void> };
  lease: ProjectWriterLease;
  onShutdownStart?: () => void;
  removeAnnouncement?: () => Promise<void>;
  beforeWriterRelease?: () => Promise<void>;
  onSyncCleanup?: () => void;
  onCleanupTokenFile?: () => void;
  onBeforeReleaseError?: (error: unknown) => void;
}

function reportShutdownWarnings(
  spaError: unknown,
  beforeReleaseError: unknown,
  onBeforeReleaseError?: (error: unknown) => void,
): void {
  if (spaError !== undefined) {
    console.error('FolioWeave SPA shutdown reported an error after the writer lease drained.', spaError);
  }
  if (beforeReleaseError === undefined) return;
  if (onBeforeReleaseError) {
    onBeforeReleaseError(beforeReleaseError);
  } else {
    console.error('FolioWeave pre-release shutdown hook reported an error before writer release.', beforeReleaseError);
  }
}

function reportShutdownFailure(error: unknown): void {
  const phase = error instanceof ServerShutdownPhaseError ? error.phase : 'shutdown';
  console.error(
    `FolioWeave shutdown failed during ${phase}; process termination was withheld and writer authority was not confirmed released.`,
    error,
  );
}

async function runShutdownDrain(options: RegisterGracefulShutdownOptions) {
  await Promise.resolve(options.removeAnnouncement?.()).catch(() => undefined);
  const drainOptions = options.beforeWriterRelease ? { beforeWriterRelease: options.beforeWriterRelease } : {};
  return closeServerAndDrainWriter(options.listener, options.spa, options.lease, drainOptions);
}

export function registerGracefulShutdown(options: RegisterGracefulShutdownOptions): void {
  const { listener, lease, onShutdownStart, onSyncCleanup, onCleanupTokenFile, onBeforeReleaseError } = options;
  const cleanup = () => {
    onSyncCleanup?.();
    onCleanupTokenFile?.();
    lease.releaseSync();
  };
  let shutdownStarted = false;
  const handleSignal = () => shutdown('SIGTERM');
  const handleInterrupt = () => shutdown('SIGINT');
  const shutdown = (signal: NodeJS.Signals) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    onShutdownStart?.();
    const keepAlive = setInterval(() => {
      console.warn('FolioWeave shutdown is still waiting for listener close or admitted writer work; the writer lease remains held.');
    }, 30_000);
    void runShutdownDrain(options).then(({ spaError, beforeReleaseError }) => {
      clearInterval(keepAlive);
      onCleanupTokenFile?.();
      reportShutdownWarnings(spaError, beforeReleaseError, onBeforeReleaseError);
      process.removeListener('SIGTERM', handleSignal);
      process.removeListener('SIGINT', handleInterrupt);
      process.kill(process.pid, signal);
    }, (error) => {
      clearInterval(keepAlive);
      reportShutdownFailure(error);
    });
  };
  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleInterrupt);
  if (onCleanupTokenFile) listener.once('close', onCleanupTokenFile);
  process.once('exit', cleanup);
}
