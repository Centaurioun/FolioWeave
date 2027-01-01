import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CWD_FALLBACK_ENV_VAR = 'FOLIOWEAVE_USE_CWD_FALLBACK';

export interface RuntimePathResolutionOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  moduleUrl?: string;
  sourceRelativeToRoot?: string;
}

export function isCwdFallbackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[CWD_FALLBACK_ENV_VAR] === '1';
}

export function resolvePackageRootFromModuleUrl(
  moduleUrl: string = import.meta.url,
  sourceRelativeToRoot: string = '../..',
): string {
  const moduleDir = path.dirname(fileURLToPath(moduleUrl));
  if (path.basename(moduleDir) === 'dist-server') {
    return path.resolve(moduleDir, '..');
  }
  return path.resolve(moduleDir, sourceRelativeToRoot);
}

export function resolveRuntimeBaseDir(options?: RuntimePathResolutionOptions): string {
  const opts = options ?? {};
  const env = opts.env ?? process.env;
  if (isCwdFallbackEnabled(env)) {
    return path.resolve(opts.cwd ?? process.cwd());
  }
  return resolvePackageRootFromModuleUrl(
    opts.moduleUrl ?? import.meta.url,
    opts.sourceRelativeToRoot ?? '../..',
  );
}

export function resolveRuntimePath(
  segments: readonly string[],
  options?: RuntimePathResolutionOptions,
): string {
  return path.resolve(resolveRuntimeBaseDir(options), ...segments);
}
