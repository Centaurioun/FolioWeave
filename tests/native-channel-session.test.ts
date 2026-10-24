import assert from 'node:assert/strict';
import test from 'node:test';
import { HOST_CHANNEL_CAPABILITIES, validateHostChannelReport } from '../packages/native-bridge/src/host-channel-protocol.ts';
import { NativeChannelSessionManager } from '../src/server/native-channel-session.ts';

const now = Date.parse('2026-10-24T12:00:00.000Z');
const target = {
  projectId: 'project-1', fileId: 'file-1', sourceArtifactId: 'art_source', sourceSha256: 'a'.repeat(64),
  derivativeArtifactId: 'art_derivative', derivativeSha256: 'b'.repeat(64), jobId: 'job-1', issuePlanId: 'plan-1',
  issuePlanVersion: 2, issuePlanDigest: 'c'.repeat(64), materializationId: 'mat-1', expectedPath: '/private/materialized/one.idml',
};

function report(ticket: ReturnType<NativeChannelSessionManager['issue']>) {
  return {
    classification: 'authenticated-transport-session-report-untrusted',
    protocolVersion: ticket.protocolVersion, sessionId: ticket.sessionId, requestId: ticket.requestId, nonce: ticket.nonce,
    targetScopeDigest: ticket.targetScopeDigest, activationScopeDigest: ticket.activationScopeDigest, pluginSha256: ticket.pluginSha256,
    capabilities: [...ticket.capabilities], target: ticket.target, capturedAt: ticket.issuedAt,
    host: { name: 'InDesign', version: '21.0.0', uxpVersion: '8.0.0' }, documentCount: 1,
    docs: [{ id: '27', fullName: target.expectedPath, filePath: target.expectedPath, saved: true, modified: false }],
  };
}

test('owner-issued session is one-use, target-bound and validates only as an untrusted claim', () => {
  const manager = new NativeChannelSessionManager(() => now);
  const ticket = manager.issue(target, 'd'.repeat(64), '21.0.0', '8.0.0');
  assert.match(ticket.credential, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(ticket.capabilities, HOST_CHANNEL_CAPABILITIES);
  assert.equal(validateHostChannelReport(ticket, report(ticket)), true);
  assert.equal(manager.hasActiveForJob('job-1'), true);
  assert.equal(manager.consumeCredential(ticket.credential).status, 'active');
  assert.equal(manager.hasActiveForJob('job-1'), false);
  assert.equal(manager.consumeCredential(ticket.credential).status, 'consumed');
  const wrong = { ...report(ticket), target: { ...ticket.target, projectId: 'other-project' } };
  assert.equal(validateHostChannelReport(ticket, wrong), false);
});

test('expired and revoked tickets cannot be consumed', () => {
  let clock = now;
  const manager = new NativeChannelSessionManager(() => clock);
  const expired = manager.issue(target, 'e'.repeat(64), '21.0.0', '8.0.0', 1);
  clock += 1;
  assert.equal(manager.consumeCredential(expired.credential).status, 'expired');
  const revoked = manager.issue({ ...target, jobId: 'job-2' }, 'f'.repeat(64), '21.0.0', '8.0.0');
  assert.equal(manager.revoke(revoked.sessionId), true);
  assert.equal(manager.consumeCredential(revoked.credential).status, 'revoked');
  assert.equal(manager.revoke(revoked.sessionId), false);
});

test('session and replay memory is bounded and capacity fails closed', () => {
  const manager = new NativeChannelSessionManager(() => now);
  for (let index = 0; index < 256; index += 1) {
    manager.issue({ ...target, jobId: `job-${index}` }, 'a'.repeat(64), '21.0.0', '8.0.0');
  }
  assert.equal(manager.retainedSessionCount, 256);
  assert.throws(() => manager.issue({ ...target, jobId: 'overflow' }, 'a'.repeat(64), '21.0.0', '8.0.0'), /capacity reached/);
  assert.equal(manager.retainedSessionCount, 256);
});
