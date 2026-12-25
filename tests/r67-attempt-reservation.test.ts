import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createR67IssuerForTest, createR67ReservationForTest } from '../scripts/r67-attempt-reservation.ts';

function fixture() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'r67-test-')));
  const repoPath = path.join(base, 'repo');
  const root = path.join(base, 'campaign');
  mkdirSync(repoPath);
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: repoPath, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Synthetic');
  function commit(value: string) {
    writeFileSync(path.join(repoPath, 'file'), value);
    git('add', 'file');
    git('commit', '-qm', value);
    return { repoPath, head: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'), author: 'builder' };
  }
  const options = commit('initial');
  return { base, repoPath, root, options, commit, claim: createR67ReservationForTest(root),
    close: () => rmSync(base, { recursive: true, force: true }) };
}

function review(root: string, ordinal: number, candidate: ReturnType<ReturnType<typeof fixture>['commit']>, digest: string, reviewer = 'reviewer') {
  writeFileSync(path.join(root, `review-${ordinal}.json`), JSON.stringify({
    version: 1, ordinal, head: candidate.head, tree: candidate.tree, author: candidate.author,
    reviewer, priorReceiptSha256: digest, decision: 'approved',
  }), { mode: 0o600 });
}

test('consumes before finish and blocks pending or uncertain outcomes', () => {
  const f = fixture();
  try {
    const first = f.claim(f.options);
    assert.equal(first.ordinal, 1);
    assert.throws(() => f.claim(f.options));
    const receipt = first.finish({ outcome: 'uncertain', code: 'UNKNOWN_OUTCOME' });
    assert.equal(receipt.sha256, createHash('sha256').update(readFileSync(path.join(f.root, 'terminal-1.json'))).digest('hex'));
    assert.throws(() => first.finish({ outcome: 'failed', code: 'PROBE_FAILED' }));
    const next = f.commit('correction');
    review(f.root, 2, next, receipt.sha256);
    assert.throws(() => f.claim(next));
  } finally { f.close(); }
});

test('requires reviewed corrected candidate and prior terminal digest, maximum three', () => {
  const f = fixture();
  try {
    const one = f.claim(f.options);
    const terminal = one.finish({ outcome: 'failed', code: 'PROBE_FAILED' });
    const two = f.commit('second');
    assert.throws(() => f.claim(two));
    review(f.root, 2, two, terminal.sha256, 'builder');
    assert.throws(() => f.claim(two));
    review(f.root, 2, two, '0'.repeat(64));
    assert.throws(() => f.claim(two));
    review(f.root, 2, two, terminal.sha256);
    const second = f.claim(two);
    assert.equal(second.ordinal, 2);
    const terminal2 = second.finish({ outcome: 'failed', code: 'PREFLIGHT_FAILED' });
    const three = f.commit('third');
    review(f.root, 3, three, terminal2.sha256);
    const third = f.claim(three);
    assert.equal(third.ordinal, 3);
    const terminal3 = third.finish({ outcome: 'failed', code: 'PROBE_FAILED' });
    const four = f.commit('fourth');
    review(f.root, 4, four, terminal3.sha256);
    assert.throws(() => f.claim(four));
  } finally { f.close(); }
});

test('rejects dirty tracked files, wrong identity, unsafe root and symlink evidence', () => {
  const f = fixture();
  try {
    writeFileSync(path.join(f.repoPath, 'file'), 'dirty');
    assert.throws(() => f.claim(f.options));
    const clean = f.commit('clean');
    assert.throws(() => f.claim({ ...clean, head: f.options.head }));
    assert.throws(() => f.claim({ ...clean, tree: f.options.tree }));
    mkdirSync(f.root, { mode: 0o755 });
    chmodSync(f.root, 0o755);
    assert.throws(() => f.claim(clean));
    chmodSync(f.root, 0o700);
    symlinkSync(path.join(f.repoPath, 'file'), path.join(f.root, 'claim-1.json'));
    assert.throws(() => f.claim(clean));
  } finally { f.close(); }
});

