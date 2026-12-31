import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fencedPublishImmutableFile } from './fenced-persistence.ts';
import { assertWriterFenceToken, type WriterFenceToken } from './writer-authority.ts';

export interface MaterializeExecutionInputOptions {
  fenceToken?: WriterFenceToken;
  onBeforeLink?: (tempPath: string) => void | Promise<void>;
}

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const unsafe = (): never => { throw new Error('EXECUTION_INPUT_UNSAFE'); };

async function privateDirectory(path: string): Promise<void> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
      await realpath(path) !== path) unsafe();
}

async function verifyFile(path: string, expected: string, size: number): Promise<void> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o277) !== 0 ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid()) || stat.size !== size) unsafe();
    if (hash(await file.readFile()) !== expected) unsafe();
    const named = await lstat(path);
    if (named.isSymbolicLink() || named.dev !== stat.dev || named.ino !== stat.ino) unsafe();
  } finally { await file.close(); }
}

/** Materialize only server-resolved, digest-checked bytes. Never replace an existing input. */
export async function materializeExecutionInput(
  dataRoot: string,
  bytes: Buffer,
  sha256: string,
  extension: 'docx' | 'idml',
  options?: MaterializeExecutionInputOptions,
): Promise<string> {
  assertWriterFenceToken(options?.fenceToken);
  if (!isAbsolute(dataRoot) || resolve(dataRoot) !== dataRoot || !/^[a-f0-9]{64}$/.test(sha256) ||
      !['docx', 'idml'].includes(extension) || !Buffer.isBuffer(bytes) || hash(bytes) !== sha256) unsafe();
  await privateDirectory(dataRoot);
  const directory = join(dataRoot, 'execution-inputs-v1');
  await mkdir(directory, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'EEXIST') throw e; });
  await privateDirectory(directory);
  const target = join(directory, sha256 + '.' + extension);
  const temporary = join(directory, '.input-' + randomUUID());
  await fencedPublishImmutableFile({
    targetPath: target,
    tempPath: temporary,
    content: bytes,
    directoryPath: directory,
    fenceToken: options?.fenceToken,
    allowExistingTarget: true,
    onBeforeLink: options?.onBeforeLink,
  });
  await verifyFile(target, sha256, bytes.length);
  return target;
}
