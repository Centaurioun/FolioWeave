import test from 'node:test';
import assert from 'node:assert/strict';
import { ProbeFailure, ProbeStageSchema } from '../scripts/r66-codex-probe-diagnostics.ts';

test('diagnostics have closed stages and redact arbitrary input', () => {
  assert.equal(ProbeStageSchema.safeParse('job').success, true);
  assert.equal(ProbeStageSchema.safeParse('secret').success, false);
  const failure = new ProbeFailure('config', 'config_mismatch', 2, 12);
  assert.deepEqual(failure.toJSON(), { stage:'config', code:'config_mismatch', method:'config/read', requestId:2, elapsedMs:12 });
});

import { ProbeReceiptSchema, ProbeFailureSchema } from '../scripts/r66-codex-probe-diagnostics.ts';
import { createProbeReceipt } from '../scripts/r66-codex-app-server-probe.ts';

test('strict DTO rejects arbitrary fields, identifiers, methods and unbounded values', () => {
  const receipt = createProbeReceipt();
  assert.equal(ProbeReceiptSchema.safeParse(receipt).success,true);
  for (const mutation of [
    {secret:'CANARY_SECRET'}, {runId:'/Users/private'}, {requestId:10}, {elapsedMs:60001},
    {signal:'SIGUSR1'}, {method:'config/read'}, {responseShape:'CANARY_SECRET'},
    {sandbox:'CANARY_SECRET'}, {exitCode:-1}, {lastCompletedStage:'CANARY_SECRET'}, {responseReceived:'yes'},
  ]) assert.equal(ProbeReceiptSchema.safeParse({...receipt,...mutation}).success,false);
  const failure = new ProbeFailure('config','config_mismatch',2,12).toJSON();
  assert.equal(ProbeFailureSchema.safeParse({...failure, message:'CANARY_SECRET'}).success,false);
  assert.equal(ProbeFailureSchema.safeParse({...failure, method:'thread/start'}).success,false);
});
