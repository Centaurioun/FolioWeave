import { createHash } from 'node:crypto';
import { z } from 'zod';

export const HOST_CHANNEL_PROTOCOL_VERSION = 'folio-native-host-channel-v1' as const;

export const HOST_CHANNEL_CAPABILITIES = Object.freeze([
  'read-document-identity',
  'read-document-state',
] as const);

const SHA256 = z.string().regex(/^[a-f0-9]{64}$/);
const SafeId = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/);
const BoundedText = z.string().min(1).max(4096);
const DateTime = z.string().datetime();
const CapabilitiesSchema = z.tuple([z.literal('read-document-identity'), z.literal('read-document-state')]);

export const HostChannelTargetSchema = z.object({
  projectId: SafeId,
  fileId: SafeId,
  sourceArtifactId: SafeId,
  sourceSha256: SHA256,
  derivativeArtifactId: SafeId,
  derivativeSha256: SHA256,
  jobId: SafeId,
  issuePlanId: SafeId,
  issuePlanVersion: z.number().int().safe().positive().max(1_000_000),
  issuePlanDigest: SHA256,
  materializationId: SafeId,
  expectedPath: BoundedText,
}).strict();
export type HostChannelTarget = z.infer<typeof HostChannelTargetSchema>;

const RequestId = z.string().min(1).max(128).refine(
  (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) || /^[A-Za-z0-9._:-]+$/.test(value),
  'Request id must be a UUID or bounded safe opaque id.',
);

export const HostChannelTicketSchema = z.object({
  protocolVersion: z.literal(HOST_CHANNEL_PROTOCOL_VERSION),
  sessionId: z.string().regex(/^[a-f0-9]{32}$/),
  requestId: RequestId,
  nonce: z.string().regex(/^[a-f0-9]{64}$/),
  credential: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/),
  issuedAt: DateTime,
  expiresAt: DateTime,
  targetScopeDigest: SHA256,
  pluginSha256: SHA256,
  capabilities: CapabilitiesSchema,
  target: HostChannelTargetSchema,
}).strict().superRefine((ticket, ctx) => {
  const issued = Date.parse(ticket.issuedAt);
  const expires = Date.parse(ticket.expiresAt);
  if (!Number.isFinite(issued) || !Number.isFinite(expires) || expires <= issued || expires - issued > 60_000) {
    ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'Ticket lifetime must be positive and at most 60 seconds.' });
  }
  if (ticket.targetScopeDigest !== targetScopeDigest(ticket.target)) {
    ctx.addIssue({ code: 'custom', path: ['targetScopeDigest'], message: 'Target scope digest does not match canonical target JSON.' });
  }
});
export type HostChannelTicket = z.infer<typeof HostChannelTicketSchema>;

const DocumentSchema = z.object({
  id: BoundedText.nullable(),
  fullName: BoundedText.nullable(),
  filePath: BoundedText.nullable(),
  saved: z.boolean().nullable(),
  modified: z.boolean().nullable(),
}).strict();

export const HostChannelTransportReportSchema = z.object({
  classification: z.literal('authenticated-transport-session-report-untrusted'),
  protocolVersion: z.literal(HOST_CHANNEL_PROTOCOL_VERSION),
  sessionId: z.string().regex(/^[a-f0-9]{32}$/),
  requestId: RequestId,
  nonce: z.string().regex(/^[a-f0-9]{64}$/),
  targetScopeDigest: SHA256,
  pluginSha256: SHA256,
  capabilities: CapabilitiesSchema,
  target: HostChannelTargetSchema,
  capturedAt: DateTime,
  host: z.object({
    name: z.literal('InDesign').nullable(),
    version: BoundedText.max(64).nullable(),
    uxpVersion: BoundedText.max(64).nullable(),
  }).strict(),
  documentCount: z.number().int().safe().min(0).max(1_000_000).nullable(),
  docs: z.array(DocumentSchema).max(16),
}).strict();
export type HostChannelTransportReport = z.infer<typeof HostChannelTransportReportSchema>;

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalValue((value as Record<string, unknown>)[key])]));
  }
  return value;
}

/** Canonical JSON for JSON-compatible values: recursively sorted object keys, array order preserved. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

/** SHA-256 over UTF-8 canonical JSON bytes. */
export function sha256CanonicalJson(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

export function targetScopeDigest(target: HostChannelTarget | unknown): string {
  const parsed = HostChannelTargetSchema.parse(target);
  return sha256CanonicalJson(parsed);
}

/**
 * Validates that an untrusted transport report claims the same ticket binding
 * and was captured within that ticket's lifetime. This proves only claimed
 * session binding and timing; it never proves Adobe host identity or report truth.
 */
export function validateHostChannelReport(ticketValue: unknown, reportValue: unknown): boolean {
  const ticketResult = HostChannelTicketSchema.safeParse(ticketValue);
  const reportResult = HostChannelTransportReportSchema.safeParse(reportValue);
  if (!ticketResult.success || !reportResult.success) return false;
  const ticket = ticketResult.data;
  const report = reportResult.data;
  const issued = Date.parse(ticket.issuedAt);
  const expires = Date.parse(ticket.expiresAt);
  const captured = Date.parse(report.capturedAt);
  return report.protocolVersion === ticket.protocolVersion &&
    report.sessionId === ticket.sessionId && report.requestId === ticket.requestId &&
    report.nonce === ticket.nonce && report.targetScopeDigest === ticket.targetScopeDigest &&
    report.targetScopeDigest === targetScopeDigest(ticket.target) && report.pluginSha256 === ticket.pluginSha256 &&
    canonicalJson(report.capabilities) === canonicalJson(ticket.capabilities) &&
    canonicalJson(report.target) === canonicalJson(ticket.target) &&
    report.host.name === 'InDesign' && report.host.version !== null && report.host.uxpVersion !== null &&
    Number.isFinite(captured) && captured >= issued && captured < expires;
}
