import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const KEY_BYTES = 32;
const FENCED_KEY_FINGERPRINT_DOMAIN = 'FolioWeave/fenced-approval-key-v1\0';

/** Computes a non-reversible, domain-separated SHA-256 fingerprint for restore-time key fencing. */
export function computeApprovalKeyFingerprint(key: string): string {
  return crypto.createHash('sha256').update(FENCED_KEY_FINGERPRINT_DOMAIN, 'utf8').update(key, 'utf8').digest('hex');
}

type ApprovalPathOwnerKind = 'ancestor-directory' | 'private-directory' | 'key-file';

/** Root-owned system ancestors and the current user are trusted; private roots and key files must belong to this process user. */
export function isTrustedApprovalPathOwner(
  actualUid: number,
  processUid: number | undefined,
  kind: ApprovalPathOwnerKind,
): boolean {
  if (processUid === undefined) return false;
  if (kind === 'ancestor-directory') return actualUid === 0 || actualUid === processUid;
  return actualUid === processUid;
}

async function assertTrustedDirectoryChain(directoryPath: string, requirePrivateLeaf = true): Promise<void> {
  const absolute = await realpath(path.resolve(directoryPath));
  const parts: string[] = [];
  let cursor = absolute;
  while (cursor !== path.dirname(cursor)) {
    parts.unshift(cursor);
    cursor = path.dirname(cursor);
  }
  parts.unshift(cursor);
  const owner = typeof process.getuid === 'function' ? process.getuid() : undefined;
  for (const [index, directory] of parts.entries()) {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error('APPROVAL_HMAC_KEY_DIRECTORY_CHAIN_UNTRUSTED');
    }
    const isPrivateLeaf = requirePrivateLeaf && index === parts.length - 1;
    const stickyRootDirectory = !isPrivateLeaf && info.uid === 0 && (info.mode & 0o1000) !== 0;
    if ((info.mode & 0o022) !== 0 && !stickyRootDirectory) {
      throw new Error('APPROVAL_HMAC_KEY_DIRECTORY_CHAIN_UNTRUSTED');
    }
    if (isPrivateLeaf && (info.mode & 0o077) !== 0) {
      throw new Error('APPROVAL_HMAC_KEY_ROOT_NOT_PRIVATE_DIRECTORY');
    }
    if (isPrivateLeaf && owner !== undefined && info.uid !== owner) {
      throw new Error('APPROVAL_HMAC_KEY_DIRECTORY_OWNER_UNTRUSTED');
    }
    const ownerKind = isPrivateLeaf ? 'private-directory' : 'ancestor-directory';
    if (!isTrustedApprovalPathOwner(info.uid, owner, ownerKind)) {
      throw new Error(isPrivateLeaf ? 'APPROVAL_HMAC_KEY_DIRECTORY_OWNER_UNTRUSTED' : 'APPROVAL_HMAC_KEY_DIRECTORY_CHAIN_UNTRUSTED');
    }
  }
}

function validateKey(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0) return undefined;
  if (Buffer.byteLength(value, 'utf8') < KEY_BYTES) throw new Error('APPROVAL_HMAC_KEY_TOO_SHORT');
  return value;
}

export async function loadNativeApprovalKey(options: {
  envKey?: string;
  keyFile?: string;
  dataRoot?: string;
} = {}): Promise<string | undefined> {
  const envKey = validateKey(options.envKey ?? process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY);
  const defaultRoot = path.resolve(process.env.FOLIOWEAVE_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'folioweave'));
  const keyFile = options.keyFile ?? process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE ??
    path.join(path.resolve(options.dataRoot ?? defaultRoot), 'native-approval-hmac.key');
  const requested = path.resolve(keyFile);
  const trustedParent = await realpath(path.dirname(requested)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (trustedParent) await assertTrustedDirectoryChain(trustedParent);
  const absolute = trustedParent ? path.join(trustedParent, path.basename(requested)) : requested;
  const before = await lstat(absolute).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!before) return envKey;
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0) {
    throw new Error('APPROVAL_HMAC_KEY_FILE_NOT_PRIVATE_REGULAR');
  }
  const processUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (!isTrustedApprovalPathOwner(before.uid, processUid, 'key-file')) {
    throw new Error('APPROVAL_HMAC_KEY_FILE_OWNER_UNTRUSTED');
  }
  let handle;
  try {
    handle = await open(absolute, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || (opened.mode & 0o077) !== 0 ||
        !isTrustedApprovalPathOwner(opened.uid, processUid, 'key-file') ||
        before.dev !== opened.dev || before.ino !== opened.ino || opened.size > 1024) {
      throw new Error('APPROVAL_HMAC_KEY_FILE_CHANGED_OR_UNSAFE');
    }
    const bytes = await handle.readFile();
    const current = await handle.stat();
    if (current.dev !== opened.dev || current.ino !== opened.ino || current.size !== opened.size) {
      throw new Error('APPROVAL_HMAC_KEY_FILE_CHANGED_DURING_READ');
    }
    const fileKey = validateKey(bytes.toString('utf8').trim());
    if (!fileKey) throw new Error('APPROVAL_HMAC_KEY_FILE_EMPTY');
    if (envKey && (Buffer.byteLength(envKey) !== Buffer.byteLength(fileKey) ||
        !crypto.timingSafeEqual(Buffer.from(envKey), Buffer.from(fileKey)))) {
      throw new Error('APPROVAL_HMAC_KEY_CONFIGURATION_CONFLICT');
    }
    return fileKey;
  } finally {
    await handle?.close();
  }
}

export async function initializeNativeApprovalKey(dataRoot: string): Promise<string> {
  if (process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY || process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE) {
    throw new Error('APPROVAL_HMAC_KEY_INITIALIZATION_CONFLICTS_WITH_CONFIGURED_TRUST_ROOT');
  }
  const requestedRoot = path.resolve(dataRoot);
  // Validate the existing path before mkdir so an unsafe configured root is never modified.
  let existingAncestor = requestedRoot;
  while (true) {
    try {
      existingAncestor = await realpath(existingAncestor);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(existingAncestor);
      if (parent === existingAncestor) throw new Error('APPROVAL_HMAC_KEY_TRUST_ROOT_UNAVAILABLE');
      existingAncestor = parent;
    }
  }
  await assertTrustedDirectoryChain(existingAncestor, false);
  await mkdir(requestedRoot, { recursive: true, mode: 0o700 });
  const root = await realpath(requestedRoot);
  await assertTrustedDirectoryChain(root);
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o077) !== 0) {
    throw new Error('APPROVAL_HMAC_KEY_ROOT_NOT_PRIVATE_DIRECTORY');
  }
  const keyPath = path.join(root, 'native-approval-hmac.key');
  const key = crypto.randomBytes(KEY_BYTES);
  let handle;
  try {
    handle = await open(keyPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('APPROVAL_HMAC_KEY_ALREADY_EXISTS');
    throw error;
  }
  try {
    await handle.writeFile(`${key.toString('base64')}\n`, { encoding: 'utf8' });
    await handle.sync();
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
  const directory = await open(root, fsConstants.O_RDONLY);
  try { await directory.sync(); } finally { await directory.close(); }
  return keyPath;
}
