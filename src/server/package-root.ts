import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Resolves the FolioWeave package root from a module URL for both source
 * execution (`src/server/package-root.ts`) and bundled `dist-server/*.js`
 * outputs.
 */
export function resolvePackageRoot(moduleUrl: string | URL = import.meta.url): string {
  const moduleDir = path.dirname(fileURLToPath(moduleUrl));
  if (path.basename(moduleDir) === 'dist-server') {
    return path.resolve(moduleDir, '..');
  }
  return path.resolve(moduleDir, '../..');
}

export const PACKAGE_ROOT = resolvePackageRoot();

export function resolvePackagePath(...segments: string[]): string {
  return path.resolve(PACKAGE_ROOT, ...segments);
}
