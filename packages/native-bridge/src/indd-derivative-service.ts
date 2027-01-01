import type { guardStagedLinks, StagedLinkRepairs } from './staged-link-guard.ts';
import path from 'node:path';
import {
  verifyAndHashRegularFile,
  type AppleEventScriptRunner,
  type FileDigestAndStat,
} from './appleevent-runner.ts';
import { safeCloseTargetDocument } from './cleanup.ts';

export interface InddDerivativeRequest {
  readonly runDir: string;
  readonly targetDocument: {
    readonly nativeDocumentId: number;
    readonly filePath: string | null;
  };
  readonly allowUnsavedTarget?: boolean;
  readonly destinationInddPath: string;
  readonly allowedFolder: string;
  readonly sourceFilesToProtect?: readonly string[];
  readonly runner: AppleEventScriptRunner;
  readonly timeoutMs?: number;
  readonly verifyReopen?: boolean;
  readonly stagedLinks?: Awaited<ReturnType<typeof guardStagedLinks>>;
}

export interface InddDerivativeReceipt {
  readonly ok: true;
  readonly derivativeInddPath: string;
  readonly derivativeSha256: string;
  readonly derivativeSizeBytes: number;
  readonly derivativeInode: number;
  readonly derivativeDevice: number;
  readonly savedStateVerified: boolean;
  readonly sourceImmutabilityVerified: boolean;
  readonly reopenVerified: boolean;
  readonly linkRepairs?: StagedLinkRepairs;
  readonly reopenedNativeDocumentId?: number;
  readonly reopenedFilePath?: string;
  readonly durationMs: number;
  readonly capturedAt: string;
}

export class InddDerivativeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'InddDerivativeError';
    this.code = code;
  }
}

