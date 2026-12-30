import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fingerprint } from './agent-proposal-store.ts';

export async function readInboxSelection(root: string, workspace: string, name: string, reference: string) {
  if (!root || !path.isAbsolute(root) || path.resolve(root) !== root || await realpath(root) !== root ||
      root === path.parse(root).root || root === workspace || root.startsWith(workspace + '/') ||
      workspace.startsWith(root + '/') || name !== path.basename(name) || name.includes('\\') ||
      name.startsWith('.') || name.startsWith('~$') || name.trim() !== name ||
      !/\.(docx|idml|pdf|png|jpe?g)$/i.test(name)) throw new Error('INVALID_INBOX_SELECTION');
  const folder = await lstat(root, { bigint: true });
  if (!folder.isDirectory() || folder.uid !== BigInt(process.getuid!()) || (folder.mode & 0o022n)) {
    throw new Error('UNSAFE_INBOX');
  }
  const file = await open(path.join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const identify = async () => {
      const info = await file.stat({ bigint: true });
      if (!info.isFile() || info.dev !== folder.dev || info.uid !== folder.uid || info.nlink !== 1n ||
          info.size <= 0n || info.size > 26214400n ||
          fingerprint([name, String(info.dev), String(info.ino), String(info.size),
            String(info.mtimeNs), String(info.ctimeNs)]) !== reference) throw new Error('INBOX_SOURCE_CHANGED');
      return Number(info.size);
    };
    const bytes = Buffer.alloc(await identify());
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('INBOX_SOURCE_CHANGED');
      offset += bytesRead;
    }
    await identify();
    const after = await lstat(root, { bigint: true });
    if (after.dev !== folder.dev || after.ino !== folder.ino || !after.isDirectory() ||
        after.uid !== folder.uid || (after.mode & 0o022n) || await realpath(root) !== root) throw new Error('INBOX_CHANGED');
    return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  } finally { await file.close(); }
}
