import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export interface LocalPairingIdentity {
  actorId: string;
  expiresAt: string;
}

export interface LocalPairingOptions {
  now?: () => number;
  sessionTtlMs?: number;
  maxAttempts?: number;
  attemptWindowMs?: number;
}

const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_ATTEMPT_WINDOW_MS = 60_000;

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
  private readonly attemptWindowMs: number;
  private readonly sessions = new Map<string, LocalPairingIdentity>();

  constructor(pairingSecret: string | undefined, options: LocalPairingOptions = {}) {
    this.configuredSecret = typeof pairingSecret === 'string' && pairingSecret.length >= 32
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
  }

  get enabled(): boolean {
    return this.configuredSecret !== undefined;
  }

  pair(candidateSecret: string): { sessionToken: string; identity: LocalPairingIdentity } | null {
    if (!this.enabled) return null;
    const now = this.now();
    if (now - this.attemptsStartedAt >= this.attemptWindowMs) {
      this.failedAttempts = 0;
      this.attemptsStartedAt = now;
    }
    if (this.failedAttempts >= this.maxAttempts) return null;

    // Hash both inputs to the same fixed-size representation before constant-time comparison.
    const candidateDigest = createHash('sha256').update(candidateSecret).digest();
    const configuredDigest = createHash('sha256').update(this.configuredSecret!).digest();
    const matches = timingSafeEqual(candidateDigest, configuredDigest);
    if (!matches) {
      if (this.failedAttempts === 0) this.attemptsStartedAt = now;
      this.failedAttempts += 1;
      return null;
    }

    this.failedAttempts = 0;
    const expiresAtMs = this.now() + this.sessionTtlMs;
    const identity: LocalPairingIdentity = {
      actorId: this.actorId!,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    const sessionToken = randomBytes(32).toString('base64url');
    this.sessions.set(sessionToken, identity);
    return { sessionToken, identity };
  }

  authenticate(sessionToken: string | undefined): LocalPairingIdentity | null {
    if (typeof sessionToken !== 'string' || sessionToken.length === 0) return null;
    const identity = this.sessions.get(sessionToken);
    if (!identity) return null;
    if (this.now() >= Date.parse(identity.expiresAt)) {
      this.sessions.delete(sessionToken);
      return null;
    }
    return { ...identity };
  }

  revokeSession(sessionToken: string): void {
    this.sessions.delete(sessionToken);
  }
}
