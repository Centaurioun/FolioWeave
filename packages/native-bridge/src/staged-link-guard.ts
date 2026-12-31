import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { imageName, ImageInstruction, type NativeImages } from './issue-images.ts';

export type StagedLinkRepairs = { restored: number; datesReset: number };
type Stamp = { identity: string; time: bigint };
type Asset = { path: string; bytes: Buffer; digest: string };
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function directoryIdentity(dir: string) {
  const info = await lstat(dir, { bigint: true });
  if (!info.isDirectory() || (info.mode & 0o077n) || info.uid !== BigInt(process.getuid!()) ||
      await realpath(dir) !== dir) throw new Error('UNSAFE_IMAGE_DIRECTORY');
  return [info.dev, info.ino, info.birthtimeNs].join('/');
}

async function stamp(handle: FileHandle, asset: Asset): Promise<Stamp> {
  const info = await handle.stat({ bigint: true });
  const safe = info.isFile() && info.nlink === 1n && info.uid === BigInt(process.getuid!()) &&
    (info.mode & 0o777n) === 0o400n && info.size === BigInt(asset.bytes.length);
  if (!safe) throw new Error('IMAGE_CHANGED');
  const hash = createHash('sha256');
  for await (const chunk of handle.createReadStream({autoClose:false, start:0})) hash.update(chunk);
  if (hash.digest('hex') !== asset.digest) throw new Error('IMAGE_BYTES_CHANGED');
  const after = await lstat(asset.path, {bigint:true});
  if (after.ino !== info.ino || after.dev !== info.dev || after.ctimeNs !== info.ctimeNs)
    throw new Error('IMAGE_CHANGED');
  // macOS can lower birthtime when mtime moves back. Use inode and verified bytes.
  return {identity: [info.dev,info.ino].join('/'), time: info.mtimeNs};
}

async function openAsset(asset: Asset, allowMissing: boolean) {
  try {
    return await open(asset.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function measure(asset: Asset) {
  const file = await openAsset(asset,false);
  if (!file) throw new Error('IMAGE_MISSING');
  try { return await stamp(file,asset); } finally { await file.close(); }
}

async function reconcile(asset: Asset, expected: Stamp, repairs: StagedLinkRepairs) {
  const file = await openAsset(asset,true);
  const date = new Date(Number(expected.time / 1000000n));
  if (!file) {
    if (digest(asset.bytes) !== asset.digest) throw new Error('IMAGE_BYTES_CHANGED');
    const copy = await open(asset.path,'wx',0o400);
    try {
      await copy.writeFile(asset.bytes);
      await copy.utimes(date,date);
      await copy.sync();
    } finally { await copy.close(); }
    repairs.restored++;
  } else {
    try {
      const current = await stamp(file,asset);
      if (current.identity !== expected.identity) throw new Error('IMAGE_REPLACED');
      if (current.time === expected.time) return expected;
      await file.utimes(date,date);
      repairs.datesReset++;
    } finally { await file.close(); }
  }
  const observed = await measure(asset);
  if (observed.time !== expected.time) throw new Error('LINK_DATE_CHANGED');
  return observed;
}

// Only the private Links directory newly staged for this job is eligible.
// Never follow document URIs, search for a replacement, or change a source.
export async function guardStagedLinks(runDir: string, images: NativeImages) {
  const dir = join(runDir,'Links');
  const folder = await directoryIdentity(dir);
  const checkFolder = async () => {
    if (await directoryIdentity(dir) !== folder) throw new Error('IMAGE_DIRECTORY_REPLACED');
  };
  const entries = new Map<string,{asset:Asset; expected:Stamp}>();
  for (const row of images.instructions) {
    const item = ImageInstruction.parse(row);
    const name = imageName(item);
    if (entries.has(name)) continue;
    const bytes = images.assets.get(item.sha256);
    if (!bytes || digest(bytes) !== item.sha256) throw new Error('IMAGE_BYTES_CHANGED');
    const asset = {path:join(dir,name),bytes,digest:item.sha256};
    const expected = await measure(asset);
    if (expected.time % 2000000000n !== 0n) throw new Error('LINK_DATE_CHANGED');
    entries.set(name,{asset,expected});
  }
  async function verify() {
    await checkFolder();
    for (const {asset,expected} of entries.values()) {
      const observed = await measure(asset);
      if (observed.identity !== expected.identity || observed.time !== expected.time) throw new Error('IMAGE_CHANGED');
    }
    await checkFolder();
  }
  return {
    runDir,
    verify,
    async beforeReopen() {
      const repairs = {restored:0,datesReset:0};
      for (const entry of entries.values()) {
        await checkFolder();
        entry.expected = await reconcile(entry.asset,entry.expected,repairs);
      }
      await verify();
      return repairs;
    },
  };
}
