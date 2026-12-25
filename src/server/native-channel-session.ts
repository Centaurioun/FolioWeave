import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  HOST_CHANNEL_CAPABILITIES,
  HOST_CHANNEL_PROTOCOL_VERSION,
  activationScopeDigest,
  HostChannelTargetSchema,
  HostChannelTicketSchema,
  targetScopeDigest,
  type HostChannelTarget,
  type HostChannelTicket,
} from '../../packages/native-bridge/src/host-channel-protocol.ts';

type SessionState = 'active' | 'consumed' | 'revoked' | 'expired';
interface StoredSession {
  readonly ticket: Omit<HostChannelTicket, 'credential'>;
  readonly credentialDigest: Buffer;
  state: SessionState;
}

const MAX_RETAINED_SESSIONS = 256;

export type ChannelCredentialLookup =
  | { readonly status: 'active'; readonly ticket: HostChannelTicket }
  | { readonly status: 'expired' | 'revoked' | 'consumed' | 'unknown'; readonly sessionId?: string };

export interface ObservedChannelSession {
  readonly sessionId: string;
  readonly state: SessionState;
  readonly expiresAt: string;
}

/**
 * Ephemeral, one-use UXP channel credentials. Only a digest of the bearer
 * credential is retained. A server restart drops every live credential; the
 * durable NativeJobStore marks any incomplete pairing as reconciliation-required.
 */
export class NativeChannelSessionManager {
  private readonly sessions = new Map<string, StoredSession>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  issue(targetValue: unknown, pluginSha256: string, expectedHostVersion: string, expectedUxpVersion: string, lifetimeMs = 60_000): HostChannelTicket {
    if (this.sessions.size >= MAX_RETAINED_SESSIONS) throw new Error('Host channel session capacity reached; restart is required to clear replay state');
    const target = HostChannelTargetSchema.parse(targetValue);
    if (!/^[a-f0-9]{64}$/.test(pluginSha256)) throw new Error('Invalid fixed UXP candidate digest');
    if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs < 1 || lifetimeMs > 60_000) throw new Error('Channel session lifetime must be 1–60000 ms');
    const issuedAtMs = this.now();
    const credential = randomBytes(32).toString('base64url');
    const ticket = HostChannelTicketSchema.parse({
      protocolVersion: HOST_CHANNEL_PROTOCOL_VERSION,
      sessionId: randomBytes(16).toString('hex'),
      requestId: randomUUID(),
      nonce: randomBytes(32).toString('hex'),
      credential,
      issuedAt: new Date(issuedAtMs).toISOString(),
      expiresAt: new Date(issuedAtMs + lifetimeMs).toISOString(),
      targetScopeDigest: targetScopeDigest(target),
      activationScopeDigest: activationScopeDigest({ target, expectedHostVersion, expectedUxpVersion, pluginSha256, capabilities: HOST_CHANNEL_CAPABILITIES }),
      expectedHostVersion,
      expectedUxpVersion,
      pluginSha256,
      capabilities: HOST_CHANNEL_CAPABILITIES,
      target,
    });
    const { credential: _credential, ...publicTicket } = ticket;
    this.sessions.set(ticket.sessionId, {
      ticket: publicTicket,
      credentialDigest: digestBuffer(credential),
      state: 'active',
    });
    return ticket;
  }

  get retainedSessionCount(): number { return this.sessions.size; }

  observeSession(sessionId: string): ObservedChannelSession | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (session.state === 'active' && this.now() >= Date.parse(session.ticket.expiresAt)) session.state = 'expired';
    return { sessionId, state: session.state, expiresAt: session.ticket.expiresAt };
  }

  consumeCredential(value: unknown): ChannelCredentialLookup {
    if (typeof value !== 'string' || value.length !== 43 || !/^[A-Za-z0-9_-]{43}$/.test(value)) return { status: 'unknown' };
    const candidate = digestBuffer(value);
    for (const [sessionId, session] of this.sessions) {
      if (!safeEqual(session.credentialDigest, candidate)) continue;
      if (session.state === 'revoked') return { status: 'revoked', sessionId };
      if (session.state === 'consumed') return { status: 'consumed', sessionId };
      if (session.state === 'expired') return { status: 'expired', sessionId };
      if (this.now() >= Date.parse(session.ticket.expiresAt)) {
        session.state = 'expired';
        return { status: 'expired', sessionId };
      }
      session.state = 'consumed';
      return {
        status: 'active',
        ticket: HostChannelTicketSchema.parse({ ...session.ticket, credential: value }),
      };
    }
    return { status: 'unknown' };
  }

  revoke(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || session.state !== 'active') return false;
    session.state = 'revoked';
    return true;
  }

  hasActiveForJob(jobId: string): boolean {
    for (const session of this.sessions.values()) {
      if (session.ticket.target.jobId === jobId && session.state === 'active' && this.now() < Date.parse(session.ticket.expiresAt)) return true;
    }
    return false;
  }

  getSessionIdForCredential(value: string): string | undefined {
    if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return undefined;
    const candidate = digestBuffer(value);
    for (const [sessionId, session] of this.sessions) if (safeEqual(session.credentialDigest, candidate)) return sessionId;
    return undefined;
  }
}

function digestBuffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function safeEqual(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

export type { HostChannelTarget };
