import { randomUUID } from 'node:crypto';
import { CursorClaimsSchema } from './contracts.mjs';

// Comparison harness only. Authentication callbacks are supplied by an existing authority;
// this package does not create or manage a signing key.
export function issueAuthenticatedCursor(claims, signWithExistingAuthority) {
  const parsed = CursorClaimsSchema.parse(claims);
  if (typeof signWithExistingAuthority !== 'function') throw new Error('AUTHORITY_CALLBACK_REQUIRED');
  return signWithExistingAuthority(JSON.stringify(parsed));
}
export function verifyAuthenticatedCursor(token, verifyWithExistingAuthority, current) {
  if (typeof verifyWithExistingAuthority !== 'function') throw new Error('AUTHORITY_CALLBACK_REQUIRED');
  const rawClaims = verifyWithExistingAuthority(token);
  return validateAgainstCurrent(CursorClaimsSchema.parse(JSON.parse(rawClaims)), current);
}
export class TraversalStatePrototype {
  #states = new Map(); #now; #ttlMs;
  constructor({ now = () => Date.now(), ttlMs = 60_000 } = {}) { this.#now = now; this.#ttlMs = ttlMs; }
  issue(claims) {
    const parsed = CursorClaimsSchema.parse(claims); const id = randomUUID();
    this.#states.set(id, { claims: parsed, expiresAt: this.#now() + this.#ttlMs }); return id;
  }
  resolve(id, current) {
    const state = this.#states.get(id);
    if (!state || state.expiresAt <= this.#now()) { this.#states.delete(id); throw new Error('CURSOR_STATE_EXPIRED_OR_MISSING'); }
    return validateAgainstCurrent(state.claims, current);
  }
  get size() { return this.#states.size; }
}
function validateAgainstCurrent(claims, current) {
  if (claims.projectId !== current.projectId || claims.resource !== current.resource || claims.sort !== current.sort) throw new Error('CURSOR_SCOPE_MISMATCH');
  if (claims.revision.incarnation !== current.revision.incarnation || claims.revision.generation !== current.revision.generation) throw new Error('CURSOR_STALE');
  if (claims.queryHash !== current.queryHash) throw new Error('QUERY_MISMATCH');
  return claims;
}
