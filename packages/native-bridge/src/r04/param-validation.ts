import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { types as nodeTypes } from 'node:util';
import type { DurableHostLockHandle } from '../durable-host-lock.ts';
import {
  MAX_APPLEEVENT_TIMEOUT_MS,
  MAX_PARAMS_BYTES,
  RunnerSandboxError,
  type AppleEventDispatchInput,
  type FileDigestAndStat,
} from './runner-types.ts';

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface RunnerPreflightConfig {
  readonly rawAppName: string;
  readonly rawHostRuntimeJsxPath: string;
  readonly rawExecutablePath: string;
  readonly rawAllowedBinaries: readonly string[];
  readonly rawAllowedScriptRoot: string | undefined;
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
  readonly skipDefaultBinaryDiskCheck: boolean;
  readonly durableLock: DurableHostLockHandle | undefined;
}

export interface ValidatedRunnerPreflight {
  readonly appName: string;
  readonly stepName: string;
  readonly timeoutMs: number;
  readonly serializedParams: string;
  readonly verifiedExecutable: string;
  readonly verifiedJsx: FileDigestAndStat;
  readonly safeRunDir: string;
}

export function hasControlOrNul(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

export function hasTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]/).includes('..');
}

export function assertSafeIdentifierString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength || hasControlOrNul(value)) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', `${label} must be a non-empty printable string (max ${maxLength} chars).`);
  }
  return value;
}

export function assertSafeAbsolutePathString(
  rawPath: unknown,
  label: string,
  code: 'RUNNER_INVALID_PATH' | 'RUNNER_INVALID_BINARY' = 'RUNNER_INVALID_PATH',
): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 2048 || hasControlOrNul(rawPath)) {
    throw new RunnerSandboxError(code, `${label} must be a non-empty printable path (max 2048 chars).`);
  }
  if (!path.isAbsolute(rawPath)) {
    throw new RunnerSandboxError(code, `${label} must be an absolute path: ${rawPath}`);
  }
  if (hasTraversalSegment(rawPath)) {
    throw new RunnerSandboxError(code, `${label} must not contain traversal segments ('..'): ${rawPath}`);
  }
  return path.resolve(rawPath);
}

export function sanitizeDiagnosticSnippet(text: string, maxChars = 512): string {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim().slice(0, maxChars);
}

export function validateParamsValue(value: unknown, depth: number, seen: Set<object>): void {
  if (depth > 32) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'Dispatch params exceed maximum nesting depth.');
  }
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'Dispatch params must not contain non-finite numbers.');
    }
    return;
  }
  if (typeof value === 'string') {
    if (value.includes('\u0000')) {
      throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'Dispatch params must not contain NUL bytes.');
    }
    return;
  }
  if (typeof value !== 'object') {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', `Dispatch params contain unsupported value type: ${typeof value}`);
  }
  if (nodeTypes.isProxy(value) || seen.has(value)) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'Dispatch params must be acyclic non-proxy JSON values.');
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      validateParamsValue(item, depth + 1, seen);
    }
    seen.delete(value);
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'Dispatch params must use plain objects.');
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key) || key.includes('\u0000')) {
      throw new RunnerSandboxError('RUNNER_INVALID_INPUT', `Dispatch params contain disallowed key: ${key}`);
    }
    validateParamsValue((value as Record<string, unknown>)[key], depth + 1, seen);
  }
  seen.delete(value);
}

export function validateAndSerializeParams(params: unknown): string {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'Dispatch params must be a plain object.');
  }
  validateParamsValue(params, 0, new Set());
  const serialized = `${JSON.stringify(params, null, 2)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') > MAX_PARAMS_BYTES) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', `Dispatch params exceed ${MAX_PARAMS_BYTES} bytes.`);
  }
  return serialized;
}

export async function assertNoSymlinkAncestors(
  absolutePath: string,
  leafMustBeDirectory: boolean,
  code: 'RUNNER_INVALID_PATH' | 'RUNNER_INVALID_BINARY',
): Promise<string> {
  const root = path.parse(absolutePath).root;
  const parts = absolutePath.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (let i = 0; i < parts.length; i += 1) {
    current = path.resolve(current, parts[i]!);
    let st;
    try {
      st = await lstat(current);
    } catch (error) {
      throw new RunnerSandboxError(code, `Path component unavailable at ${current}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const isLast = i === parts.length - 1;
    if (st.isSymbolicLink() || ((!isLast || leafMustBeDirectory) && !st.isDirectory())) {
      throw new RunnerSandboxError(code, `Unsafe path component (symlink or non-directory) at ${current}`);
    }
  }
  const canonicalPath = await realpath(absolutePath);
  if (canonicalPath !== absolutePath) {
    throw new RunnerSandboxError(code, `Path alias mismatch: ${absolutePath} !== ${canonicalPath}`);
  }
  return canonicalPath;
}

