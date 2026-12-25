import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openExecutionAuthority, executionAdmissionRequestDigest } from '../src/server/execution-authority-store.ts';
import { testAuthorityOptions } from './fixtures/r60-authority-crash.ts';

const actorId = 'synthetic-actor';
const tables = ['runs', 'approvals', 'admissions', 'reservations', 'pre_intent_bindings',
  'dispatch_bindings', 'retirements', 'recovery_receipts', 'audit'] as const;
function snapshot(root: string) {
  const db = new DatabaseSync(join(root, 'execution-authority-v1.sqlite'), { readOnly: true });
  try {
    return Object.fromEntries(tables.map(table => [table, db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()]));
  } finally { db.close(); }
}

async function killAtCommit(root: string, action: string, side: 'before' | 'after', args: object,
  beforeBarrier: () => ReturnType<typeof snapshot>) {
  const child = fork(new URL('./fixtures/r60-authority-crash.ts', import.meta.url),
    [JSON.stringify({ root, action, side, args })], { execArgv: ['--experimental-strip-types'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let stderr = '', stdout = '';
  child.stderr?.on('data', chunk => { stderr += String(chunk); });
  const timeout = setTimeout(() => child.kill('SIGKILL'), 15_000);
  try {
    const before = await new Promise<ReturnType<typeof snapshot>>((resolve, reject) => {
      child.once('message', message => {
        if ((message as { type: string }).type !== 'ready') return reject(new Error(JSON.stringify(message)));
        try { const state = beforeBarrier(); child.send('go'); resolve(state); } catch (error) { reject(error); }
      });
      child.on('message', message => {
        if ((message as { type: string }).type === 'error') reject(new Error(JSON.stringify(message)));
      });
      child.once('error', reject);
      child.once('exit', (code, signal) => reject(new Error('early exit ' + (code ?? signal) + ' ' + stderr)));
    });
    await new Promise<void>((resolve, reject) => {
      child.stdout?.on('data', chunk => {
        stdout += String(chunk);
        if (stdout.includes('R60_COMMIT_BARRIER')) {
          if (!child.kill('SIGKILL')) reject(new Error('kill failed'));
        }
      });
      child.once('exit', (_code, signal) => {
        if (signal === 'SIGKILL' && stdout.includes('R60_COMMIT_BARRIER')) resolve();
        else reject(new Error('missing barrier ' + (signal ?? _code) + ' ' + stderr));
      });
    });
    return before;
  } finally { clearTimeout(timeout); child.kill('SIGKILL'); }
}

const cases = ['issueApproval', 'admit', 'reserve', 'prepareHostLock', 'beginDispatch', 'retire',
  'successor', 'successorAdmit', 'completeRecovery', 'completePreIntentRecovery'] as const;
for (const action of cases) for (const side of ['before', 'after'] as const) {
  test(`${action}: SIGKILL ${side} production commit`, async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'fw-r60-crash-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const store = openExecutionAuthority({ dataRoot: root, initialize: true, ...testAuthorityOptions });
    const run = store.createRun({ actorId, scope: { productionRunId: randomUUID() } });
    const base = { runId: run.runId, actorId };
    const approvalInput = { ...base, expiresAt: 10000 };
    let args: object = approvalInput;
    let event = '';
    let expectedState = '';
    if (action === 'issueApproval') {
      event = 'approval-issued'; expectedState = 'approved';
    } else {
      const approval = store.issueApproval(approvalInput);
      const admissionInput = { ...base, approvalId: approval.approvalId, idempotencyKey: 'key',
        requestDigest: executionAdmissionRequestDigest(run.runId, run.scopeDigest, approval.approvalId, 'key') };
      if (action === 'admit') {
        args = admissionInput; event = 'admitted'; expectedState = 'queued';
      } else {
        const admission = store.admit(admissionInput);
        const reserveInput = { ...base, admissionId: admission.admissionId };
        if (action === 'reserve') {
          args = reserveInput; event = 'reserved'; expectedState = 'reserved';
        } else if (action === 'retire' || action === 'successor' || action === 'successorAdmit') {
          if (action === 'retire') {
            args = reserveInput; event = 'retired'; expectedState = 'retired';
          } else {
            const { retirementDigest } = store.retire(reserveInput);
            const successor = { ...approvalInput, retirementDigest };
            if (action === 'successorAdmit') {
              const issued = store.issueApproval(successor);
              args = { ...base, approvalId: issued.approvalId, idempotencyKey: 'successor-key',
                requestDigest: executionAdmissionRequestDigest(run.runId, run.scopeDigest, issued.approvalId, 'successor-key') };
              event = 'admitted'; expectedState = 'queued';
            } else {
              args = successor; event = 'approval-issued'; expectedState = 'approved';
            }
          }
        } else {
          const reservation = store.reserve(reserveInput);
          const identity = { ...base, ...reservation };
          const dispatch = { runId: run.runId, ...reservation,
            hostBinding: { jobId: admission.jobId, hostLockId: 'synthetic-lock', runDir: '/synthetic/r60' } };
          if (action === 'prepareHostLock') {
            args = dispatch; event = 'host-lock-prepared'; expectedState = 'reserved';
          } else if (action === 'beginDispatch') {
            args = dispatch; event = 'dispatch-intent'; expectedState = 'dispatching';
          } else if (action === 'completePreIntentRecovery') {
            store.prepareHostLock(dispatch); store.beginPreIntentRecovery(identity);
            args = identity; event = 'retired'; expectedState = 'retired';
          } else {
            store.prepareHostLock(dispatch); store.beginDispatch(dispatch); await store.prepareRecovery(identity);
            args = identity; event = 'recovery-completed'; expectedState = 'failed';
          }
        }
        if (action !== 'beginDispatch' && action !== 'prepareHostLock') {
          const replay = store.admit(admissionInput);
          assert.deepEqual(replay, admission);
        }
      }
    }
    store.close();
    const before = await killAtCommit(root, action, side, args, () => snapshot(root));
    const reopened = openExecutionAuthority({ dataRoot: root, ...testAuthorityOptions });
    try {
      const after = snapshot(root);
      const repeat = async () => {
        switch (action) {
          case 'issueApproval': case 'successor': return reopened.issueApproval(args as Parameters<typeof reopened.issueApproval>[0]);
          case 'admit': case 'successorAdmit': return reopened.admit(args as Parameters<typeof reopened.admit>[0]);
          case 'reserve': return reopened.reserve(args as Parameters<typeof reopened.reserve>[0]);
          case 'prepareHostLock': return reopened.prepareHostLock(args as Parameters<typeof reopened.prepareHostLock>[0]);
          case 'beginDispatch': return reopened.beginDispatch(args as Parameters<typeof reopened.beginDispatch>[0]);
          case 'retire': return reopened.retire(args as Parameters<typeof reopened.retire>[0]);
          case 'completeRecovery': return reopened.completeRecovery(args as Parameters<typeof reopened.completeRecovery>[0]);
          case 'completePreIntentRecovery': return reopened.completePreIntentRecovery(args as Parameters<typeof reopened.completePreIntentRecovery>[0]);
        }
      };
      if (side === 'before') {
        assert.deepEqual(after, before);
        if (action === 'beginDispatch') {
          // The dead prebinding owner cannot be impersonated by a retry.
          await assert.rejects(repeat, /HOST_BINDING_MISMATCH/);
          assert.deepEqual(snapshot(root), before);
        } else {
          await repeat();
          const retried = snapshot(root);
          assert.equal(retried.audit!.length, before.audit!.length + (action === 'completePreIntentRecovery' ? 2 : 1));
          assert.equal(retried.audit!.at(-1)?.event, event);
          assert.equal(reopened.getRun(run.runId, actorId).state, expectedState);
        }
      } else {
        assert.equal(after.audit!.length, before.audit!.length + (action === 'completePreIntentRecovery' ? 2 : 1));
        assert.equal(after.audit!.at(-1)?.event, event);
        assert.equal(reopened.getRun(run.runId, actorId).state, expectedState);
        if (action === 'admit' || action === 'successorAdmit' || action === 'completeRecovery') await repeat();
        else await assert.rejects(repeat);
        assert.deepEqual(snapshot(root), after);
      }
    } finally { reopened.close(); }
  });
}
