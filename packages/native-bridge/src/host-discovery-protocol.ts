import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const HOST_DISCOVERY_PROTOCOL_VERSION = 'folio-native-host-discovery-v1' as const;
export const HOST_DISCOVERY_CAPABILITY = 'discover-host-runtime' as const;
export const HOST_DISCOVERY_CLASSIFICATION = 'uxp-transport-discovery-untrusted-v1' as const;
const Id = z.string().uuid();
const HostVersion = z.string().min(1).max(32).regex(/^\d+\.\d+(?:\.\d+){0,2}$/);
/** Preserve the raw UXP value (including Adobe's `uxp-` prefix and bounded build suffix). */
export const UxpRuntimeVersionSchema = z.string().min(1).max(32)
  .regex(/^(?:\d+\.\d+(?:\.\d+){0,2}|uxp-\d+\.\d+(?:\.\d+){0,2}(?:-[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?)$/);
const DateTime = z.string().datetime();
const Credential = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const HostDiscoveryTicketSchema = z.object({
  protocolVersion: z.literal(HOST_DISCOVERY_PROTOCOL_VERSION), capability: z.literal(HOST_DISCOVERY_CAPABILITY),
  sessionId: Id, requestId: Id, credential: Credential, issuedAt: DateTime, expiresAt: DateTime,
  expectedHostVersion: HostVersion, expectedUxpVersion: UxpRuntimeVersionSchema,
}).strict().superRefine((ticket, ctx) => {
  const lifetime = Date.parse(ticket.expiresAt) - Date.parse(ticket.issuedAt);
  if (lifetime <= 0 || lifetime > 60_000) ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'Discovery ticket lifetime must be at most 60 seconds.' });
});
export type HostDiscoveryTicket = z.infer<typeof HostDiscoveryTicketSchema>;

export const HostDiscoveryReportSchema = z.object({
  protocolVersion: z.literal(HOST_DISCOVERY_PROTOCOL_VERSION), capability: z.literal(HOST_DISCOVERY_CAPABILITY),
  classification: z.literal(HOST_DISCOVERY_CLASSIFICATION), sessionId: Id, requestId: Id,
  capturedAt: DateTime, host: z.object({ name: z.literal('InDesign'), version: HostVersion }).strict(),
  uxpRuntimeVersion: UxpRuntimeVersionSchema, openDocumentCount: z.literal(0), transportOutcome: z.literal('request-sent'),
  evidenceLimits: z.tuple([
    z.literal('Host and runtime values are untrusted claims.'),
    z.literal('Native document inspection was not performed.'),
    z.literal('Native proof is not available.'),
  ]),
}).strict();
export type HostDiscoveryReport = z.infer<typeof HostDiscoveryReportSchema>;

export function createHostDiscoveryTicket(expectedHostVersion: string, expectedUxpVersion: string, now = Date.now(), lifetimeMs = 60_000): HostDiscoveryTicket {
  if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs < 1 || lifetimeMs > 60_000) throw new Error('Discovery session lifetime must be 1–60000 ms');
  return HostDiscoveryTicketSchema.parse({ protocolVersion: HOST_DISCOVERY_PROTOCOL_VERSION, capability: HOST_DISCOVERY_CAPABILITY,
    sessionId: randomUUID(), requestId: randomUUID(), credential: randomBytes(32).toString('base64url'),
    issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + lifetimeMs).toISOString(), expectedHostVersion, expectedUxpVersion });
}
export function hostDiscoveryCredentialDigest(value: string): string { return createHash('sha256').update(value, 'utf8').digest('hex'); }
export function constantTimeDigestEqual(leftHex: string, rightHex: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(leftHex) || !/^[a-f0-9]{64}$/.test(rightHex)) return false;
  return timingSafeEqual(Buffer.from(leftHex, 'hex'), Buffer.from(rightHex, 'hex'));
}
export function validateHostDiscoveryReport(ticketValue: unknown, reportValue: unknown, now = Date.now()): HostDiscoveryReport | null {
  const ticket = HostDiscoveryTicketSchema.safeParse(ticketValue);
  const report = HostDiscoveryReportSchema.safeParse(reportValue);
  if (!ticket.success || !report.success) return null;
  const t = ticket.data; const r = report.data;
  const captured = Date.parse(r.capturedAt);
  if (Date.parse(t.expiresAt) <= now || r.sessionId !== t.sessionId || r.requestId !== t.requestId ||
      r.host.version !== t.expectedHostVersion || r.uxpRuntimeVersion !== t.expectedUxpVersion ||
      !Number.isFinite(captured) || captured < Date.parse(t.issuedAt) || captured >= Date.parse(t.expiresAt) || captured > now) return null;
  return r;
}
