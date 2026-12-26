import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, open, type FileHandle } from 'node:fs/promises';

export const DEFAULT_BACKUP_CONCURRENCY = 4;
export const MAX_BACKUP_CONCURRENCY = 64;
export const DEFAULT_BACKUP_CHUNK_BYTES = 64 * 1024;
export const DEFAULT_MAX_IN_FLIGHT_BYTES = 4 * 1024 * 1024;

export interface BackupStreamPipelineOptions {
  concurrency?: number;
  maxInFlightBytes?: number;
  chunkBytes?: number;
  onWorkerStart?: (activeWorkers: number) => void;
  onBudgetChange?: (inFlightBytes: number, activeWorkers: number) => void;
}

export interface ResolvedBackupStreamPipelineConfig {
  concurrency: number;
  maxInFlightBytes: number;
  chunkBytes: number;
  onWorkerStart?: (activeWorkers: number) => void;
  onBudgetChange?: (inFlightBytes: number, activeWorkers: number) => void;
}

export interface StreamedFileHashResult {
  sizeBytes: number;
  sha256: string;
}

export interface StreamedFileIdentityResult extends StreamedFileHashResult {
  dev: number;
  ino: number;
}

export interface BackupStreamWorkerContext {
  readonly budget: InFlightMemoryBudget;
  readonly chunkBytes: number;
  readonly signal: AbortSignal;
}

export interface BackupStreamPipelineStats {
  peakActiveWorkers: number;
  peakInFlightBytes: number;
}

interface BudgetWaiter {
  readonly bytes: number;
  readonly resolve: (release: () => void) => void;
  readonly reject: (error: unknown) => void;
  readonly cleanup?: () => void;
}

function ownedByCurrentUser(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

function createAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'Backup pipeline aborted');
}

