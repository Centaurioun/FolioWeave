import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AppleEventScriptRunner } from '../packages/native-bridge/src/appleevent-runner.ts';
import { withDurableHostLock } from '../packages/native-bridge/src/host-lock.ts';
import { validateRunnerPreflight } from '../packages/native-bridge/src/r04/param-validation.ts';
import { stageRunnerIpcArtifacts } from '../packages/native-bridge/src/r04/subprocess-lifecycle.ts';
import { guardStageDispatch } from '../src/server/production/neon106/native-stage-dispatch.ts';

test('repeated stages and multiple Story edits keep distinct exclusive IPC files and exact lock receipts', async t => {
  const runDir = await realpath(await mkdtemp(join(tmpdir(), 'fw-dispatch-')));
  t.after(() => rm(runDir, { recursive: true, force: true }));
  const script = join(runDir, 'synthetic.jsx');
  await writeFile(script, '// never executed', { mode: 0o600 });
  const lockFilePath = join(runDir, 'host.lock');
  const receipts: string[] = [];
  const jobId = randomUUID();
  const dispatch = (stage: 'native_compose' | 'native_proof_render' | 'three_way_revision', steps: string[]) =>
    withDurableHostLock(jobId, async lock => {
      // Real validation and O_EXCL staging, stopping before subprocess creation.
      const stageFiles: AppleEventScriptRunner = async input => {
        const preflight = await validateRunnerPreflight({
          rawAppName: 'synthetic', rawHostRuntimeJsxPath: script, rawAllowedScriptRoot: runDir,
          rawExecutablePath: process.execPath, rawAllowedBinaries: [process.execPath], skipDefaultBinaryDiskCheck: true,
          maxStdoutBytes: 1024, maxStderrBytes: 1024, durableLock: lock,
        }, input, undefined);
        const files = await stageRunnerIpcArtifacts(preflight);
        const { details } = JSON.parse(await readFile(lockFilePath, 'utf8'));
        assert.equal(details.step, input.stepName);
        assert.match(details.step, /^[a-zA-Z0-9_-]{1,96}$/);
        assert.equal(files.resultPath, join(runDir, details.step + '-result.json'));
        receipts.push(details.step);
        return { ...files, parsedResult: {}, durationMs: 0, stdout: '', resultJson: '{}' };
      };
      const { runner } = guardStageDispatch({ runner: stageFiles }, { stage, digest: 'a'.repeat(64) }, lock);
      for (const stepName of steps) {
        await runner({ runDir, stepName, params: { operation: stepName, index: receipts.length } });
      }
    }, { lockFilePath, hostIdentity: 'synthetic', heartbeatIntervalMs: 0 });

  const proof = ['update-toc-and-folios', 'save-indd-derivative', 'reopen-indd-derivative',
    'verify-reopened-article-stories', 'native-image-qc-inspect', 'export-pdf-proof'];
  const edit = 'apply-selective-story-revision';
  await dispatch('native_compose', ['open-composed-idml']);
  await dispatch('native_proof_render', proof);
  await dispatch('native_proof_render', proof);
  await dispatch('three_way_revision', [edit, edit, ...proof, 'x'.repeat(128)]);
  assert.equal(receipts[0], 'open-composed-idml');
  assert.equal(new Set(receipts).size, 4 + proof.length * 3);
  for (const [index, step] of receipts.entries()) {
    assert.equal(JSON.parse(await readFile(join(runDir, step + '-params.json'), 'utf8')).index, index);
  }
});
