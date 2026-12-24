import { validateModalObservation } from './modal-observation.ts';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AppleEventScriptRunner } from './appleevent-runner.ts';

export interface HostIdleCheckResult {
  readonly ok: true;
  readonly idle: true;
  readonly openDocCount: number;
  readonly hostName: string;
  readonly hostVersion: string;
  readonly modalState: false;
}

export class HostPreflightError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(`${code}: ${message}`);
    this.name = 'HostPreflightError';
    this.code = code;
    this.details = details;
  }
}

export interface AssertHostIdleOptions {
  readonly runDir?: string;
  readonly timeoutMs?: number;
  readonly stepName?: 'preflight-idle-check' | 'preflight-dispatch-check';
}

/**
 * Asserts that the Adobe InDesign host is available, responsive, not in a modal dialog,
 * and has exactly 0 open documents.
 * 
 * Invariant: Never inspect, modify, close, or overwrite any open user document.
 * If user documents are open, abort immediately with HOST_DIRTY_OPEN_DOCUMENTS.
 */
export async function assertHostIdleAndClean(
  runner: AppleEventScriptRunner,
  options?: AssertHostIdleOptions,
): Promise<HostIdleCheckResult> {
  const timeoutMs = options?.timeoutMs ?? 10_000;
  const isCreatedDir = !options?.runDir;
  const runDir = options?.runDir
    ? await realpath(options.runDir)
    : await realpath(await mkdtemp(path.join(await realpath(tmpdir()), 'fw-preflight-')));

  try {
    const dispatch = await runner({
      runDir,
      stepName: options?.stepName ?? 'preflight-idle-check',
      params: { operation: 'preflight-host' },
      timeoutMs,
    });

  const parsed = dispatch.parsedResult;
  if (!parsed || !parsed.ok) {
    throw new HostPreflightError(
      'HOST_UNAVAILABLE',
      `Adobe InDesign host preflight failed or host is unresponsive: ${String(parsed?.error ?? 'no response')}`,
      { parsed },
    );
  }

  const observation = validateModalObservation(parsed);
  if (observation.state !== 'clear') {
    throw new HostPreflightError(
      observation.state === 'modal-present' ? 'HOST_MODAL_STATE' : 'HOST_MODAL_UNKNOWN',
      observation.state === 'modal-present'
        ? 'Refusing native operation: Adobe InDesign host is currently in a modal state.'
        : 'Refusing native operation: a fresh, explicit clear modal observation is required.',
      { observation },
    );
  }
  const host = parsed.host as { name: string; version: string; documentCount: number };
  const docCount = host.documentCount;
  if (docCount !== 0) {
    throw new HostPreflightError(
      'HOST_DIRTY_OPEN_DOCUMENTS',
      `Refusing publish: Adobe InDesign host has ${docCount} open document(s); zero open documents required to protect user work.`,
      { host, documentCount: docCount },
    );
  }

  return {
    ok: true,
    idle: true,
    openDocCount: 0,
    hostName: String(host?.name ?? 'Adobe InDesign'),
    hostVersion: String(host?.version ?? 'unknown'),
    modalState: false,
  };
  } finally {
    if (isCreatedDir) {
      await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/**
 * Validates that a document reference matches the expected native document identity
 * and exact file path, preventing accidental blind targeting.
 */
export function validateTargetDocument(
  docRef: { id?: number | string | null; filePath?: string | null; fullName?: string | null },
  expectedIdentity: number | string,
  expectedPath?: string,
): boolean {
  if (docRef.id === undefined || docRef.id === null) return false;
  if (String(docRef.id) !== String(expectedIdentity)) {
    return false;
  }
  if (expectedPath) {
    const candidatePath = docRef.fullName || docRef.filePath;
    if (!candidatePath) return false;
    if (path.resolve(candidatePath) !== path.resolve(expectedPath)) {
      return false;
    }
  }
  return true;
}