test('rejects invalid terminal codes without releasing reservation', () => {
  const f = fixture();
  try {
    const one = f.claim(f.options);
    assert.throws(() => one.finish({ outcome: 'passed', code: 'PROBE_FAILED' }));
    assert.throws(() => one.finish({ outcome: 'failed', code: 'private data' } as never));
    assert.throws(() => f.claim(f.options));
  } finally { f.close(); }
});

test('detects tracked byte changes hidden from git status', () => {
  const f = fixture();
  try {
    execFileSync('/usr/bin/git', ['update-index', '--assume-unchanged', 'file'], { cwd: f.repoPath });
    writeFileSync(path.join(f.repoPath, 'file'), 'hidden change');
    assert.equal(execFileSync('/usr/bin/git', ['status', '--porcelain', '--untracked-files=no'], {
      cwd: f.repoPath, encoding: 'utf8',
    }), '');
    assert.throws(() => f.claim(f.options), /TRACKED_CONTENT_MISMATCH/);
  } finally { f.close(); }
});

test('rejects modified review evidence after it has been bound to a claim', () => {
  const f = fixture();
  try {
    const first = f.claim(f.options);
    const prior = first.finish({ outcome: 'failed', code: 'PROBE_FAILED' });
    const second = f.commit('second');
    review(f.root, 2, second, prior.sha256);
    const claim = f.claim(second);
    const terminal = claim.finish({ outcome: 'failed', code: 'PROBE_FAILED' });
    review(f.root, 2, second, prior.sha256, 'other-reviewer');
    const third = f.commit('third');
    review(f.root, 3, third, terminal.sha256);
    assert.throws(() => f.claim(third), /BROKEN_CHAIN/);
  } finally { f.close(); }
});

test('separate processes cannot claim the same campaign concurrently', async () => {
  const f = fixture();
  try {
    const source = `import {createR67ReservationForTest} from './scripts/r67-attempt-reservation.ts';
      try { const c=createR67ReservationForTest(${JSON.stringify(f.root)})(${JSON.stringify(f.options)}); console.log(c.ordinal); }
      catch { process.exitCode=1; }`;
    const launch = () => new Promise<number | null>(resolve => {
      const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], { stdio: 'ignore' });
      child.on('exit', resolve);
    });
    const codes = await Promise.all([launch(), launch(), launch()]);
    assert.equal(codes.filter(code => code === 0).length, 1);
  } finally { f.close(); }
});

test('launch capability is issuer-bound, journal-bound, and single use', () => {
  const f = fixture();
  try {
    const issuer = createR67IssuerForTest(f.root);
    const other = createR67IssuerForTest(f.root);
    const attempt = issuer.claim(f.options);
    assert.throws(() => other.consume(attempt, attempt.runId), /INVALID_CAPABILITY/);
    assert.throws(() => issuer.consume({ ...attempt }, attempt.runId), /INVALID_CAPABILITY/);
    issuer.consume(attempt, attempt.runId);
    assert.throws(() => issuer.consume(attempt, attempt.runId), /INVALID_CAPABILITY/);
    attempt.finish({ outcome: 'failed', code: 'PREFLIGHT_FAILED' });
    const next = f.commit('corrected');
    const prior = createHash('sha256').update(readFileSync(path.join(f.root, 'terminal-1.json'))).digest('hex');
    review(f.root, 2, next, prior);
    const second = issuer.claim(next);
    assert.throws(() => issuer.consume(second, 'wrong-run'), /CLAIM_CHANGED/);
    assert.throws(() => issuer.consume(second, second.runId), /INVALID_CAPABILITY/);
  } finally { f.close(); }
});

test('third attempt cannot reuse any earlier candidate tree', () => {
  const f = fixture();
  try {
    const first = f.claim(f.options).finish({ outcome: 'failed', code: 'PROBE_FAILED' });
    const second = f.commit('second');
    review(f.root, 2, second, first.sha256);
    const terminal = f.claim(second).finish({ outcome: 'failed', code: 'PROBE_FAILED' });
    const reused = f.commit('initial');
    assert.equal(reused.tree, f.options.tree);
    assert.notEqual(reused.head, f.options.head);
    review(f.root, 3, reused, terminal.sha256);
    assert.throws(() => f.claim(reused), /CORRECTION_REQUIRED/);
  } finally { f.close(); }
});