function checkedPositiveInt(value: number, min: number, max: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${label} limit`);
  }
  return value;
}

export function resolveBackupPipelineConfig(
  options: BackupStreamPipelineOptions = {},
): ResolvedBackupStreamPipelineConfig {
  const concurrency = checkedPositiveInt(
    options.concurrency ?? DEFAULT_BACKUP_CONCURRENCY,
    1,
    MAX_BACKUP_CONCURRENCY,
    'concurrency',
  );
  const chunkBytes = checkedPositiveInt(
    options.chunkBytes ?? DEFAULT_BACKUP_CHUNK_BYTES,
    1,
    DEFAULT_MAX_IN_FLIGHT_BYTES,
    'chunkBytes',
  );
  const maxInFlightBytes = checkedPositiveInt(
    options.maxInFlightBytes ?? DEFAULT_MAX_IN_FLIGHT_BYTES,
    chunkBytes,
    256 * 1024 * 1024,
    'maxInFlightBytes',
  );
  return {
    concurrency,
    maxInFlightBytes,
    chunkBytes,
    onWorkerStart: options.onWorkerStart,
    onBudgetChange: options.onBudgetChange,
  };
}

/**
 * Enforces an explicit byte ceiling across all concurrently allocated chunk buffers.
 */
export class InFlightMemoryBudget {
  readonly maxBytes: number;
  private currentBytes = 0;
  private peakBytes = 0;
  private readonly waiters: BudgetWaiter[] = [];
  private readonly onChange?: (inFlightBytes: number) => void;

  constructor(maxBytes: number, onChange?: (inFlightBytes: number) => void) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new Error('Invalid maxInFlightBytes limit');
    }
    this.maxBytes = maxBytes;
    this.onChange = onChange;
  }

  get inFlightBytes(): number {
    return this.currentBytes;
  }

  get peakInFlightBytes(): number {
    return this.peakBytes;
  }

  async acquire(bytes: number, signal?: AbortSignal): Promise<() => void> {
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > this.maxBytes) {
      throw new Error(`Requested chunk buffer (${bytes} bytes) exceeds in-flight memory budget (${this.maxBytes} bytes)`);
    }
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    if (this.waiters.length === 0 && this.currentBytes + bytes <= this.maxBytes) {
      return this.grant(bytes);
    }

    return new Promise<() => void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(createAbortError(signal!));
      };
      const waiter: BudgetWaiter = {
        bytes,
        resolve,
        reject,
        cleanup: signal ? () => signal.removeEventListener('abort', onAbort) : undefined,
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  private grant(bytes: number): () => void {
    this.currentBytes += bytes;
    if (this.currentBytes > this.peakBytes) {
      this.peakBytes = this.currentBytes;
    }
    this.onChange?.(this.currentBytes);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.currentBytes -= bytes;
      this.onChange?.(this.currentBytes);
      this.drainWaiters();
    };
  }

  private drainWaiters(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters[0]!;
      if (this.currentBytes + next.bytes > this.maxBytes) break;
      this.waiters.shift();
      next.cleanup?.();
      const release = this.grant(next.bytes);
      next.resolve(release);
    }
  }
}

/**
 * Executes a bounded-concurrency worker pool with an explicit in-flight memory budget.
 * On the first worker error, pending tasks are cancelled via AbortSignal and all active
 * workers are awaited to settlement before rethrowing so open file descriptors are closed.
 */
export async function runBackupStreamPipeline<T, R>(
  items: readonly T[],
  options: BackupStreamPipelineOptions | undefined,
  worker: (item: T, context: BackupStreamWorkerContext) => Promise<R>,
): Promise<{ results: R[]; stats: BackupStreamPipelineStats }> {
  const config = resolveBackupPipelineConfig(options);
  if (items.length === 0) {
    return {
      results: [],
      stats: { peakActiveWorkers: 0, peakInFlightBytes: 0 },
    };
  }

  let activeWorkers = 0;
  let peakActiveWorkers = 0;
  const budget = new InFlightMemoryBudget(config.maxInFlightBytes, (inFlightBytes) => {
    config.onBudgetChange?.(inFlightBytes, activeWorkers);
  });
  const controller = new AbortController();
  const context: BackupStreamWorkerContext = {
    budget,
    chunkBytes: config.chunkBytes,
    signal: controller.signal,
  };

  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let firstError: unknown = undefined;
  let hasError = false;

  const workerCount = Math.min(config.concurrency, items.length);
  const runWorker = async (): Promise<void> => {
    while (true) {
      if (controller.signal.aborted) return;
      const index = nextIndex++;
      if (index >= items.length) return;
      activeWorkers += 1;
      if (activeWorkers > peakActiveWorkers) peakActiveWorkers = activeWorkers;
      config.onWorkerStart?.(activeWorkers);
      try {
        results[index] = await worker(items[index]!, context);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
          controller.abort(error);
        }
        return;
      } finally {
        activeWorkers -= 1;
      }
    }
  };

  const workers: Promise<void>[] = [];
  for (let i = 0; i < workerCount; i += 1) {
    workers.push(runWorker());
  }

  // Always wait for all active workers to finish closing their file handles.
  await Promise.allSettled(workers);

  if (hasError) {
    throw firstError;
  }

  return {
    results,
    stats: {
      peakActiveWorkers,
      peakInFlightBytes: budget.peakInFlightBytes,
    },
  };
}

/**
 * Stream-hashes a private regular file using a fixed-size chunk buffer bounded by
 * the pipeline's in-flight memory budget while enforcing O_NOFOLLOW, lstat/fstat
 * dev/inode/nlink/UID, and 0600-compatible private mode checks.
 */
export async function streamHashPrivateFile(
  filePath: string,
  maxBytes: number,
  label: string,
  context: BackupStreamWorkerContext,
): Promise<StreamedFileHashResult> {
  if (context.signal.aborted) throw createAbortError(context.signal);
  const before = await lstat(filePath);
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1 ||
    (before.mode & 0o077) !== 0 ||
    !ownedByCurrentUser(before.uid) ||
    before.size > maxBytes
  ) {
    throw new Error(`${label} is unsafe or exceeds the supported size limit`);
  }
  if (context.signal.aborted) throw createAbortError(context.signal);

  const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let releaseBudget: (() => void) | undefined;
  try {
    const after = await handle.stat();
    if (
      !after.isFile() ||
      after.nlink !== 1 ||
      (after.mode & 0o077) !== 0 ||
      !ownedByCurrentUser(after.uid) ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      after.size > maxBytes
    ) {
      throw new Error(`${label} changed while being read`);
    }

    releaseBudget = await context.budget.acquire(context.chunkBytes, context.signal);
    const chunk = Buffer.allocUnsafe(context.chunkBytes);
    const hasher = createHash('sha256');
    let totalRead = 0;

    while (true) {
      if (context.signal.aborted) throw createAbortError(context.signal);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
      if (totalRead > maxBytes) {
        throw new Error(`${label} exceeds the supported size limit`);
      }
      hasher.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }

    if (totalRead !== after.size) {
      throw new Error(`${label} changed while being read`);
    }

    return {
      sizeBytes: totalRead,
      sha256: hasher.digest('hex'),
    };
  } finally {
    releaseBudget?.();
    await handle.close();
  }
}

/**
 * Stream-copies and hashes a private regular file to a new destination using a
 * fixed-size chunk buffer bounded by the pipeline's in-flight memory budget,
 * returning the verified destination `(dev, ino)` identity along with `{ sizeBytes, sha256 }`.
 * Preserves O_NOFOLLOW, O_CREAT | O_EXCL, 0600 permissions, fsync durability,
 * and lstat/fstat dev/inode/nlink/UID checks on both source and destination.
 */
export async function streamCopyAndHashPrivateFileWithIdentity(
  sourcePath: string,
  destinationPath: string,
  maxBytes: number,
  label: string,
  context: BackupStreamWorkerContext,
): Promise<StreamedFileIdentityResult> {
  if (context.signal.aborted) throw createAbortError(context.signal);
  const before = await lstat(sourcePath);
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1 ||
    (before.mode & 0o077) !== 0 ||
    !ownedByCurrentUser(before.uid) ||
    before.size > maxBytes
  ) {
    throw new Error(`${label} is unsafe or exceeds the supported size limit`);
  }
  if (context.signal.aborted) throw createAbortError(context.signal);

  const src = await open(sourcePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let dst: FileHandle | undefined;
  let releaseBudget: (() => void) | undefined;
  try {
    const after = await src.stat();
    if (
      !after.isFile() ||
      after.nlink !== 1 ||
      (after.mode & 0o077) !== 0 ||
      !ownedByCurrentUser(after.uid) ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      after.size > maxBytes
    ) {
      throw new Error(`${label} changed while being read`);
    }
    if (context.signal.aborted) throw createAbortError(context.signal);

    dst = await open(
      destinationPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );

    releaseBudget = await context.budget.acquire(context.chunkBytes, context.signal);
    const chunk = Buffer.allocUnsafe(context.chunkBytes);
    const hasher = createHash('sha256');
    let totalBytes = 0;

    while (true) {
      if (context.signal.aborted) throw createAbortError(context.signal);
      const { bytesRead } = await src.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw new Error(`${label} exceeds the supported size limit`);
      }
      const slice = bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead);
      hasher.update(slice);
      let written = 0;
      while (written < slice.length) {
        if (context.signal.aborted) throw createAbortError(context.signal);
        const res = await dst.write(slice, written, slice.length - written);
        if (res.bytesWritten <= 0) {
          throw new Error(`Failed to write backup payload: ${label}`);
        }
        written += res.bytesWritten;
      }
    }

    if (totalBytes !== after.size) {
      throw new Error(`${label} changed while being read`);
    }

    const finalSrcStat = await lstat(sourcePath);
    if (
      !finalSrcStat.isFile() ||
      finalSrcStat.isSymbolicLink() ||
      finalSrcStat.nlink !== 1 ||
      (finalSrcStat.mode & 0o077) !== 0 ||
      !ownedByCurrentUser(finalSrcStat.uid) ||
      finalSrcStat.dev !== after.dev ||
      finalSrcStat.ino !== after.ino ||
      finalSrcStat.size !== totalBytes
    ) {
      throw new Error(`${label} changed while being read`);
    }

    await dst.sync();
    const dstFdStat = await dst.stat();
    if (!dstFdStat.isFile() || dstFdStat.nlink !== 1 || dstFdStat.size !== totalBytes) {
      throw new Error(`${label} changed while being written`);
    }
    await dst.close();
    dst = undefined;
    await chmod(destinationPath, 0o600);
    const finalDstStat = await lstat(destinationPath);
    if (
      !finalDstStat.isFile() ||
      finalDstStat.isSymbolicLink() ||
      finalDstStat.nlink !== 1 ||
      (finalDstStat.mode & 0o077) !== 0 ||
      !ownedByCurrentUser(finalDstStat.uid) ||
      finalDstStat.dev !== dstFdStat.dev ||
      finalDstStat.ino !== dstFdStat.ino ||
      finalDstStat.size !== totalBytes
    ) {
      throw new Error(`${label} changed while being written`);
    }

    return {
      sizeBytes: totalBytes,
      sha256: hasher.digest('hex'),
      dev: dstFdStat.dev,
      ino: dstFdStat.ino,
    };
  } finally {
    releaseBudget?.();
    const closeErrors: unknown[] = [];
    if (dst) {
      try {
        await dst.close();
      } catch (error) {
        closeErrors.push(error);
      }
    }
    try {
      await src.close();
    } catch (error) {
      closeErrors.push(error);
    }
    // Never mask a primary copy/hash error; if none occurred, close failures should still be ignored only if harmless.
    void closeErrors;
  }
}

/**
 * Stream-copies and hashes a private regular file to a new destination using a
 * fixed-size chunk buffer bounded by the pipeline's in-flight memory budget.
 * Preserves O_NOFOLLOW, O_CREAT | O_EXCL, 0600 permissions, fsync durability,
 * and lstat/fstat dev/inode/nlink/UID checks.
 */
export async function streamCopyAndHashPrivateFile(
  sourcePath: string,
  destinationPath: string,
  maxBytes: number,
  label: string,
  context: BackupStreamWorkerContext,
): Promise<StreamedFileHashResult> {
  const { sizeBytes, sha256 } = await streamCopyAndHashPrivateFileWithIdentity(
    sourcePath,
    destinationPath,
    maxBytes,
    label,
    context,
  );
  return { sizeBytes, sha256 };
}
