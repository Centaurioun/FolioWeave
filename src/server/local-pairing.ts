import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export interface LocalPairingIdentity {
  actorId: string;
  expiresAt: string;
}

export type LocalExecutionMode = 'auto' | 'manual';

export interface LocalExecutionModeInput {
  mode?: LocalExecutionMode;
  automaticLocal?: boolean;
  pairingSecret?: string;
  readOnly?: boolean;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

export interface ResolvedLocalExecutionMode {
  mode: LocalExecutionMode;
  automaticLocal: boolean;
  reason:
    | 'read-only'
    | 'explicit-manual-env'
    | 'explicit-pairing-secret'
    | 'explicit-option-manual'
    | 'explicit-option-auto'
    | 'default-auto';
}

export function resolveLocalExecutionMode(input: LocalExecutionModeInput = {}): ResolvedLocalExecutionMode {
  if (input.readOnly === true) {
    return { mode: 'manual', automaticLocal: false, reason: 'read-only' };
  }
  const env = input.env ?? process.env;
  const rawEnvMode = env.FOLIOWEAVE_LOCAL_MODE;
  const normalizedEnvMode = typeof rawEnvMode === 'string' ? rawEnvMode.trim().toLowerCase() : '';
  if (normalizedEnvMode !== '' && normalizedEnvMode !== 'auto' && normalizedEnvMode !== 'manual') {
    throw new Error('INVALID_FOLIOWEAVE_LOCAL_MODE');
  }
  if (normalizedEnvMode === 'manual') {
    return { mode: 'manual', automaticLocal: false, reason: 'explicit-manual-env' };
  }
  if (input.automaticLocal === false || input.mode === 'manual') {
    return { mode: 'manual', automaticLocal: false, reason: 'explicit-option-manual' };
  }
  if (input.automaticLocal === true || input.mode === 'auto') {
    return { mode: 'auto', automaticLocal: true, reason: 'explicit-option-auto' };
  }
  const envPairingSecret = typeof env.FOLIOWEAVE_LOCAL_PAIRING_SECRET === 'string'
    ? env.FOLIOWEAVE_LOCAL_PAIRING_SECRET.trim()
    : '';
  if (input.pairingSecret !== undefined || envPairingSecret.length > 0) {
    return { mode: 'manual', automaticLocal: false, reason: 'explicit-pairing-secret' };
  }
  return { mode: 'auto', automaticLocal: true, reason: 'default-auto' };
}

export interface LocalPairingOptions {
  now?: () => number;
  sessionTtlMs?: number;
  maxAttempts?: number;
  attemptWindowMs?: number;
  lockoutMs?: number;
  maxCandidateLength?: number;
  maxSessions?: number;
}

const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_ATTEMPT_WINDOW_MS = 60_000;
const DEFAULT_MAX_CANDIDATE_LENGTH = 4096;
const DEFAULT_MAX_SESSIONS = 1024;
const MIN_SECRET_LENGTH = 32;
const MAX_SESSION_TOKEN_LENGTH = 256;
const CONTROL_CHAR_OR_NUL = /[\x00-\x1f\x7f]/;

/**
 * In-memory proof of possession of a locally configured pairing secret.
 * This does not verify OS identity or human biometrics and does not enable
 * native document writes by itself.
 */
export class LocalPairing {
  private readonly configuredSecret: string | undefined;
  private readonly actorId: string | undefined;
  private readonly now: () => number;
  private readonly sessionTtlMs: number;
  private readonly maxAttempts: number;
  private failedAttempts = 0;
  private attemptsStartedAt = 0;
  private lockedUntil = 0;
  private readonly attemptWindowMs: number;
  private readonly lockoutMs: number;
  private readonly maxCandidateLength: number;
  private readonly maxSessions: number;
  private readonly sessions = new Map<string, LocalPairingIdentity>();