export async function produceEditableInddDerivative(
  request: InddDerivativeRequest,
): Promise<InddDerivativeReceipt> {
  // Guard: Never overwrite target document or protected source files in place
  const resolvedDest = path.resolve(request.destinationInddPath);
  if (request.targetDocument.filePath && resolvedDest === path.resolve(request.targetDocument.filePath)) {
    throw new InddDerivativeError(
      'KAYNAK_UZERINE_YAZILAMAZ',
      `Destination INDD path (${resolvedDest}) matches source document path. Overwriting source template in-place is forbidden.`,
    );
  }
  if (request.sourceFilesToProtect?.some((src) => path.resolve(src) === resolvedDest)) {
    throw new InddDerivativeError(
      'KAYNAK_UZERINE_YAZILAMAZ',
      `Destination INDD path (${resolvedDest}) matches a protected source file. Overwriting source files is forbidden.`,
    );
  }

  // 1. Pre-operation SHA-256 byte hashing of all protected source files
  const sourceDigestsBefore = new Map<string, FileDigestAndStat>();
  if (request.sourceFilesToProtect) {
    for (const src of request.sourceFilesToProtect) {
      const digest = await verifyAndHashRegularFile(src);
      sourceDigestsBefore.set(digest.canonicalPath, digest);
    }
  }

  if (request.stagedLinks) {
    if (!request.verifyReopen || request.stagedLinks.runDir !== request.runDir ||
        path.dirname(resolvedDest) !== request.runDir) throw new Error('IMAGE_HOST_SCOPE_CHANGED');
    await request.stagedLinks.verify();
  }
  // 2. Dispatch save-indd-derivative to InDesign DOM
  const saveDispatch = await request.runner({
    runDir: request.runDir,
    stepName: 'save-indd-derivative',
    params: {
      operation: 'save-indd-derivative',
      expectedNativeDocumentId: request.targetDocument.nativeDocumentId,
      expectedPath: request.targetDocument.filePath,
      destinationPath: request.destinationInddPath,
      allowedFolder: request.allowedFolder,
      allowUnsaved: Boolean(request.allowUnsavedTarget),
    },
    timeoutMs: request.timeoutMs ?? 15_000,
  });

  const saveResult = saveDispatch.parsedResult;
  if (!saveResult || !saveResult.ok) {
    throw new InddDerivativeError(
      'INDD_SAVE_FAILED',
      String(saveResult?.error ?? 'Failed to save INDD derivative in InDesign host'),
    );
  }

  if (saveResult.saved !== true || saveResult.modified !== false) {
    throw new InddDerivativeError(
      'INDD_DIRTY_STATE',
      `Document state invalid after save: saved=${saveResult.saved}, modified=${saveResult.modified}`,
    );
  }

  // 3. Independent on-disk verification of the saved derivative file
  const derivativeStat = await verifyAndHashRegularFile(request.destinationInddPath);
  if (derivativeStat.sizeBytes === 0) {
    throw new InddDerivativeError('INDD_EMPTY_FILE', `Saved INDD derivative has 0 bytes at ${request.destinationInddPath}`);
  }

  // 4. Post-operation SHA-256 immutability verification for all protected source files
  for (const [canonicalPath, beforeStat] of sourceDigestsBefore.entries()) {
    const afterStat = await verifyAndHashRegularFile(canonicalPath);
    if (afterStat.sha256 !== beforeStat.sha256) {
      throw new InddDerivativeError(
        'KAYNAK_DEGISTI',
        `SOURCE IMMUTABILITY VIOLATION: Source file ${canonicalPath} was mutated during derivative production! (before: ${beforeStat.sha256}, after: ${afterStat.sha256})`,
      );
    }
  }

  // 5. Reopening & roundtrip inspection (if enabled): close saved doc first so InDesign reloads from disk
  let linkRepairs: StagedLinkRepairs | undefined;
  let reopenVerified = false;
  let reopenedNativeDocumentId: number | undefined;
  let reopenedFilePath: string | undefined;
  if (request.verifyReopen) {
    await safeCloseTargetDocument({
      runDir: request.runDir,
      stepName: 'close-before-reopen-indd',
      runner: request.runner,
      expectedNativeDocumentId: request.targetDocument.nativeDocumentId,
      expectedPath: derivativeStat.canonicalPath,
      allowUnsaved: false,
      timeoutMs: request.timeoutMs,
    });

    linkRepairs = await request.stagedLinks?.beforeReopen();
    // Dispatch open-target-document on the derivative INDD
    const openDispatch = await request.runner({
      runDir: request.runDir,
      stepName: 'reopen-indd-derivative',
      params: {
        operation: 'open-target-document',
        filePath: request.destinationInddPath,
        allowedFolder: request.allowedFolder,
        allowUnsaved: false,
      },
      timeoutMs: request.timeoutMs ?? 15_000,
    });
    const openResult = openDispatch.parsedResult;
    if (!openResult || !openResult.ok) {
      throw new InddDerivativeError(
        'INDD_REOPEN_FAILED',
        `Saved INDD derivative could not be reopened: ${String(openResult?.error ?? 'unknown')}`,
      );
    }
    const id = Number(openResult.documentId);
    if (!Number.isSafeInteger(id) || id <= 0 || openResult.filePath !== derivativeStat.canonicalPath ||
        openResult.saved !== true || openResult.modified !== false) {
      throw new InddDerivativeError('INDD_REOPEN_FAILED', 'Reopened derivative identity or saved state could not be verified.');
    }
    await request.stagedLinks?.verify();
    reopenVerified = true;
    reopenedNativeDocumentId = id;
    reopenedFilePath = derivativeStat.canonicalPath;
  }

  return {
    ok: true,
    derivativeInddPath: derivativeStat.canonicalPath,
    derivativeSha256: derivativeStat.sha256,
    derivativeSizeBytes: derivativeStat.sizeBytes,
    derivativeInode: derivativeStat.inode,
    derivativeDevice: derivativeStat.device,
    savedStateVerified: true,
    sourceImmutabilityVerified: sourceDigestsBefore.size > 0,
    reopenVerified,
    ...(linkRepairs ? {linkRepairs} : {}),
    ...(reopenedNativeDocumentId !== undefined ? { reopenedNativeDocumentId } : {}),
    ...(reopenedFilePath !== undefined ? { reopenedFilePath } : {}),
    durationMs: saveDispatch.durationMs,
    capturedAt: String(saveResult.capturedAt ?? new Date().toISOString()),
  };
}
