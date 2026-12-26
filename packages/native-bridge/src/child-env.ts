export const DEFAULT_SCRUBBED_CHILD_PATH = '/usr/bin:/bin';

const FORBIDDEN_ENV_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Builds a minimal, scrubbed environment object for child processes spawned by
 * native-bridge helpers. Defaults to `{ PATH: '/usr/bin:/bin' }` and never
 * copies any `FOLIOWEAVE_*` variable (including `FOLIOWEAVE_APPROVAL_HMAC_KEY`),
 * even if explicitly listed in `allowedKeys`.
 */
export function buildScrubbedChildEnv(
  allowedKeys?: readonly string[],
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  if (allowedKeys === undefined) {
    return { PATH: DEFAULT_SCRUBBED_CHILD_PATH };
  }
  const env: Record<string, string> = {};
  for (const key of allowedKeys) {
    if (typeof key !== 'string' || key.length === 0) continue;
    if (FORBIDDEN_ENV_KEYS.has(key) || key.toUpperCase().startsWith('FOLIOWEAVE_')) continue;
    if (Object.prototype.hasOwnProperty.call(sourceEnv, key)) {
      const value = sourceEnv[key];
      if (typeof value === 'string') {
        env[key] = value;
      }
    }
  }
  return env;
}
