import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fingerprint } from './agent-proposal-store.ts';

const MAX_INBOX_FILE_BYTES = 26214400n;
const ALLOWED_EXTENSION_PATTERN = /\.(docx|idml|pdf|png|jpe?g)$/i;

interface InboxSelectionRequest {
  readonly root: string;
  readonly workspace: string;
  readonly name: string;
  readonly reference: string;
}

interface ResolvedInboxSelection extends InboxSelectionRequest {
  readonly resolvedRoot: string;
}

interface VerifiedInboxRoot {
  readonly root: string;
  readonly folder: BigIntStats;
}

function isNormalizedAbsoluteRoot(selection: Pick<InboxSelectionRequest, 'root'>): boolean {
  if (!selection.root) return false;
  if (!path.isAbsolute(selection.root)) return false;
  return path.resolve(selection.root) === selection.root;
}

function overlapsWorkspace(selection: Pick<InboxSelectionRequest, 'root' | 'workspace'>): boolean {
  if (selection.root === selection.workspace) return true;
  if (selection.root.startsWith(selection.workspace + '/')) return true;
  return selection.workspace.startsWith(selection.root + '/');
}

function isSafeInboxRootPath(selection: ResolvedInboxSelection): boolean {
  if (!isNormalizedAbsoluteRoot(selection)) return false;
  if (selection.resolvedRoot !== selection.root) return false;
  if (selection.root === path.parse(selection.root).root) return false;
  return !overlapsWorkspace(selection);
}

function isAllowedInboxFilename(selection: Pick<InboxSelectionRequest, 'name'>): boolean {
  const { name } = selection;
  if (name !== path.basename(name)) return false;
  if (name.includes('\\') || name.trim() !== name) return false;
  if (name.startsWith('.') || name.startsWith('~$')) return false;
  return ALLOWED_EXTENSION_PATTERN.test(name);
}

function isOwnedSafeDirectory(stat: BigIntStats, expectedUid: bigint): boolean {
  return stat.isDirectory() && stat.uid === expectedUid && (stat.mode & 0o022n) === 0n;
}

function isValidOpenFileStat(info: BigIntStats, folder: BigIntStats): boolean {
  if (!info.isFile() || info.nlink !== 1n) return false;
  if (info.dev !== folder.dev || info.uid !== folder.uid) return false;
  return info.size > 0n && info.size <= MAX_INBOX_FILE_BYTES;
}

function computeOpenFileReference(
  selection: Pick<InboxSelectionRequest, 'name'>,
  info: BigIntStats,
): string {
  return fingerprint([
    selection.name,
    String(info.dev),
    String(info.ino),
    String(info.size),
    String(info.mtimeNs),
    String(info.ctimeNs),
  ]);
}

async function verifyOpenFileIdentity(
  file: FileHandle,
  verifiedRoot: VerifiedInboxRoot,
  selection: InboxSelectionRequest,
): Promise<number> {
  const info = await file.stat({ bigint: true });
  if (!isValidOpenFileStat(info, verifiedRoot.folder)) {
    throw new Error('INBOX_SOURCE_CHANGED');
  }
  if (computeOpenFileReference(selection, info) !== selection.reference) {
    throw new Error('INBOX_SOURCE_CHANGED');
  }
  return Number(info.size);
}

async function readAllBytes(file: FileHandle, size: number): Promise<Buffer> {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
    if (!bytesRead) throw new Error('INBOX_SOURCE_CHANGED');
    offset += bytesRead;
  }
  return bytes;
}

async function verifyInboxRootUnchanged(verifiedRoot: VerifiedInboxRoot): Promise<void> {
  const after = await lstat(verifiedRoot.root, { bigint: true });
  const sameDirectory =
    after.dev === verifiedRoot.folder.dev &&
    after.ino === verifiedRoot.folder.ino &&
    isOwnedSafeDirectory(after, verifiedRoot.folder.uid);
  if (!sameDirectory || (await realpath(verifiedRoot.root)) !== verifiedRoot.root) {
    throw new Error('INBOX_CHANGED');
  }
}

async function validateInboxSelection(selection: InboxSelectionRequest): Promise<VerifiedInboxRoot> {
  if (!isNormalizedAbsoluteRoot(selection)) {
    throw new Error('INVALID_INBOX_SELECTION');
  }
  const resolvedRoot = await realpath(selection.root);
  if (!isSafeInboxRootPath({ ...selection, resolvedRoot })) {
    throw new Error('INVALID_INBOX_SELECTION');
  }
  if (!isAllowedInboxFilename(selection)) {
    throw new Error('INVALID_INBOX_SELECTION');
  }
  const folder = await lstat(selection.root, { bigint: true });
  if (!isOwnedSafeDirectory(folder, BigInt(process.getuid!()))) {
    throw new Error('UNSAFE_INBOX');
  }
  return { root: selection.root, folder };
}

export async function readInboxSelection(
  root: string,
  workspace: string,
  name: string,
  reference: string,
) {
  const selection: InboxSelectionRequest = { root, workspace, name, reference };
  const verifiedRoot = await validateInboxSelection(selection);
  const file = await open(
    path.join(root, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const size = await verifyOpenFileIdentity(file, verifiedRoot, selection);
    const bytes = await readAllBytes(file, size);
    await verifyOpenFileIdentity(file, verifiedRoot, selection);
    await verifyInboxRootUnchanged(verifiedRoot);
    return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  } finally {
    await file.close();
  }
}