export async function verifyExecutableBinary(
  rawBinaryPath: string,
  rawAllowedBinaries: readonly string[],
  skipDiskCheck: boolean,
): Promise<string> {
  if (!Array.isArray(rawAllowedBinaries) || rawAllowedBinaries.length === 0) {
    throw new RunnerSandboxError('RUNNER_INVALID_BINARY', 'Runner binary allowlist must be non-empty.');
  }
  const normalizedAllowlist = rawAllowedBinaries.map((entry, idx) =>
    assertSafeAbsolutePathString(entry, `allowedBinaries[${idx}]`, 'RUNNER_INVALID_BINARY'),
  );
  const resolvedBinary = assertSafeAbsolutePathString(rawBinaryPath, 'executablePath', 'RUNNER_INVALID_BINARY');
  if (!normalizedAllowlist.includes(resolvedBinary)) {
    throw new RunnerSandboxError('RUNNER_INVALID_BINARY', `Disallowed runner binary: ${resolvedBinary}`);
  }
  if (skipDiskCheck) {
    return resolvedBinary;
  }
  const canonical = await assertNoSymlinkAncestors(resolvedBinary, false, 'RUNNER_INVALID_BINARY');
  const st = await lstat(canonical);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new RunnerSandboxError('RUNNER_INVALID_BINARY', `Runner binary is not a regular file: ${canonical}`);
  }
  try {
    await access(canonical, fsConstants.X_OK);
  } catch {
    throw new RunnerSandboxError('RUNNER_INVALID_BINARY', `Runner binary is not executable: ${canonical}`);
  }
  return canonical;
}

export async function verifySafeRunDirectory(rawRunDir: string): Promise<string> {
  const resolved = assertSafeAbsolutePathString(rawRunDir, 'runDir', 'RUNNER_INVALID_PATH');
  const canonical = await assertNoSymlinkAncestors(resolved, true, 'RUNNER_INVALID_PATH');
  const st = await lstat(canonical);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new RunnerSandboxError('RUNNER_INVALID_PATH', `runDir must be a non-symlink directory: ${canonical}`);
  }
  const currentUid = process.getuid?.();
  if (currentUid !== undefined && st.uid !== currentUid) {
    throw new RunnerSandboxError('RUNNER_INVALID_PATH', `runDir must be owned by current user: ${canonical}`);
  }
  if ((st.mode & 0o022) !== 0) {
    throw new RunnerSandboxError('RUNNER_INVALID_PATH', `runDir must not be group- or world-writable: ${canonical}`);
  }
  return canonical;
}

export async function verifyAndHashRegularFile(filePath: string): Promise<FileDigestAndStat> {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.length > 2048 || hasControlOrNul(filePath)) {
    throw new RunnerSandboxError('RUNNER_INVALID_PATH', 'Target file path must be a non-empty printable string.');
  }
  const absolute = path.resolve(filePath);
  const root = path.parse(absolute).root;
  const parts = absolute.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (let i = 0; i < parts.length; i += 1) {
    current = path.resolve(current, parts[i]!);
    const st = await lstat(current);
    if (st.isSymbolicLink() || (i < parts.length - 1 && !st.isDirectory())) {
      throw new Error(`Unsafe path component (symlink or non-directory) at ${current}`);
    }
  }
  const canonicalPath = await realpath(absolute);
  if (canonicalPath !== absolute) {
    throw new Error(`Path alias mismatch: ${absolute} !== ${canonicalPath}`);
  }
  const initial = await lstat(absolute);
  if (!initial.isFile() || initial.isSymbolicLink() || initial.nlink !== 1) {
    throw new Error(`Target is not a single-linked regular file: ${absolute}`);
  }
  const handle = await open(absolute, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== initial.dev || opened.ino !== initial.ino || opened.nlink !== 1) {
      throw new Error(`Opened file identity changed for ${absolute}`);
    }
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.nlink !== 1 || after.size !== bytes.byteLength) {
      throw new Error(`File changed during read: ${absolute}`);
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return {
      canonicalPath,
      sha256,
      sizeBytes: bytes.byteLength,
      device: opened.dev,
      inode: opened.ino,
      links: opened.nlink,
    };
  } finally {
    await handle.close();
  }
}

