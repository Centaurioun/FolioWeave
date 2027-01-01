import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  ReadBindingSchema, ReadIdentitySchema, type ReadBinding, type ReadIdentity, type TrustedReadChannel,
} from './read-contract.ts';

const DEFAULT_TTL_MS = 300_000;
const MAX_TTL_MS = 86_400_000;
export const DEFAULT_MAX_SESSIONS = 1024;

/** In-memory host authority. Only the host receives the issue and revoke methods. */
export function createReadSessionAuthority(options: {
  binding: ReadBinding;
  now?: () => number;
  maxTtlMs?: number;
  maxSessions?: number;
}) {
  const binding = ReadBindingSchema.parse(options.binding);
  const maxTtlMs = options.maxTtlMs ?? DEFAULT_TTL_MS;
  if (!Number.isSafeInteger(maxTtlMs) || maxTtlMs <= 0 || maxTtlMs > MAX_TTL_MS) {
    throw new Error('Invalid session lifetime limit');
  }
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  if (!Number.isSafeInteger(maxSessions) || maxSessions <= 0) {
    throw new Error('Invalid session capacity limit');
  }
  const clock = options.now ?? Date.now;
  const sessions = new Map<string, { identity: ReadIdentity; expiresAt: number }>();
  let closed = false;
  let lastTime = -Infinity;

  function currentTime() {
    const time = clock();
    if (!Number.isSafeInteger(time) || time < 0) throw new Error('Invalid session clock');
    // A clock adjustment must not make an expired credential valid again.
    lastTime = Math.max(lastTime, time);
    return lastTime;
  }
  function sweep(now: number) {
    for (const [key, session] of sessions) {
      if (now >= session.expiresAt) {
        sessions.delete(key);
      }
    }
  }
  function digest(credential: string): string | null {
    if (typeof credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(credential)) return null;
    return createHash('sha256').update(credential, 'utf8').digest('hex');
  }
  function issue(identity: ReadIdentity, ttlMs: number): string {
    if (closed) throw new Error('Session authority is closed');
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > maxTtlMs) throw new Error('Invalid session lifetime');
    const validated = ReadIdentitySchema.parse(identity);
    if (!isDeepStrictEqual(validated.binding, binding)) throw new Error('Session binding mismatch');
    if (validated.scopes && new Set(validated.scopes).size !== validated.scopes.length) {
      throw new Error('Duplicate session capability scopes');
    }
    const now = currentTime();
    sweep(now);
    if (sessions.size >= maxSessions) throw new Error('Session capacity reached');
    const expiresAt = now + ttlMs;
    if (!Number.isSafeInteger(expiresAt)) throw new Error('Invalid session expiry');
    let credential: string;
    let key: string;
    do {
      credential = randomBytes(32).toString('base64url');
      key = digest(credential)!;
    } while (sessions.has(key));
    sessions.set(key, { identity: validated, expiresAt });
    return credential;
  }
  function channel(credential: string): TrustedReadChannel {
    // The channel retains only the digest and checks the current session on every resolution.
    const key = digest(credential);
    return { async resolveIdentity() {
      if (closed || !key) return null;
      const session = sessions.get(key);
      if (!session) return null;
      try {
        if (currentTime() >= session.expiresAt) {
          sessions.delete(key);
          return null;
        }
      } catch { return null; }
      return structuredClone(session.identity);
    } };
  }
  function revoke(credential: string) {
    const key = digest(credential);
    if (key) sessions.delete(key);
  }
  function close() {
    closed = true;
    sessions.clear();
  }
  return { issue, channel, revoke, close };
}
