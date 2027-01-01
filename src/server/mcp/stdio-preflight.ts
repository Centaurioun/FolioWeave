import { accessSync, constants as fsConstants, lstatSync, readlinkSync, realpathSync, type Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LEGACY_STDIO_MCP_OPT_IN_ENV = 'FOLIOWEAVE_ENABLE_LEGACY_STDIO_MCP' as const;

export type McpPreflightErrorCode =
  | 'LEGACY_STDIO_DISABLED'
  | 'DATA_DIR_MALFORMED'
  | 'DATA_DIR_NOT_ABSOLUTE'
  | 'DATA_DIR_NOT_FOUND'
  | 'DATA_DIR_NOT_DIRECTORY'
  | 'DATA_DIR_SYMLINK'
  | 'DATA_DIR_UNOWNED'
  | 'DATA_DIR_NOT_WRITABLE'
  | 'DATA_DIR_NOT_PRIVATE'
  | 'WORKSPACE_NOT_INITIALIZED'
  | 'DATA_LEASE_CONFLICT';

export type McpDataDirSource = 'env' | 'default';

export interface McpStdioErrorPayload {
  error: 'MCP_STDIO_PREFLIGHT_FAILED';
  code: McpPreflightErrorCode | 'MCP_INIT_FAILED';
  message: string;
  envVar: 'FOLIOWEAVE_DATA_DIR' | typeof LEGACY_STDIO_MCP_OPT_IN_ENV;
  source?: McpDataDirSource;
  recoveryHint?: string;
}

export interface PreflightMcpDataDirOptions {
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  homeDir?: string;
}

export interface ValidatedMcpDataDir {
  rawInput: string;
  source: McpDataDirSource;
  dataDir: string;
  canonicalDataDir: string;
  projectsRoot: string;
}

interface PathCheckContext {
  readonly source: McpDataDirSource;
  readonly label: string;
}

export class McpPreflightError extends Error {
  readonly code: McpPreflightErrorCode;
  readonly source?: McpDataDirSource;

  constructor(code: McpPreflightErrorCode, message: string, source?: McpDataDirSource) {
    super(message);
    this.name = 'McpPreflightError';
    this.code = code;
    this.source = source;
  }
}

function ownedByCurrentUser(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

function isPermittedDarwinSystemSymlink(prefix: string, stat: Stats): boolean {
  if (process.platform !== 'darwin' || stat.uid !== 0) return false;
  if (prefix !== '/var' && prefix !== '/tmp') return false;
  try {
    const linkTarget = readlinkSync(prefix);
    return prefix === '/var' ? linkTarget === 'private/var' : linkTarget === 'private/tmp';
  } catch {
    return false;
  }
}

function checkCanonicalPathCharacters(rawValue: string, ctx: PathCheckContext): void {
  if (typeof rawValue !== 'string' || rawValue.trim().length === 0) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', `${ctx.label} must be a non-empty absolute directory path.`, ctx.source);
  }
  if (rawValue !== rawValue.trim()) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', `${ctx.label} must not contain leading or trailing whitespace.`, ctx.source);
  }
  if (/[\x00-\x1f\x7f]/.test(rawValue)) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', `${ctx.label} contains invalid control or NUL characters.`, ctx.source);
  }
  if (rawValue.includes('\\')) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', `${ctx.label} must use canonical POSIX path separators.`, ctx.source);
  }
}

function stripSingleTrailingSlash(rawValue: string): string {
  const hasTrailing = rawValue.length > 1 && rawValue.endsWith('/') && !rawValue.endsWith('//');
  return hasTrailing ? rawValue.slice(0, -1) : rawValue;
}

function validateCanonicalPathString(rawValue: string, ctx: PathCheckContext): string {
  checkCanonicalPathCharacters(rawValue, ctx);
  if (!path.posix.isAbsolute(rawValue) || !path.isAbsolute(rawValue)) {
    throw new McpPreflightError('DATA_DIR_NOT_ABSOLUTE', `${ctx.label} must be an absolute directory path.`, ctx.source);
  }
  const normalized = stripSingleTrailingSlash(rawValue);
  if (normalized === '/') {
    throw new McpPreflightError('DATA_DIR_MALFORMED', `${ctx.label} must not point to the filesystem root.`, ctx.source);
  }
  const segments = normalized.slice(1).split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new McpPreflightError(
      'DATA_DIR_MALFORMED',
      `${ctx.label} must be canonical without ".", "..", or duplicate path separators.`,
      ctx.source,
    );
  }
  if (path.posix.resolve(normalized) !== normalized) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', `${ctx.label} is not a canonical path.`, ctx.source);
  }
  return normalized;
}

