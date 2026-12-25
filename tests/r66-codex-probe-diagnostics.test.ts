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


import { validateProbeSocketPaths, validateProbeTempParent, createProbeRoot } from '../scripts/r66-codex-probe-diagnostics.ts';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';

test('socket validation checks UTF-8 bytes for both socket and bind names', () => {
  const root = '/private/tmp/fw-r66-codex-' + randomUUID();
  assert.doesNotThrow(() => validateProbeSocketPaths(root,path.join(root,'read.sock')));
  const longRoot = '/private/tmp/' + 'a'.repeat(72);
  assert.ok(Buffer.byteLength(path.join(longRoot,'x')) <= 100);
  assert.throws(() => validateProbeSocketPaths(longRoot,path.join(longRoot,'x')), /R66_PROBE_FAILED/);
  const unicodeRoot = '/private/tmp/' + 'é'.repeat(40);
  assert.throws(() => validateProbeSocketPaths(unicodeRoot,path.join(unicodeRoot,'x')), /R66_PROBE_FAILED/);
  assert.throws(() => validateProbeSocketPaths(root,root + '/../../outside'), /R66_PROBE_FAILED/);
  assert.throws(() => validateProbeSocketPaths(root,root + '/bad\0socket'), /R66_PROBE_FAILED/);
});
test('temporary parent must be canonical, root-owned and sticky', () => {
  assert.throws(() => validateProbeTempParent('/tmp'), /R66_PROBE_FAILED/);
  assert.throws(() => validateProbeTempParent('/private/tmp/..'), /R66_PROBE_FAILED/);
  if (process.platform === 'darwin') assert.doesNotThrow(() => validateProbeTempParent('/private/tmp'));
  else assert.throws(() => validateProbeTempParent('/private/tmp'), /R66_PROBE_FAILED/);
});
test('exclusive private root uses the short canonical parent', {skip:process.platform !== 'darwin'}, () => {
  const id = randomUUID();
  const root = createProbeRoot(id);
  try {
    assert.equal(root,'/private/tmp/fw-r66-codex-' + id);
    assert.throws(() => createProbeRoot(id));
    assert.doesNotThrow(() => validateProbeSocketPaths(root,path.join(root,'read.sock')));
  } finally { rmSync(root,{recursive:true,force:true}); }
});
