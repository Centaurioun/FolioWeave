import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

type FileStat = Awaited<ReturnType<Awaited<ReturnType<typeof open>>['stat']>>;

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isSafeNativeArtifactStat(params: { stat: FileStat; limit: number }): boolean {
  const { stat, limit } = params;
  if (!stat.isFile() || stat.nlink !== 1) return false;
  return stat.uid === process.getuid?.() && stat.size <= limit;
}

async function readExactHandleBytes(params: {
  handle: Awaited<ReturnType<typeof open>>;
  size: number;
}): Promise<Buffer> {
  const data = Buffer.alloc(params.size);
  let offset = 0;
  while (offset < data.length) {
    const { bytesRead } = await params.handle.read(data, offset, data.length - offset, offset);
    if (!bytesRead) throw new Error('SHORT_NATIVE_READ');
    offset += bytesRead;
  }
  return data;
}

export async function readBounded(spec: { path: string; limit: number; captureTime?: (ms:number) => void }): Promise<Buffer> {
  const handle = await open(spec.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!isSafeNativeArtifactStat({ stat, limit: spec.limit })) {
      throw new Error('INVALID_NATIVE_ARTIFACT');
    }
    const data = await readExactHandleBytes({ handle, size: stat.size });
    const after = await handle.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error('NATIVE_SIZE_CHANGED');
    spec.captureTime?.(Math.round(stat.mtimeMs));
    return data;
  } finally {
    await handle.close();
  }
}

export function verifyArtifactDigestAndSize(spec: { bytes: Buffer; sha256: string; size?: number }): void {
  if (spec.size !== undefined && spec.bytes.length !== spec.size) {
    throw new Error('NATIVE_ARTIFACT_CHANGED');
  }
  if (sha256Hex(spec.bytes) !== spec.sha256) {
    throw new Error('NATIVE_ARTIFACT_CHANGED');
  }
}