  constructor(pairingSecret: string | undefined, options: LocalPairingOptions = {}) {
    const maxCandidateLength = Number.isInteger(options.maxCandidateLength) && (options.maxCandidateLength ?? 0) >= MIN_SECRET_LENGTH
      ? options.maxCandidateLength!
      : DEFAULT_MAX_CANDIDATE_LENGTH;
    this.maxCandidateLength = maxCandidateLength;
    this.configuredSecret = typeof pairingSecret === 'string' &&
      pairingSecret.length >= MIN_SECRET_LENGTH &&
      pairingSecret.length <= maxCandidateLength
      ? pairingSecret
      : undefined;
    this.actorId = this.configuredSecret === undefined
      ? undefined
      : `local-${createHash('sha256').update('folioweave-local-actor-v1\0').update(this.configuredSecret).digest('hex').slice(0, 32)}`;
    this.now = options.now ?? Date.now;
    this.sessionTtlMs = Number.isFinite(options.sessionTtlMs) && (options.sessionTtlMs ?? 0) > 0
      ? options.sessionTtlMs!
      : DEFAULT_SESSION_TTL_MS;
    this.maxAttempts = Number.isInteger(options.maxAttempts) && (options.maxAttempts ?? 0) > 0
      ? options.maxAttempts!
      : DEFAULT_MAX_ATTEMPTS;
    this.attemptWindowMs = Number.isFinite(options.attemptWindowMs) && (options.attemptWindowMs ?? 0) > 0
      ? options.attemptWindowMs!
      : DEFAULT_ATTEMPT_WINDOW_MS;
    this.lockoutMs = Number.isFinite(options.lockoutMs) && (options.lockoutMs ?? 0) > 0
      ? options.lockoutMs!
      : this.attemptWindowMs;
    this.maxSessions = Number.isInteger(options.maxSessions) && (options.maxSessions ?? 0) > 0
      ? options.maxSessions!
      : DEFAULT_MAX_SESSIONS;
  }

  get enabled(): boolean {
    return this.configuredSecret !== undefined;
  }

  get activeSessionCount(): number {
    this.sweepExpiredSessions(this.now());
    return this.sessions.size;
  }

  pair(candidateSecret: string): { sessionToken: string; identity: LocalPairingIdentity } | null {
    const now = this.now();
    this.sweepExpiredSessions(now);
    if (!this.enabled) return null;

    if (this.lockedUntil > 0) {
      if (now < this.lockedUntil) return null;
      this.lockedUntil = 0;
      this.failedAttempts = 0;
      this.attemptsStartedAt = now;
    } else if (this.failedAttempts > 0 && now - this.attemptsStartedAt >= this.attemptWindowMs) {
      this.failedAttempts = 0;
      this.attemptsStartedAt = now;
    }
    if (this.failedAttempts >= this.maxAttempts) {
      this.lockedUntil = now + this.lockoutMs;
      return null;
    }

    if (
      typeof candidateSecret !== 'string' ||
      candidateSecret.length === 0 ||
      candidateSecret.length > this.maxCandidateLength ||
      CONTROL_CHAR_OR_NUL.test(candidateSecret)
    ) {
      this.recordFailedAttempt(now);
      return null;
    }

    // Hash both inputs to the same fixed-size representation before constant-time comparison.
    const candidateDigest = createHash('sha256').update(candidateSecret).digest();
    const configuredDigest = createHash('sha256').update(this.configuredSecret!).digest();
    const matches = timingSafeEqual(candidateDigest, configuredDigest);
    if (!matches) {
      this.recordFailedAttempt(now);
      return null;
    }

    this.failedAttempts = 0;
    this.lockedUntil = 0;
    if (this.sessions.size >= this.maxSessions) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey !== undefined) this.sessions.delete(oldestKey);
    }
    const expiresAtMs = now + this.sessionTtlMs;
    const identity: LocalPairingIdentity = {
      actorId: this.actorId!,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    const sessionToken = randomBytes(32).toString('base64url');
    this.sessions.set(sessionToken, identity);
    return { sessionToken, identity };
  }

  authenticate(sessionToken: string | undefined): LocalPairingIdentity | null {
    const now = this.now();
    this.sweepExpiredSessions(now);
    if (
      typeof sessionToken !== 'string' ||
      sessionToken.length === 0 ||
      sessionToken.length > MAX_SESSION_TOKEN_LENGTH ||
      CONTROL_CHAR_OR_NUL.test(sessionToken)
    ) {
      return null;
    }
    const identity = this.sessions.get(sessionToken);
    if (!identity) return null;
    if (now >= Date.parse(identity.expiresAt)) {
      this.sessions.delete(sessionToken);
      return null;
    }
    return { ...identity };
  }

  revokeSession(sessionToken: string): void {
    this.sweepExpiredSessions(this.now());
    if (typeof sessionToken !== 'string' || sessionToken.length === 0 || sessionToken.length > MAX_SESSION_TOKEN_LENGTH) {
      return;
    }
    this.sessions.delete(sessionToken);
  }

  private recordFailedAttempt(now: number): void {
    if (this.failedAttempts === 0) this.attemptsStartedAt = now;
    this.failedAttempts += 1;
    if (this.failedAttempts >= this.maxAttempts) {
      this.lockedUntil = now + this.lockoutMs;
    }
  }

  private sweepExpiredSessions(now: number): void {
    for (const [token, identity] of this.sessions) {
      if (now >= Date.parse(identity.expiresAt)) {
        this.sessions.delete(token);
      }
    }
  }
}
