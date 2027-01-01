import {printImageType,validPrintSignature} from './print-images.ts';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fingerprint } from './agent-proposal-store.ts';

const MAX_INBOX_FILE_BYTES = 26214400n;
const MAX_LINK_BYTES = 128n * 1024n * 1024n;
const LINK_EXTENSION_PATTERN = /\.(pdf|png|jpe?g|ai|eps|psd|tiff?)$/i;
const ALLOWED_EXTENSION_PATTERN = /\.(docx|idml|pdf|png|jpe?g|tiff?|psd|ai|eps)$/i;

interface InboxSelectionRequest {
  readonly root: string;
  readonly workspace: string;
  readonly name: string;
  readonly reference: string;
  readonly parent?: string;
}

interface ResolvedInboxSelection extends InboxSelectionRequest {
  readonly resolvedRoot: string;
}

interface VerifiedInboxRoot {
  readonly root: string;
  readonly folder: BigIntStats;
}

export interface InboxFileTarget {
  readonly root: string;
  readonly workspace: string;
  readonly name: string;
  readonly reference: string;
  readonly folders?: readonly string[];
}

export interface InboxSnapshotDigestBinding {
  readonly snapshot: string;
  readonly reference: string;
  readonly sourceSha256: string;
  readonly bindingDigest: string;
}

export function bindInboxManuscriptSnapshot(
  snapshot: string,
  reference: string,
  sourceSha256: string,
): InboxSnapshotDigestBinding {
  return {
    snapshot,
    reference,
    sourceSha256,
    bindingDigest: fingerprint(['inbox-manuscript-snapshot-v1', snapshot, reference, sourceSha256]),
  };
}

function isNormalizedAbsoluteRoot(selection: Pick<InboxSelectionRequest, 'root'>): boolean {
  if (!selection.root || !path.isAbsolute(selection.root)) return false;
  return path.resolve(selection.root) === selection.root;
}

function overlapsWorkspace(selection: Pick<InboxSelectionRequest, 'root' | 'workspace'>): boolean {
  const { root, workspace } = selection;
  return root === workspace || root.startsWith(workspace + '/') || workspace.startsWith(root + '/');
}

function isSafeInboxRootPath(selection: ResolvedInboxSelection): boolean {
  if (!isNormalizedAbsoluteRoot(selection)) return false;
  if (selection.resolvedRoot !== selection.root) return false;
  if (selection.root === path.parse(selection.root).root) return false;
  return !overlapsWorkspace(selection);
}

function isAllowedInboxFilename(selection: Pick<InboxSelectionRequest, 'name'>, pattern: RegExp): boolean {
  const { name } = selection;
  if (name !== path.basename(name) || name.includes('\\') || name.trim() !== name) return false;
  if (name.startsWith('.') || name.startsWith('~$')) return false;
  return pattern.test(name);
}

function isOwnedSafeDirectory(stat: BigIntStats, expectedUid: bigint): boolean {
  return stat.isDirectory() && stat.uid === expectedUid && (stat.mode & 0o022n) === 0n;
}

function isValidOpenFileStat(info: BigIntStats, folder: BigIntStats, limit: bigint): boolean {
  if (!info.isFile() || info.nlink !== 1n) return false;
  if (info.dev !== folder.dev || info.uid !== folder.uid) return false;
  return info.size > 0n && info.size <= limit;
}

function isSafeFolderSegment(segment: string): boolean {
  return Boolean(segment && segment.trim() === segment && !/^(?:\.|~\$)|[\x00-\x1f\x7f-\x9f/\\]/.test(segment));
}

export async function inboxParent(root: string, folders: readonly string[]) {
  if (folders.length > 7) throw new Error('INBOX_LIMIT');
  let dir = root;
  const chain: string[][] = [];
  const base = await lstat(root, { bigint: true });
  const expectedUid = BigInt(process.getuid!());
  for (const segment of ['', ...folders]) {
    if (chain.length && !isSafeFolderSegment(segment)) throw new Error('UNSAFE_INBOX');
    dir = path.join(dir, segment);
    const stat = await lstat(dir, { bigint: true });
    const sameFs = stat.dev === base.dev && (await realpath(dir)) === dir;
    if (!isOwnedSafeDirectory(stat, expectedUid) || !sameFs) throw new Error('UNSAFE_INBOX');
    chain.push([segment, String(stat.dev), String(stat.ino)]);
  }
  return { dir, identity: fingerprint(chain) };
}

