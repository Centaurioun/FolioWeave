import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostDiscoveryTicket, HOST_DISCOVERY_CLASSIFICATION, validateHostDiscoveryReport } from '../packages/native-bridge/src/host-discovery-protocol.ts';

test('Stage 0 accepts only a bounded zero-document transport claim', () => {
  const now = Date.now(); const ticket = createHostDiscoveryTicket('21.0.0', '8.0.0', now);
  const report = { protocolVersion: ticket.protocolVersion, capability: ticket.capability, classification: HOST_DISCOVERY_CLASSIFICATION,
    sessionId: ticket.sessionId, requestId: ticket.requestId, capturedAt: new Date(now + 1).toISOString(), host: { name: 'InDesign', version: '21.0.0' },
    uxpRuntimeVersion: '8.0.0', openDocumentCount: 0, transportOutcome: 'request-sent',
    evidenceLimits: ['Host and runtime values are untrusted claims.', 'Native document inspection was not performed.', 'Native proof is not available.'] };
  assert.ok(validateHostDiscoveryReport(ticket, report, now + 2));
  assert.equal(validateHostDiscoveryReport(ticket, { ...report, openDocumentCount: 1 }, now + 2), null);
  assert.equal(validateHostDiscoveryReport(ticket, { ...report, documentName: 'forbidden' }, now + 2), null);
  assert.equal(validateHostDiscoveryReport(ticket, { ...report, host: { name: 'Photoshop', version: '21.0.0' } }, now + 2), null);
  assert.equal(validateHostDiscoveryReport(ticket, { ...report, pluginSha256: 'a'.repeat(64) }, now + 2), null);
  assert.throws(() => createHostDiscoveryTicket('21.0.0', '8.0.0', now, 60_001), /lifetime/i);
});

test('Stage 0 preserves Adobe raw UXP version strings exactly and rejects unreviewed wrappers', () => {
  const now = Date.now();
  const rawVersion = 'uxp-9.3.0-local';
  const ticket = createHostDiscoveryTicket('21.6.0', rawVersion, now);
  const report = { protocolVersion: ticket.protocolVersion, capability: ticket.capability, classification: HOST_DISCOVERY_CLASSIFICATION,
    sessionId: ticket.sessionId, requestId: ticket.requestId, capturedAt: new Date(now + 1).toISOString(), host: { name: 'InDesign', version: '21.6.0' },
    uxpRuntimeVersion: rawVersion, openDocumentCount: 0, transportOutcome: 'request-sent',
    evidenceLimits: ['Host and runtime values are untrusted claims.', 'Native document inspection was not performed.', 'Native proof is not available.'] };
  assert.equal(ticket.expectedUxpVersion, rawVersion);
  assert.ok(validateHostDiscoveryReport(ticket, report, now + 2));
  assert.equal(validateHostDiscoveryReport(ticket, { ...report, uxpRuntimeVersion: '9.3.0' }, now + 2), null,
    'a normalized value does not equal the measured raw claim');
  assert.throws(() => createHostDiscoveryTicket('21.6.0', 'runtime-9.3.0', now));
});
