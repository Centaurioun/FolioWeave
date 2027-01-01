import { createHash } from 'node:crypto';
import { constants as fsConstants, existsSync, type Stats } from 'node:fs';
import { access, lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { types as nodeTypes } from 'node:util';
import type { DurableHostLockHandle } from '../durable-host-lock.ts';
import { escapeExtendScriptLineSeparators } from '../extendscript-serialization.ts';
import {
  MAX_APPLEEVENT_TIMEOUT_MS,
  MAX_PARAMS_BYTES,
  RunnerSandboxError,
  type AppleEventDispatchInput,
  type FileDigestAndStat,
} from './runner-types.ts';

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DISPATCHABLE_LOCK_STATES = new Set(['reserved', 'response-received', 'dispatched']);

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
  readonly verifiedR14Jsx?: FileDigestAndStat;
  readonly verifiedImageJsx?: FileDigestAndStat;
  readonly verifiedTocJsx?: FileDigestAndStat;
  readonly safeRunDir: string;
}

export function hasControlOrNul(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

export function hasTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]/).includes('..');
}

function isValidPrintableString(value: unknown, maxLength: number): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > maxLength) return false;
  return !hasControlOrNul(value);
}

export function assertSafeIdentifierString(value: unknown, label: string, maxLength: number): string {
  if (!isValidPrintableString(value, maxLength)) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', `${label} must be a non-empty printable string (max ${maxLength} chars).`);
  }
  return value;
}

export function assertSafeAbsolutePathString(
  rawPath: unknown,
  label: string,
  code: 'RUNNER_INVALID_PATH' | 'RUNNER_INVALID_BINARY' = 'RUNNER_INVALID_PATH',
): string {
  if (!isValidPrintableString(rawPath, 2048)) {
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

function assertValidNumberParam(value: number): boolean {
  if (!Number.isFinite(value)) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'Dispatch params must not contain non-finite numbers.');
  }
  return true;
}

function assertValidStringParam(value: string): boolean {
  if (value.includes('\u0000')) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'Dispatch params must not contain NUL bytes.');
  }
  return true;
}

function assertValidPrimitiveParam(value: unknown): boolean {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return assertValidNumberParam(value);
  if (typeof value === 'string') return assertValidStringParam(value);
  return false;
}

function validatePlainObjectParams(value: object, depth: number, seen: Set<object>): void {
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
}

function assertAcyclicObjectParam(value: unknown, seen: ReadonlySet<object>): asserts value is object {
  if (typeof value !== 'object' || value === null) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', `Dispatch params contain unsupported value type: ${typeof value}`);
  }
  if (nodeTypes.isProxy(value) || seen.has(value)) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'Dispatch params must be acyclic non-proxy JSON values.');
  }
}

function validateContainerParams(value: object, depth: number, seen: Set<object>): void {
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) validateParamsValue(item, depth + 1, seen);
  } else {
    validatePlainObjectParams(value, depth, seen);
  }
  seen.delete(value);
}

export function validateParamsValue(value: unknown, depth: number, seen: Set<object>): void {
  if (depth > 32) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'Dispatch params exceed maximum nesting depth.');
  }
  if (assertValidPrimitiveParam(value)) return;
  assertAcyclicObjectParam(value, seen);
  validateContainerParams(value, depth, seen);
}

function isNonArrayObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateAndSerializeParams(params: unknown): string {
  if (!isNonArrayObject(params)) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', 'Dispatch params must be a plain object.');
  }
  validateParamsValue(params, 0, new Set());
  const serialized = `${escapeExtendScriptLineSeparators(JSON.stringify(params, null, 2))}\n`;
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
    let st: Stats;
    try {
      st = await lstat(current);
    } catch (error) {
      throw new RunnerSandboxError(code, `Path component unavailable at ${current}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const mustBeDir = i < parts.length - 1 || leafMustBeDirectory;
    if (isUnsafePathComponent(st, mustBeDir)) {
      throw new RunnerSandboxError(code, `Unsafe path component (symlink or non-directory) at ${current}`);
    }
  }
  const canonicalPath = await realpath(absolutePath);
  if (canonicalPath !== absolutePath) {
    throw new RunnerSandboxError(code, `Path alias mismatch: ${absolutePath} !== ${canonicalPath}`);
  }
  return canonicalPath;
}

async function assertExecutableRegularFile(canonical: string): Promise<void> {
  const st = await lstat(canonical);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new RunnerSandboxError('RUNNER_INVALID_BINARY', `Runner binary is not a regular file: ${canonical}`);
  }
  try {
    await access(canonical, fsConstants.X_OK);
  } catch {
    throw new RunnerSandboxError('RUNNER_INVALID_BINARY', `Runner binary is not executable: ${canonical}`);
  }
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
  if (skipDiskCheck) return resolvedBinary;
  const canonical = await assertNoSymlinkAncestors(resolvedBinary, false, 'RUNNER_INVALID_BINARY');
  await assertExecutableRegularFile(canonical);
  return canonical;
}

function isUnsafePathComponent(st: Stats, mustBeDirectory: boolean): boolean {
  if (st.isSymbolicLink()) return true;
  return mustBeDirectory && !st.isDirectory();
}

function assertDirectoryOwnedByCurrentUser(st: Stats, canonical: string): void {
  const currentUid = process.getuid?.();
  if (currentUid !== undefined && st.uid !== currentUid) {
    throw new RunnerSandboxError('RUNNER_INVALID_PATH', `runDir must be owned by current user: ${canonical}`);
  }
}

function assertOwnedPrivateDirectory(st: Stats, canonical: string): void {
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new RunnerSandboxError('RUNNER_INVALID_PATH', `runDir must be a non-symlink directory: ${canonical}`);
  }
  assertDirectoryOwnedByCurrentUser(st, canonical);
  if ((st.mode & 0o022) !== 0) {
    throw new RunnerSandboxError('RUNNER_INVALID_PATH', `runDir must not be group- or world-writable: ${canonical}`);
  }
}

export async function verifySafeRunDirectory(rawRunDir: string): Promise<string> {
  const resolved = assertSafeAbsolutePathString(rawRunDir, 'runDir', 'RUNNER_INVALID_PATH');
  const canonical = await assertNoSymlinkAncestors(resolved, true, 'RUNNER_INVALID_PATH');
  const st = await lstat(canonical);
  assertOwnedPrivateDirectory(st, canonical);
  return canonical;
}

async function resolveCanonicalRegularFilePath(absolute: string): Promise<string> {
  const root = path.parse(absolute).root;
  const parts = absolute.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (let i = 0; i < parts.length; i += 1) {
    current = path.resolve(current, parts[i]!);
    const st = await lstat(current);
    if (isUnsafePathComponent(st, i < parts.length - 1)) {
      throw new Error(`Unsafe path component (symlink or non-directory) at ${current}`);
    }
  }
  const canonicalPath = await realpath(absolute);
  if (canonicalPath !== absolute) {
    throw new Error(`Path alias mismatch: ${absolute} !== ${canonicalPath}`);
  }
  return canonicalPath;
}

function isSingleLinkedRegularFile(st: Stats): boolean {
  return st.isFile() && !st.isSymbolicLink() && st.nlink === 1;
}

function isSameInodeIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && right.nlink === 1;
}

async function readAndHashOpenedFile(
  handle: FileHandle,
  initial: Stats,
  absolute: string,
  canonicalPath: string,
): Promise<FileDigestAndStat> {
  const opened = await handle.stat();
  if (!opened.isFile() || !isSameInodeIdentity(initial, opened)) {
    throw new Error(`Opened file identity changed for ${absolute}`);
  }
  const bytes = await handle.readFile();
  const after = await handle.stat();
  if (!isSameInodeIdentity(opened, after) || after.size !== bytes.byteLength) {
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
}

export async function verifyAndHashRegularFile(filePath: string): Promise<FileDigestAndStat> {
  if (!isValidPrintableString(filePath, 2048)) {
    throw new RunnerSandboxError('RUNNER_INVALID_PATH', 'Target file path must be a non-empty printable string.');
  }
  const absolute = path.resolve(filePath);
  const canonicalPath = await resolveCanonicalRegularFilePath(absolute);
  const initial = await lstat(absolute);
  if (!isSingleLinkedRegularFile(initial)) {
    throw new Error(`Target is not a single-linked regular file: ${absolute}`);
  }
  const handle = await open(absolute, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    return await readAndHashOpenedFile(handle, initial, absolute, canonicalPath);
  } finally {
    await handle.close();
  }
}

export async function writePrivateFileExclusive(filePath: string, content: string): Promise<void> {
  if (!isValidPrintableString(filePath, 2048)) {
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

function escapesRootRelativePath(rel: string): boolean {
  if (!rel || rel === '.') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`)) return true;
  return path.isAbsolute(rel);
}

async function assertScriptWithinAllowedRoot(canonicalJsxPath: string, rawAllowedScriptRoot: string): Promise<void> {
  const resolvedRoot = assertSafeAbsolutePathString(rawAllowedScriptRoot, 'allowedScriptRoot', 'RUNNER_INVALID_PATH');
  const canonicalRoot = await assertNoSymlinkAncestors(resolvedRoot, true, 'RUNNER_INVALID_PATH');
  const rel = path.relative(canonicalRoot, canonicalJsxPath);
  if (escapesRootRelativePath(rel)) {
    throw new RunnerSandboxError(
      'RUNNER_INVALID_PATH',
      `hostRuntimeJsxPath (${canonicalJsxPath}) escapes allowedScriptRoot (${canonicalRoot}).`,
    );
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
    await assertScriptWithinAllowedRoot(verifiedJsx.canonicalPath, rawAllowedScriptRoot);
  }
  return verifiedJsx;
}