export function computeOpenFileReference(
  selection: Pick<InboxSelectionRequest, 'name'>,
  info: BigIntStats,
  parent?: string,
): string {
  return fingerprint([
    ...(parent ? [parent] : []),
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
  limit: bigint,
): Promise<number> {
  const info = await file.stat({ bigint: true });
  if (!isValidOpenFileStat(info, verifiedRoot.folder, limit)) {
    throw new Error('INBOX_SOURCE_CHANGED');
  }
  if (computeOpenFileReference(selection, info, selection.parent) !== selection.reference) {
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

async function validateInboxSelection(selection: InboxSelectionRequest, pattern: RegExp): Promise<VerifiedInboxRoot> {
  if (!isNormalizedAbsoluteRoot(selection)) {
    throw new Error('INVALID_INBOX_SELECTION');
  }
  const resolvedRoot = await realpath(selection.root);
  if (!isSafeInboxRootPath({ ...selection, resolvedRoot })) {
    throw new Error('INVALID_INBOX_SELECTION');
  }
  if (!isAllowedInboxFilename(selection, pattern)) {
    throw new Error('INVALID_INBOX_SELECTION');
  }
  const folder = await lstat(selection.root, { bigint: true });
  if (!isOwnedSafeDirectory(folder, BigInt(process.getuid!()))) {
    throw new Error('UNSAFE_INBOX');
  }
  return { root: selection.root, folder };
}

async function withInboxFile<T>(
  pattern: RegExp,
  limit: bigint,
  read: (file: FileHandle, size: number) => Promise<T>,
  target: InboxFileTarget,
): Promise<T> {
  const folders = target.folders ?? [];
  const selection: InboxSelectionRequest = {
    root: target.root,
    workspace: target.workspace,
    name: target.name,
    reference: target.reference,
  };
  const verifiedRoot = await validateInboxSelection(selection, pattern);
  const parent = await inboxParent(target.root, folders);
  const bound = { ...selection, parent: folders.length ? parent.identity : undefined };
  const file = await open(
    path.join(parent.dir, target.name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const size = await verifyOpenFileIdentity(file, verifiedRoot, bound, limit);
    const result = await read(file, size);
    await verifyOpenFileIdentity(file, verifiedRoot, bound, limit);
    if ((await inboxParent(target.root, folders)).identity !== parent.identity) throw new Error('INBOX_CHANGED');
    await verifyInboxRootUnchanged(verifiedRoot);
    return result;
  } finally {
    await file.close();
  }
}

export async function readInboxSelection(
  root: string, workspace: string, name: string, reference: string, folders: readonly string[] = [],
) {
  const bytes = await withInboxFile(ALLOWED_EXTENSION_PATTERN, MAX_INBOX_FILE_BYTES, readAllBytes, {
    root, workspace, name, reference, folders,
  });
  const printMime=printImageType(name);
  if(printMime && !validPrintSignature(printMime,bytes)) throw Error('INVALID_PRINT_IMAGE_SIGNATURE');
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export async function readInboxSelectionBound(
  target: InboxFileTarget,
  expectedSha256?: string,
) {
  const loaded = await readInboxSelection(
    target.root, target.workspace, target.name, target.reference, target.folders ?? [],
  );
  if (expectedSha256 && loaded.sha256 !== expectedSha256.toLowerCase()) {
    throw new Error('INBOX_SOURCE_CHANGED');
  }
  return loaded;
}

async function hashLink(file: FileHandle, size: number) {
  const digest = createHash('sha256');
  const buffer = Buffer.alloc(Math.min(size, 256 * 1024));
  for (let pos = 0; pos < size;) {
    const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, size - pos), pos);
    if (!bytesRead) throw new Error('INBOX_SOURCE_CHANGED');
    digest.update(buffer.subarray(0, bytesRead));
    pos += bytesRead;
  }
  const stat = await file.stat({ bigint: true });
  return { sha256: digest.digest('hex'), mtimeNs: String(stat.mtimeNs), size };
}

export function fingerprintInboxLink(
  root: string, workspace: string, name: string, reference: string, folders: readonly string[],
) {
  return withInboxFile(LINK_EXTENSION_PATTERN, MAX_LINK_BYTES, hashLink, {
    root, workspace, name, reference, folders,
  });
}

// Native layouts are fingerprinted as opaque data. This does not enable INDD import.
export function fingerprintInboxLayout(
  root: string, workspace: string, name: string, reference: string, folders: readonly string[],
) {
  return withInboxFile(/\.(indd|idml)$/i, MAX_LINK_BYTES, hashLink, {
    root, workspace, name, reference, folders,
  });
}

export function readInboxLayout(target: InboxFileTarget) {
  return withInboxFile(/\.(indd|idml)$/i, MAX_LINK_BYTES, readAllBytes, target);
}
