import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_API_TOKEN_HEADER, isWellFormedLocalApiToken } from '../../src/server/local-api-token.ts';

function defaultDataRoot(): string {
  return path.resolve(process.env.FOLIOWEAVE_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'folioweave'));
}

/** Reads only the active private token file documented for local CLI clients. */
export async function readLocalApiToken(dataRoot = defaultDataRoot()): Promise<string> {
  const tokenPath = path.join(path.resolve(dataRoot), 'local-api-token');
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const before = await lstat(tokenPath);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0 ||
        (typeof process.getuid === 'function' && before.uid !== process.getuid())) {
      throw new Error('unsafe token file');
    }
    file = await open(tokenPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await file.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1 ||
        (opened.mode & 0o077) !== 0 || opened.size < 32 || opened.size > 130 ||
        (typeof process.getuid === 'function' && opened.uid !== process.getuid())) {
      throw new Error('unsafe token file');
    }
    const contents = await file.readFile({ encoding: 'utf8' });
    const token = contents.endsWith('\n') ? contents.slice(0, -1) : contents;
    if (!isWellFormedLocalApiToken(token)) throw new Error('invalid token');
    return token;
  } catch {
    throw new Error('The active local API token is unavailable or unsafe; start the local server and check its configured data root.');
  } finally {
    await file?.close();
  }
}

export async function localApiTokenHeader(dataRoot?: string): Promise<Record<string, string>> {
  return { [LOCAL_API_TOKEN_HEADER]: await readLocalApiToken(dataRoot) };
}
