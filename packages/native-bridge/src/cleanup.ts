import { lstat, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { AppleEventScriptRunner } from './appleevent-runner.ts';

export interface SafeCloseTargetDocumentOptions {
  readonly runDir: string;
  readonly runner: AppleEventScriptRunner;
  readonly expectedNativeDocumentId: number;
  readonly expectedPath?: string | null;
  readonly allowUnsaved?: boolean;
  readonly stepName?: string;
  readonly timeoutMs?: number;
}

export interface SafeCloseReceipt {
  readonly ok: true;
  readonly closedDocumentId: string | null;
  readonly remainingDocumentCount: number;
}

export class SafeCloseError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'SafeCloseError';
    this.code = code;
  }
}

/**
 * Safely closes an explicitly targeted document in Adobe InDesign without saving (SaveOptions.NO).
 * 
 * Invariants:
 * 1. Must target document by exact ID and path.
 * 2. Never closes unrelated user documents.
 * 3. Never kills or restarts the InDesign process.
 */
export async function safeCloseTargetDocument(
  options: SafeCloseTargetDocumentOptions,
): Promise<SafeCloseReceipt> {
  const params: Record<string, unknown> = {
    operation: 'close-target-document',
    expectedNativeDocumentId: options.expectedNativeDocumentId,
  };
  if (options.expectedPath !== undefined) {
    params.expectedPath = options.expectedPath;
  }
  if (options.allowUnsaved !== undefined) {
    params.allowUnsaved = Boolean(options.allowUnsaved);
  }

  const dispatch = await options.runner({
    runDir: options.runDir,
    stepName: options.stepName ?? 'safe-close-target-document',
    params,
    timeoutMs: options.timeoutMs ?? 10_000,
  });

  const parsed = dispatch.parsedResult;
  if (!parsed || !parsed.ok) {
    throw new SafeCloseError(
      'CLOSE_TARGET_FAILED',
      `Failed to safely close target document (id: ${options.expectedNativeDocumentId}): ${String(parsed?.error ?? 'no response')}`,
    );
  }

  return {
    ok: true,
    closedDocumentId: parsed.closedDocumentId ? String(parsed.closedDocumentId) : null,
    remainingDocumentCount: Number(parsed.remainingDocumentCount ?? 0),
  };
}

/**
 * Safely deletes disposable derivative files from the file system.
 * Enforces directory containment within runDir to avoid deleting source or template files.
 */
export async function safeCleanupDerivativeFiles(
  runDir: string,
  filesToDelete: readonly string[],
  protectedSourceFiles: readonly string[] = [],
): Promise<{ readonly deleted: readonly string[]; readonly skipped: readonly string[] }> {
  const resolvedRunDir = path.resolve(runDir);
  const protectedSet = new Set(protectedSourceFiles.map((f) => path.resolve(f)));
  const deleted: string[] = [];
  const skipped: string[] = [];

  for (const candidate of filesToDelete) {
    const resolvedPath = path.resolve(candidate);

    // Guard: Must be inside runDir
    const rel = path.relative(resolvedRunDir, resolvedPath);
    const isContained = !rel.startsWith('..') && !path.isAbsolute(rel);
    if (!isContained) {
      skipped.push(candidate);
      continue;
    }

    // Guard: Must not be in protected sources
    if (protectedSet.has(resolvedPath)) {
      skipped.push(candidate);
      continue;
    }

    // Guard: Regular file only (no symlink)
    const st = await lstat(resolvedPath).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      skipped.push(candidate);
      continue;
    }

    try {
      await unlink(resolvedPath);
      deleted.push(candidate);
    } catch {
      skipped.push(candidate);
    }
  }

  return { deleted, skipped };
}