interface IntegerBounds {
  readonly min: number;
  readonly max: number;
}

function assertBoundedInteger(value: unknown, bounds: IntegerBounds, error: RunnerSandboxError): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw error;
  }
  if (value < bounds.min || value > bounds.max) {
    throw error;
  }
  return value;
}

function assertValidStepName(rawStepName: unknown): string {
  const stepName = assertSafeIdentifierString(rawStepName, 'stepName', 128);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(stepName) || stepName.includes('..')) {
    throw new RunnerSandboxError('RUNNER_INVALID_INPUT', `Invalid stepName: ${stepName}`);
  }
  return stepName;
}

function assertDispatchableDurableLock(durableLock: DurableHostLockHandle | undefined): void {
  if (!durableLock) return;
  if (durableLock.isReleased || !DISPATCHABLE_LOCK_STATES.has(durableLock.state)) {
    throw new RunnerSandboxError(
      'RUNNER_INVALID_INPUT',
      `Durable host lock is not in a dispatchable state (${durableLock.state}, released=${String(durableLock.isReleased)}).`,
    );
  }
}

export async function validateRunnerPreflight(
  config: RunnerPreflightConfig,
  input: AppleEventDispatchInput,
  combinedSignal: AbortSignal | undefined,
): Promise<ValidatedRunnerPreflight> {
  const appName = assertSafeIdentifierString(config.rawAppName, 'appName', 128);
  assertBoundedInteger(
    config.maxStdoutBytes,
    { min: 1024, max: 4 * 1024 * 1024 },
    new RunnerSandboxError('RUNNER_INVALID_INPUT', 'maxStdoutBytes must be an integer between 1024 and 4194304.'),
  );
  assertBoundedInteger(
    config.maxStderrBytes,
    { min: 1024, max: 1024 * 1024 },
    new RunnerSandboxError('RUNNER_INVALID_INPUT', 'maxStderrBytes must be an integer between 1024 and 1048576.'),
  );
  const rawTimeout = input?.timeoutMs ?? 15_000;
  const timeoutMs = assertBoundedInteger(
    rawTimeout,
    { min: 1, max: MAX_APPLEEVENT_TIMEOUT_MS },
    new RunnerSandboxError(
      'RUNNER_INVALID_TIMEOUT',
      `timeoutMs must be an integer between 1 and ${MAX_APPLEEVENT_TIMEOUT_MS} ms (got ${String(rawTimeout)}).`,
    ),
  );
  const stepName = assertValidStepName(input?.stepName);
  const serializedParams = validateAndSerializeParams(input?.params);

  const verifiedExecutable = await verifyExecutableBinary(
    config.rawExecutablePath,
    config.rawAllowedBinaries,
    config.skipDefaultBinaryDiskCheck,
  );
  const verifiedJsx = await verifyHostRuntimeScript(config.rawHostRuntimeJsxPath, config.rawAllowedScriptRoot);
  let verifiedR14Jsx: FileDigestAndStat | undefined;
  let verifiedImageJsx: FileDigestAndStat | undefined;
  let verifiedTocJsx: FileDigestAndStat | undefined;
  if (path.basename(verifiedJsx.canonicalPath) === 'folioweave-host-runtime.jsx') {
    if (input.params.operation === 'issue-images') {
      const imageModule = path.join(path.dirname(verifiedJsx.canonicalPath), 'folioweave-issue-images.jsx');
      verifiedImageJsx = await verifyHostRuntimeScript(imageModule, config.rawAllowedScriptRoot);
    }
    if (input.params.operation === 'update-toc-and-folios') {
      const tocModule = path.join(path.dirname(verifiedJsx.canonicalPath), 'folioweave-issue-contents.jsx');
      verifiedTocJsx = await verifyHostRuntimeScript(tocModule, config.rawAllowedScriptRoot);
    }
    const candidateR14 = path.join(path.dirname(verifiedJsx.canonicalPath), 'folioweave-r14-operations.jsx');
    if (verifiedTocJsx || existsSync(candidateR14)) {
      verifiedR14Jsx = await verifyHostRuntimeScript(candidateR14, config.rawAllowedScriptRoot);
    }
  }
  const safeRunDir = await verifySafeRunDirectory(input?.runDir);
  assertDispatchableDurableLock(config.durableLock);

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
    ...(verifiedR14Jsx ? { verifiedR14Jsx } : {}),
    ...(verifiedImageJsx ? { verifiedImageJsx } : {}),
    ...(verifiedTocJsx ? { verifiedTocJsx } : {}),
    safeRunDir,
  };
}
