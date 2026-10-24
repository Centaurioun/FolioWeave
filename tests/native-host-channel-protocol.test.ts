import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  HOST_CHANNEL_CAPABILITIES,
  HOST_CHANNEL_PROTOCOL_VERSION,
  HostChannelTicketSchema,
  HostChannelTransportReportSchema,
  canonicalJson,
  activationScopeDigest,
  sha256CanonicalJson,
  targetScopeDigest,
  validateHostChannelReport,
} from '../packages/native-bridge/src/host-channel-protocol.ts';

const target = {
  projectId: 'project-1', fileId: 'file-1', sourceArtifactId: 'source-1', sourceSha256: 'a'.repeat(64),
  derivativeArtifactId: 'derivative-1', derivativeSha256: 'b'.repeat(64), jobId: 'job-1', issuePlanId: 'plan-1',
  issuePlanVersion: 3, issuePlanDigest: 'c'.repeat(64), materializationId: 'materialization-1', expectedPath: '/tmp/issue.idml',
};
const issuedAt = '2026-10-24T10:00:00.000Z';
const ticketBase = {
  protocolVersion: HOST_CHANNEL_PROTOCOL_VERSION,
  sessionId: '1'.repeat(32), requestId: randomUUID(), nonce: '2'.repeat(64),
  credential: Buffer.alloc(32, 7).toString('base64url'), issuedAt,
  expiresAt: '2026-10-24T10:00:30.000Z', targetScopeDigest: targetScopeDigest(target),
  expectedHostVersion: '21.0.0', expectedUxpVersion: '8.0.0',
  pluginSha256: 'd'.repeat(64), capabilities: [...HOST_CHANNEL_CAPABILITIES], target,
};
const ticket = { ...ticketBase, activationScopeDigest: activationScopeDigest(ticketBase) };
const report = () => ({
  classification: 'authenticated-transport-session-report-untrusted' as const,
  protocolVersion: ticket.protocolVersion, sessionId: ticket.sessionId, requestId: ticket.requestId,
  nonce: ticket.nonce, targetScopeDigest: ticket.targetScopeDigest, activationScopeDigest: ticket.activationScopeDigest, pluginSha256: ticket.pluginSha256,
  capabilities: [...ticket.capabilities], target, capturedAt: '2026-10-24T10:00:20.000Z',
  host: { name: 'InDesign' as const, version: ticket.expectedHostVersion, uxpVersion: ticket.expectedUxpVersion },
  documentCount: 1, docs: [{ id: 'doc-1', fullName: '/tmp/issue.idml', filePath: '/tmp/issue.idml', saved: true, modified: false }],
});

test('canonical JSON sorts keys recursively and hashes exact canonical bytes', () => {
  assert.equal(canonicalJson({ z: 1, a: { y: true, b: 'x' } }), '{"a":{"b":"x","y":true},"z":1}');
  assert.equal(sha256CanonicalJson({ z: 1, a: 2 }), createHash('sha256').update('{"a":2,"z":1}').digest('hex'));
});

test('strict ticket schema accepts a bounded valid ticket and rejects malformed values', () => {
  assert.equal(HostChannelTicketSchema.safeParse(ticket).success, true);
  assert.equal(HostChannelTicketSchema.safeParse({ ...ticket, extra: true }).success, false);
  assert.equal(HostChannelTicketSchema.safeParse({ ...ticket, credential: 'short' }).success, false);
  assert.equal(HostChannelTicketSchema.safeParse({ ...ticket, credential: `${'A'.repeat(42)}B` }).success, false);
  assert.equal(HostChannelTicketSchema.safeParse({ ...ticket, nonce: 'A'.repeat(64) }).success, false);
  assert.equal(HostChannelTicketSchema.safeParse({ ...ticket, targetScopeDigest: 'not-a-digest' }).success, false);
  assert.equal(HostChannelTicketSchema.safeParse({ ...ticket, capabilities: ['discover-host'] }).success, false);
  assert.equal(HostChannelTicketSchema.safeParse({ ...ticket, expectedHostVersion: 'latest' }).success, false);
  assert.equal(HostChannelTicketSchema.safeParse({ ...ticket, activationScopeDigest: 'e'.repeat(64) }).success, false);
  assert.equal(HostChannelTicketSchema.safeParse({ ...ticket, issuedAt: 'not-a-time' }).success, false);
  assert.equal(HostChannelTicketSchema.safeParse({ ...ticket, expiresAt: '2026-10-24T10:01:01.000Z' }).success, false);
});

test('transport report is strict, bounded, and separately classified as untrusted', () => {
  assert.equal(HostChannelTransportReportSchema.safeParse(report()).success, true);
  assert.equal(HostChannelTransportReportSchema.safeParse({ ...report(), extra: 1 }).success, false);
  assert.equal(HostChannelTransportReportSchema.safeParse({ ...report(), documentCount: 1_000_001, docs: [] }).success, false);
  assert.equal(HostChannelTransportReportSchema.safeParse({ ...report(), capabilities: ['read-document-identity'] }).success, false);
  const { capabilities: _capabilities, ...missingCapabilities } = report();
  assert.equal(HostChannelTransportReportSchema.safeParse(missingCapabilities).success, false);
  assert.equal(HostChannelTransportReportSchema.safeParse({ ...report(), host: { name: null, version: null, uxpVersion: null } }).success, true);
  assert.equal(HostChannelTransportReportSchema.safeParse({ ...report(), classification: 'native-app-verified' }).success, false);
});

test('validator accepts only correlated report claims with exact target digest and in-window capture time', () => {
  assert.equal(validateHostChannelReport(ticket, report()), true);
  assert.equal(validateHostChannelReport(ticket, { ...report(), requestId: randomUUID() }), false);
  assert.equal(validateHostChannelReport(ticket, { ...report(), targetScopeDigest: 'e'.repeat(64) }), false);
  assert.equal(validateHostChannelReport(ticket, { ...report(), capabilities: ['read-document-identity'] }), false);
  const { capabilities: _capabilities, ...missingCapabilities } = report();
  assert.equal(validateHostChannelReport(ticket, missingCapabilities), false);
  assert.equal(validateHostChannelReport(ticket, { ...report(), capturedAt: '2026-10-24T10:00:31.000Z' }), false);
  assert.equal(validateHostChannelReport(ticket, { ...report(), target: { ...target, issuePlanVersion: 4 } }), false);
  assert.equal(validateHostChannelReport(ticket, { ...report(), host: { name: 'InDesign', version: null, uxpVersion: '1' } }), false);
  assert.equal(validateHostChannelReport(ticket, { ...report(), host: { name: 'InDesign', version: '21.0.1', uxpVersion: ticket.expectedUxpVersion } }), false);
  assert.equal(validateHostChannelReport(ticket, { ...report(), host: { name: 'InDesign', version: ticket.expectedHostVersion, uxpVersion: '8.0.1' } }), false);
});