function mapLstatErrnoCode(code: string | undefined): McpPreflightErrorCode {
  if (code === 'ENOENT') return 'DATA_DIR_NOT_FOUND';
  if (code === 'ENOTDIR') return 'DATA_DIR_NOT_DIRECTORY';
  if (code === 'EACCES' || code === 'EPERM') return 'DATA_DIR_NOT_WRITABLE';
  return 'DATA_DIR_MALFORMED';
}

function lstatOrThrow(targetPath: string, ctx: PathCheckContext): Stats {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    const code = mapLstatErrnoCode((error as NodeJS.ErrnoException).code);
    throw new McpPreflightError(code, `${ctx.label} could not be accessed (${code}): ${targetPath}`, ctx.source);
  }
}

function assertOwnerAndMode(dirPath: string, stat: Stats, ctx: PathCheckContext): void {
  if (!ownedByCurrentUser(stat.uid)) {
    throw new McpPreflightError('DATA_DIR_UNOWNED', `${ctx.label} must be owned by the current OS user: ${dirPath}`, ctx.source);
  }
  if ((stat.mode & 0o700) !== 0o700) {
    throw new McpPreflightError('DATA_DIR_NOT_WRITABLE', `${ctx.label} must grant owner read/write/execute permissions: ${dirPath}`, ctx.source);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new McpPreflightError(
      'DATA_DIR_NOT_PRIVATE',
      `Unsafe project persistence root permissions: ${ctx.label} must not grant group or world permissions (expected 0700): ${dirPath}`,
      ctx.source,
    );
  }
}

function assertWritableOwnedDirectory(dirPath: string, stat: Stats, ctx: PathCheckContext): void {
  if (stat.isSymbolicLink()) {
    throw new McpPreflightError('DATA_DIR_SYMLINK', `${ctx.label} must not be a symbolic link: ${dirPath}`, ctx.source);
  }
  if (!stat.isDirectory()) {
    throw new McpPreflightError('DATA_DIR_NOT_DIRECTORY', `${ctx.label} must be a directory: ${dirPath}`, ctx.source);
  }
  assertOwnerAndMode(dirPath, stat, ctx);
  try {
    accessSync(dirPath, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
  } catch {
    throw new McpPreflightError('DATA_DIR_NOT_WRITABLE', `${ctx.label} is not readable and writable by the current OS user: ${dirPath}`, ctx.source);
  }
}

function lstatOptionalChild(targetPath: string, ctx: PathCheckContext): Stats | null {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    const mapped = code === 'ENOTDIR' ? 'DATA_DIR_NOT_DIRECTORY' : 'DATA_DIR_NOT_WRITABLE';
    throw new McpPreflightError(mapped, `${ctx.label} cannot be inspected: ${targetPath}`, ctx.source);
  }
}

function validateOptionalExistingChildDirectory(
  dirPath: string,
  expectedParentCanonical: string,
  ctx: PathCheckContext,
): boolean {
  const stat = lstatOptionalChild(dirPath, ctx);
  if (!stat) return false;
  assertWritableOwnedDirectory(dirPath, stat, ctx);
  const canonical = realpathSync(dirPath);
  if (path.dirname(canonical) !== expectedParentCanonical || path.basename(canonical) !== path.basename(dirPath)) {
    throw new McpPreflightError('DATA_DIR_SYMLINK', `${ctx.label} resolved outside the configured data root.`, ctx.source);
  }
  return true;
}

function assertReadableManifestStat(filePath: string, stat: Stats, ctx: PathCheckContext): void {
  if (stat.isSymbolicLink()) {
    throw new McpPreflightError('DATA_DIR_SYMLINK', `Workspace manifest must not be a symbolic link: ${filePath}`, ctx.source);
  }
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', `Workspace manifest must be a single-link regular file: ${filePath}`, ctx.source);
  }
  if (!ownedByCurrentUser(stat.uid)) {
    throw new McpPreflightError('DATA_DIR_UNOWNED', `Workspace manifest must be owned by the current OS user: ${filePath}`, ctx.source);
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new McpPreflightError('DATA_DIR_NOT_PRIVATE', `Workspace manifest must not grant group or world permissions: ${filePath}`, ctx.source);
  }
}

function validateOptionalExistingManifest(filePath: string, source: McpDataDirSource): void {
  const ctx: PathCheckContext = { source, label: 'Workspace manifest' };
  const stat = lstatOptionalChild(filePath, ctx);
  if (!stat) return;
  assertReadableManifestStat(filePath, stat, ctx);
  try {
    accessSync(filePath, fsConstants.R_OK);
  } catch {
    throw new McpPreflightError('DATA_DIR_NOT_WRITABLE', `Workspace manifest is not readable: ${filePath}`, source);
  }
}