export async function writePrivateFileExclusive(filePath: string, content: string): Promise<void> {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.length > 2048 || hasControlOrNul(filePath)) {
    throw new RunnerSandboxError('RUNNER_INVALID_PATH', 'Private output file path must be a non-empty printable string.');
  }
  const handle = await open(
    filePath,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    await handle.writeFile(content, { encoding: 'utf8' });
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function verifyHostRuntimeScript(
  rawHostRuntimeJsxPath: string,
  rawAllowedScriptRoot: string | undefined,
): Promise<FileDigestAndStat> {
  const resolvedJsxPath = assertSafeAbsolutePathString(rawHostRuntimeJsxPath, 'hostRuntimeJsxPath', 'RUNNER_INVALID_PATH');
  if (path.extname(resolvedJsxPath) !== '.jsx') {
    throw new RunnerSandboxError('RUNNER_INVALID_PATH', `hostRuntimeJsxPath must be a .jsx file: ${resolvedJsxPath}`);
  }
  let verifiedJsx: FileDigestAndStat;
  try {
    verifiedJsx = await verifyAndHashRegularFile(resolvedJsxPath);
  } catch (error) {
    if (error instanceof RunnerSandboxError) throw error;
    throw new RunnerSandboxError(
      'RUNNER_INVALID_PATH',
      `Unsafe or missing hostRuntimeJsxPath (${resolvedJsxPath}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (rawAllowedScriptRoot !== undefined) {
    const resolvedRoot = assertSafeAbsolutePathString(rawAllowedScriptRoot, 'allowedScriptRoot', 'RUNNER_INVALID_PATH');
    const canonicalRoot = await assertNoSymlinkAncestors(resolvedRoot, true, 'RUNNER_INVALID_PATH');
    const rel = path.relative(canonicalRoot, verifiedJsx.canonicalPath);
    if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new RunnerSandboxError(
        'RUNNER_INVALID_PATH',
        `hostRuntimeJsxPath (${verifiedJsx.canonicalPath}) escapes allowedScriptRoot (${canonicalRoot}).`,
      );
    }
  }
  return verifiedJsx;
}

export async function validateRunnerPreflight(
  config: RunnerPreflightConfig,
  input: AppleEventDispatchInput,
  combinedSignal: AbortSignal | undefined,
): Promise<ValidatedRunnerPreflight> {
  const appName = assertSafeIdentifierString(config.rawAppName, 'appName', 128);
  if (!Number.isSafeInteger(config.maxStdoutBytes) || config.maxStdoutBytes < 1024 || config.maxStdoutBytes > 4 * 1024 * 1024) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'maxStdoutBytes must be an integer between 1024 and 4194304.');
  }
  if (!Number.isSafeInteger(config.maxStderrBytes) || config.maxStderrBytes < 1024 || config.maxStderrBytes > 1024 * 1024) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'maxStderrBytes must be an integer between 1024 and 1048576.');
  }
  const timeoutMs = input?.timeoutMs ?? 15_000;
  if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_APPLEEVENT_TIMEOUT_MS) {
    throw new RunnerSandboxError(
      'RUNNER_INVALID_TIMEOUT',
      `timeoutMs must be an integer between 1 and ${MAX_APPLEEVENT_TIMEOUT_MS} ms (got ${String(timeoutMs)}).`,
    );
  }
  const stepName = assertSafeIdentifierString(input?.stepName, 'stepName', 128);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(stepName) || stepName.includes('..')) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', `Invalid stepName: ${stepName}`);
  }
  const serializedParams = validateAndSerializeParams(input?.params);

  const verifiedExecutable = await verifyExecutableBinary(
    config.rawExecutablePath,
    config.rawAllowedBinaries,
    config.skipDefaultBinaryDiskCheck,
  );

  const verifiedJsx = await verifyHostRuntimeScript(
    config.rawHostRuntimeJsxPath,
    config.rawAllowedScriptRoot,
  );

  const safeRunDir = await verifySafeRunDirectory(input?.runDir);
  const durableLock = config.durableLock;
  if (durableLock) {
    if (durableLock.isReleased || (durableLock.state !== 'reserved' && durableLock.state !== 'response-received' && durableLock.state !== 'dispatched')) {
      throw new RunnerSandboxError(
        'RUNNER_INVALID_INPUT',
        `Durable host lock is not in a dispatchable state (${durableLock.state}, released=${String(durableLock.isReleased)}).`,
      );
    }
  }

  if (combinedSignal?.aborted) {
    throw new RunnerSandboxError('RUNNER_ABORTED_PRE_DISPATCH', 'Runner request aborted before writing IPC artifacts.');
  }

  return {
    appName,
    stepName,
    timeoutMs,
    serializedParams,
    verifiedExecutable,
    verifiedJsx,
    safeRunDir,
  };
}
