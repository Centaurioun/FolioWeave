import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Return true only when argv identifies this loaded file after path resolution. */
export function isDirectEntrypoint(
  argvPath: string | undefined,
  moduleUrl: string,
  cwd = process.cwd(),
): boolean {
  if (!argvPath) return false;
  try {
    const invokedPath = realpathSync(path.resolve(cwd, argvPath));
    const loadedPath = realpathSync(fileURLToPath(moduleUrl));
    return invokedPath === loadedPath;
  } catch {
    return false;
  }
}