function resolveCandidateDataDir(
  options: PreflightMcpDataDirOptions,
): { source: McpDataDirSource; rawInput: string; candidatePath: string } {
  const env = options.env ?? process.env;
  if (Object.prototype.hasOwnProperty.call(env, 'FOLIOWEAVE_DATA_DIR') && env.FOLIOWEAVE_DATA_DIR !== undefined) {
    const rawInput = env.FOLIOWEAVE_DATA_DIR;
    return {
      source: 'env',
      rawInput,
      candidatePath: validateCanonicalPathString(rawInput, { source: 'env', label: 'FOLIOWEAVE_DATA_DIR' }),
    };
  }
  const hasExplicitHome = options.homeDir !== undefined || (Object.prototype.hasOwnProperty.call(env, 'HOME') && env.HOME !== undefined);
  const rawHome = options.homeDir ?? (hasExplicitHome ? (env.HOME as string) : os.homedir());
  const validatedHome = validateCanonicalPathString(rawHome, { source: 'default', label: 'HOME' });
  const candidatePath = path.posix.join(validatedHome, '.local', 'share', 'folioweave');
  return { source: 'default', rawInput: candidatePath, candidatePath };
}

function checkSegmentStat(prefix: string, isLeaf: boolean, ctx: PathCheckContext): Stats {
  const stat = lstatOrThrow(prefix, ctx);
  const allowedSymlink = !isLeaf && isPermittedDarwinSystemSymlink(prefix, stat);
  if (stat.isSymbolicLink() && !allowedSymlink) {
    throw new McpPreflightError('DATA_DIR_SYMLINK', `Symlinks are not permitted in FOLIOWEAVE_DATA_DIR path: ${prefix}`, ctx.source);
  }
  if (!stat.isSymbolicLink() && !stat.isDirectory()) {
    throw new McpPreflightError('DATA_DIR_NOT_DIRECTORY', `${ctx.label} is not a directory: ${prefix}`, ctx.source);
  }
  return stat;
}

function verifyDirectoryChain(candidatePath: string, source: McpDataDirSource): Stats {
  const segments = candidatePath.slice(1).split('/');
  let prefix = '';
  let targetStat: Stats | undefined;
  for (let index = 0; index < segments.length; index += 1) {
    prefix = `${prefix}/${segments[index]}`;
    const isLeaf = index === segments.length - 1;
    const label = isLeaf ? 'FOLIOWEAVE_DATA_DIR' : 'FOLIOWEAVE_DATA_DIR parent';
    const stat = checkSegmentStat(prefix, isLeaf, { source, label });
    if (isLeaf) targetStat = stat;
  }
  if (!targetStat) {
    throw new McpPreflightError('DATA_DIR_MALFORMED', 'FOLIOWEAVE_DATA_DIR could not be resolved.', source);
  }
  return targetStat;
}

export function preflightMcpDataDir(options: PreflightMcpDataDirOptions = {}): ValidatedMcpDataDir {
  const { source, rawInput, candidatePath } = resolveCandidateDataDir(options);
  const targetStat = verifyDirectoryChain(candidatePath, source);
  assertWritableOwnedDirectory(candidatePath, targetStat, { source, label: 'FOLIOWEAVE_DATA_DIR' });

  const canonicalDataDir = realpathSync(candidatePath);
  const canonicalStat = lstatOrThrow(canonicalDataDir, { source, label: 'Canonical FOLIOWEAVE_DATA_DIR' });
  assertWritableOwnedDirectory(canonicalDataDir, canonicalStat, { source, label: 'Canonical FOLIOWEAVE_DATA_DIR' });

  const projectsRoot = path.join(canonicalDataDir, 'projects-v1');
  if (validateOptionalExistingChildDirectory(projectsRoot, canonicalDataDir, { source, label: 'projects-v1' })) {
    validateOptionalExistingChildDirectory(path.join(projectsRoot, 'source-bytes'), projectsRoot, { source, label: 'source-bytes' });
    validateOptionalExistingManifest(path.join(projectsRoot, 'workspace-v1.json'), source);
  }
  validateOptionalExistingChildDirectory(path.join(canonicalDataDir, 'agent-proposals-v1'), canonicalDataDir, { source, label: 'agent-proposals-v1' });
  validateOptionalExistingChildDirectory(path.join(canonicalDataDir, 'production-recipes-v1'), canonicalDataDir, { source, label: 'production-recipes-v1' });

  return { rawInput, source, dataDir: candidatePath, canonicalDataDir, projectsRoot };
}

