import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { ProposalHash } from '../../../packages/contracts/src/agent-proposals.ts';
import { fencedLinkNewFile } from '../fenced-persistence.ts';
import { parseUniqueJsonObject } from '../strict-json-object.ts';
import { assertWriterFencePolicy, type WriterFencePolicy } from '../writer-authority.ts';
import { readBounded, sha256Hex } from './delivery-files.ts';

export type ProfileStorage =
  | { root: string; writable: false; inbox?: string; fencePolicy?: undefined }
  | { root: string; writable: true; inbox?: string; fencePolicy: WriterFencePolicy };
type Kind = 'profile' | 'draft';
const folder = 'publication-profiles-v1';
const limit = 16 * 1024 * 1024;

async function privateDirectory(dir: string) {
  const stat = await lstat(dir);
  const privateOwner = stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
  if (!stat.isDirectory() || !privateOwner) throw new Error('UNSAFE_PROFILE_DIRECTORY');
  if (await realpath(dir) !== dir) throw new Error('UNSAFE_PROFILE_DIRECTORY');
  return dir;
}

async function localDirectory(storage: ProfileStorage, create: boolean) {
  const dir = join(await privateDirectory(storage.root), folder);
  if (create) {
    await mkdir(dir, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  return privateDirectory(dir);
}

async function inboxDirectory({ root, inbox }: ProfileStorage) {
  if (!inbox || inbox === root) throw new Error('UNSAFE_PROFILE_INBOX');
  if (inbox.startsWith(root + sep) || root.startsWith(inbox + sep)) {
    throw new Error('UNSAFE_PROFILE_INBOX');
  }
  return privateDirectory(inbox);
}

function basename(kind: Kind, hash: string) {
  return kind + '-' + ProposalHash.parse(hash) + '.json';
}

async function verifiedBytes(path: string, hash: string) {
  if ((await lstat(path)).mode & 0o077) throw new Error('UNSAFE_PROFILE_FILE');
  const bytes = await readBounded({ path, limit });
  if (sha256Hex(bytes) !== hash) throw new Error('PROFILE_FILE_CHANGED');
  return bytes;
}

function parse(bytes: Buffer) {
  return parseUniqueJsonObject(bytes, { maxBytes: limit, maxDepth: 24, maxNodes: 500_000 });
}

export async function readProfileFile(
  storage: ProfileStorage, kind: Kind, hash: string, source: 'local' | 'inbox' = 'local',
) {
  const dir = source === 'inbox' ? await inboxDirectory(storage) : await localDirectory(storage, false);
  return parse(await verifiedBytes(join(dir, basename(kind, hash)), hash));
}

// Publish complete content-addressed files once. Never replace a prior export
// or accept an existing file with different bytes, ownership or permissions.
export async function persistProfileFile(
  storage: ProfileStorage,
  kind: Kind,
  record: unknown,
  fencePolicy: WriterFencePolicy,
) {
  if (!storage.writable) throw new Error('PROFILE_STORAGE_READ_ONLY');
  assertWriterFencePolicy(fencePolicy);
  const bytes = Buffer.from(JSON.stringify(record));
  parse(bytes);
  const hash = sha256Hex(bytes);
  const dir = await localDirectory(storage, true);
  const name = basename(kind, hash);
  const targetPath = join(dir, name);
  const tempPath = join(dir, '.' + randomUUID());
  await fencedLinkNewFile({
    targetPath,
    tempPath,
    content: bytes,
    directoryPath: dir,
    fencePolicy,
    mode: 0o600,
    ignoreEexist: true,
  });
  await verifiedBytes(targetPath, hash);
  return { hash, fileName: name, sizeBytes: bytes.length, validationStatus: 'structural-draft' as const };
}