export const PREFLIGHT_ERROR_MESSAGES: Readonly<Record<McpPreflightErrorCode | 'MCP_INIT_FAILED', string>> = Object.freeze({
  LEGACY_STDIO_DISABLED: 'Legacy standalone STDIO MCP server is disabled by default; set FOLIOWEAVE_ENABLE_LEGACY_STDIO_MCP=1 to opt in.',
  DATA_DIR_MALFORMED: 'FOLIOWEAVE_DATA_DIR must be a valid canonical absolute directory path.',
  DATA_DIR_NOT_ABSOLUTE: 'FOLIOWEAVE_DATA_DIR must be an absolute directory path.',
  DATA_DIR_NOT_FOUND: 'FOLIOWEAVE_DATA_DIR does not exist.',
  DATA_DIR_NOT_DIRECTORY: 'FOLIOWEAVE_DATA_DIR must be a directory.',
  DATA_DIR_SYMLINK: 'FOLIOWEAVE_DATA_DIR and its workspace entries must not be symbolic links.',
  DATA_DIR_UNOWNED: 'FOLIOWEAVE_DATA_DIR and its workspace entries must be owned by the current OS user.',
  DATA_DIR_NOT_WRITABLE: 'FOLIOWEAVE_DATA_DIR and its workspace entries must be accessible to the current OS user.',
  DATA_DIR_NOT_PRIVATE: 'FOLIOWEAVE_DATA_DIR and its workspace entries must not grant group or world permissions.',
  WORKSPACE_NOT_INITIALIZED: 'Workspace is not initialized; an existing projects-v1/workspace-v1.json is required for read-only MCP startup.',
  DATA_LEASE_CONFLICT: 'Workspace local data lease is currently held by another process or has a stale lock.',
  MCP_INIT_FAILED: 'Failed to initialize legacy STDIO MCP server.',
});

const RECOVERY_HINTS: Readonly<Record<McpPreflightErrorCode | 'MCP_INIT_FAILED', string>> = Object.freeze({
  LEGACY_STDIO_DISABLED: 'Set FOLIOWEAVE_ENABLE_LEGACY_STDIO_MCP=1 only if you explicitly intend to run the legacy standalone STDIO MCP entrypoint.',
  DATA_DIR_MALFORMED: 'Set FOLIOWEAVE_DATA_DIR to a clean canonical POSIX directory path without relative segments.',
  DATA_DIR_NOT_ABSOLUTE: 'Set FOLIOWEAVE_DATA_DIR to an absolute directory path.',
  DATA_DIR_NOT_FOUND: 'Create the workspace directory or run `bun run folioweave-setup -- setup`.',
  DATA_DIR_NOT_DIRECTORY: 'Point FOLIOWEAVE_DATA_DIR to a directory rather than a regular file.',
  DATA_DIR_SYMLINK: 'Use a real directory path without symbolic links for FOLIOWEAVE_DATA_DIR.',
  DATA_DIR_UNOWNED: 'Use a workspace directory owned by the current OS user.',
  DATA_DIR_NOT_WRITABLE: 'Ensure the workspace directory grants owner rwx (0700) permissions.',
  DATA_DIR_NOT_PRIVATE: 'Restrict workspace permissions to owner-only (`chmod 0700`) or run `bun run folioweave-setup -- doctor --fix`.',
  WORKSPACE_NOT_INITIALIZED: 'Initialize the workspace via FolioWeave or `bun run folioweave-setup -- doctor --fix`.',
  DATA_LEASE_CONFLICT: 'Stop the active FolioWeave writer process or wait for the local data lease to be released before retrying.',
  MCP_INIT_FAILED: 'Inspect the workspace manifest and runtime environment, then run `bun run folioweave-setup -- doctor`.',
});

export function formatPreflightError(error: unknown): McpStdioErrorPayload {
  if (error instanceof McpPreflightError) {
    return {
      error: 'MCP_STDIO_PREFLIGHT_FAILED',
      code: error.code,
      message: PREFLIGHT_ERROR_MESSAGES[error.code],
      envVar: error.code === 'LEGACY_STDIO_DISABLED' ? LEGACY_STDIO_MCP_OPT_IN_ENV : 'FOLIOWEAVE_DATA_DIR',
      ...(error.source ? { source: error.source } : {}),
      recoveryHint: RECOVERY_HINTS[error.code],
    };
  }
  return {
    error: 'MCP_STDIO_PREFLIGHT_FAILED',
    code: 'MCP_INIT_FAILED',
    message: PREFLIGHT_ERROR_MESSAGES.MCP_INIT_FAILED,
    envVar: 'FOLIOWEAVE_DATA_DIR',
    recoveryHint: RECOVERY_HINTS.MCP_INIT_FAILED,
  };
}
