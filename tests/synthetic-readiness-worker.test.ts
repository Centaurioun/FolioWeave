import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawn as nodeSpawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { runSyntheticReadinessWorker } from '../packages/native-bridge/src/synthetic-readiness-worker.ts';

function syntheticScope() {
  return { projectId: 'project-1', documentId: 'document-1', sourceArtifactId: 'source-1', sourceSha256: 'a'.repeat(64),
    derivativeArtifactId: 'derivative-1', issuePlanId: 'plan-1', issuePlanVersion: 3, catalogRequestDigest: 'c'.repeat(64) };
}

test('fixed child returns a byte-bound mock receipt and reports exit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fw-worker-'));
  const filePath = join(dir, 'synthetic.idml');
  const lockPath = join(dir, 'worker.lock');
  try {
    const bytes = Buffer.from('synthetic IDML bytes only');
    await import('node:fs/promises').then(({ writeFile }) => writeFile(filePath, bytes, { mode: 0o600 }));
    const s = await stat(filePath);
    const events: import('../packages/native-bridge/src/synthetic-readiness-worker.ts').SyntheticLifecycleEvent[] = [];
    const spawnArgs: { command: string; args: readonly string[]; options: import('node:child_process').SpawnOptions } = { command: '', args: [], options: {} };
    const receipt = await runSyntheticReadinessWorker({
      jobId: 'job-1', scope: syntheticScope(), deadlineMs: 5000, materialization: {
        materializationId: 'mat-1', fileName: 'synthetic.idml', absolutePath: filePath, workspaceRoot: dir,
        device: s.dev, inode: s.ino, linkCount: 1, sizeBytes: s.size, sha256: createHash('sha256').update(bytes).digest('hex'),
      },
      }, { lockPath, spawn: ((command: string, args: readonly string[], options: import('node:child_process').SpawnOptions) => {
        spawnArgs.command = command; spawnArgs.args = args; spawnArgs.options = options;
        return nodeSpawn(command, [...args], options);
      }) as unknown as typeof import('node:child_process').spawn, onLifecycle: (event) => { events.push(event); } });
    assert.equal(receipt.kind, 'mock');
    assert.equal(receipt.hostContacted, false);
    assert.equal(receipt.requestId, 'job-1');
    assert.equal('nativeDocumentId' in receipt, false);
    assert.equal(receipt.sha256, createHash('sha256').update(await readFile(filePath)).digest('hex'));
    assert.ok(events.some((event) => event.state === 'running' && event.requestId === 'job-1'));
    assert.ok(events.some((event) => event.state === 'ready' && event.requestId === 'job-1'));
    const exit = events.find((event) => event.state === 'exited');
    assert.ok(exit);
    assert.equal(exit.requestId, 'job-1');
    assert.equal(exit.terminationAcknowledged, true, 'only the real child close event confirms worker process termination');
    assert.equal(exit.hostContacted, false, 'worker process exit is never treated as InDesign termination');
    assert.equal(spawnArgs.command, process.execPath);
    assert.deepEqual(spawnArgs.args.slice(0, 1), ['-e']);
    assert.equal(spawnArgs.options.shell, false);
    assert.deepEqual(spawnArgs.options.stdio, ['pipe', 'pipe', 'ignore']);
    assert.deepEqual(spawnArgs.options.env, {});
    assert.equal(spawnArgs.options.cwd, dir);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('worker lock is exclusive and never reclaimed as stale', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fw-worker-lock-'));
  const filePath = join(dir, 'x.idml');
  const lockPath = join(dir, 'worker.lock');
  try {
    const bytes = Buffer.from('x');
    await import('node:fs/promises').then(({ writeFile }) => writeFile(filePath, bytes, { mode: 0o600 }));
    const s = await stat(filePath);
    const input = { jobId: 'job-2', scope: syntheticScope(), deadlineMs: 5000, materialization: { materializationId: 'mat-2', fileName: 'x.idml', absolutePath: filePath, workspaceRoot: dir, device: s.dev, inode: s.ino, linkCount: 1 as const, sizeBytes: 1, sha256: createHash('sha256').update(bytes).digest('hex') } };
    await import('node:fs/promises').then(({ writeFile }) => writeFile(lockPath, 'stale-or-ambiguous', { mode: 0o600 }));
    await assert.rejects(runSyntheticReadinessWorker(input, { lockPath }), /lock/i);
    assert.equal(await readFile(lockPath, 'utf8'), 'stale-or-ambiguous');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('foreign child response cannot become a mock receipt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fw-worker-forged-'));
  const filePath = join(dir, 'x.idml');
  try {
    const bytes = Buffer.from('synthetic');
    await import('node:fs/promises').then(({ writeFile }) => writeFile(filePath, bytes, { mode: 0o600 }));
    const s = await stat(filePath);
    const corruptions: Array<(response: Record<string, unknown>) => void> = [
      (response) => { response.requestId = 'different-request'; },
      (response) => { response.sessionId = 'f'.repeat(32); },
      (response) => { response.nonce = 'f'.repeat(64); },
      (response) => { response.requestDigest = 'f'.repeat(64); },
      (response) => { response.parentPid = 99999; },
      (response) => { response.capability = 'execute-anything'; },
      (response) => { response.target = { ...(response.target as Record<string, unknown>), derivativeArtifactId: 'other-derivative' }; },
      (response) => { response.target = { ...(response.target as Record<string, unknown>), path: '/other/target.idml' }; },
    ];
    for (const [index, corrupt] of corruptions.entries()) {
      const lockPath = join(dir, `worker-${index}.lock`);
      const events: string[] = [];
      const nonce = (index + 1).toString(16).padStart(64, '0');
      const injectedSpawn = (() => {
        const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null; kill: () => boolean };
        child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.pid = 4321 + index; child.exitCode = null; child.signalCode = null; child.kill = () => false;
        setImmediate(() => child.emit('spawn'));
        const chunks: Buffer[] = [];
        child.stdin.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
        child.stdin.on('finish', () => {
          const request = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          assert.equal(request.requestId, 'job-forged');
          const requestTarget = request.target as Record<string, unknown>;
          assert.equal(requestTarget.path, request.path);
          assert.equal(requestTarget.projectId, 'project-1');
          assert.equal(requestTarget.documentId, 'document-1');
          assert.equal(requestTarget.sourceArtifactId, 'source-1');
          assert.equal(requestTarget.derivativeArtifactId, 'derivative-1');
          assert.equal(requestTarget.issuePlanVersion, 3);
          const response: Record<string, unknown> = { requestId: request.requestId, sessionId: request.sessionId, nonce: request.nonce,
            requestDigest: request.requestDigest, parentPid: request.parentPid, capability: 'inspect-idml-bytes', target: request.target,
            receipt: { kind: 'mock', hostContacted: false, sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length, device: s.dev, inode: s.ino, linkCount: 1 } };
          corrupt(response);
          child.stdout.end(JSON.stringify(response) + '\n');
          child.exitCode = 0;
          setImmediate(() => child.emit('close', 0, null));
        });
        return child;
      }) as unknown as typeof import('node:child_process').spawn;
      await assert.rejects(runSyntheticReadinessWorker({ jobId: 'job-forged', scope: syntheticScope(), deadlineMs: 5000, materialization: {
        materializationId: 'mat-forged', fileName: 'x.idml', absolutePath: filePath, workspaceRoot: dir, device: s.dev, inode: s.ino, linkCount: 1,
        sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
      } }, { lockPath, spawn: injectedSpawn, sessionId: (index + 1).toString(16).padStart(32, '0'), nonce, onLifecycle: (event) => { events.push(event.state); } }), /does not match/);
      assert.ok(events.includes('unknown-outcome'));
      assert.ok(events.includes('termination-acknowledged'));
      assert.ok(!events.includes('exited'));
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('dispatched timeout retains the workspace lock and blocks replay until reconciliation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fw-worker-timeout-'));
  const filePath = join(dir, 'x.idml');
  const lockPath = join(dir, 'worker.lock');
  try {
    const bytes = Buffer.from('synthetic');
    await import('node:fs/promises').then(({ writeFile }) => writeFile(filePath, bytes, { mode: 0o600 }));
    const s = await stat(filePath);
    const input = { jobId: 'job-timeout', scope: syntheticScope(), deadlineMs: 5_000, materialization: { materializationId: 'mat-timeout', fileName: 'x.idml', absolutePath: filePath, workspaceRoot: dir,
      device: s.dev, inode: s.ino, linkCount: 1 as const, sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } };
    const hangingSpawn = (() => {
      const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; pid: number; exitCode: number | null; signalCode: NodeJS.Signals | null; kill: () => boolean };
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.pid = 7654; child.exitCode = null; child.signalCode = null; child.kill = () => false;
      setImmediate(() => child.emit('spawn'));
      return child;
    }) as unknown as typeof import('node:child_process').spawn;
    const events: string[] = [];
    await assert.rejects(runSyntheticReadinessWorker(input, { lockPath, spawn: hangingSpawn, timeoutMs: 10, onLifecycle: (event) => { events.push(event.state); } }), /unknown|deadline/i);
    assert.ok(events.includes('cancellation-requested'));
    assert.ok(events.includes('unknown-outcome'));
    assert.ok(!events.includes('termination-acknowledged'));
    assert.match(await readFile(lockPath, 'utf8'), /job-timeout/);
    await assert.rejects(runSyntheticReadinessWorker({ ...input, jobId: 'job-retry' }, { lockPath, spawn: hangingSpawn }), /lock/i);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('child refuses path replacement and hard-link aliases at the actual file open', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fw-worker-path-race-'));
  const filePath = join(dir, 'target.idml');
  const lockPath = join(dir, 'worker.lock');
  try {
    const bytes = Buffer.from('authorized synthetic IDML');
    await import('node:fs/promises').then(({ writeFile }) => writeFile(filePath, bytes, { mode: 0o600 }));
    const original = await stat(filePath);
    const input = { jobId: 'job-path-race', scope: syntheticScope(), deadlineMs: 5000, materialization: { materializationId: 'mat-path-race', fileName: 'target.idml', absolutePath: filePath, workspaceRoot: dir,
      device: original.dev, inode: original.ino, linkCount: 1 as const, sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } };

    await import('node:fs/promises').then(async ({ rename, writeFile }) => {
      await rename(filePath, join(dir, 'old.idml'));
      await writeFile(filePath, Buffer.from('replacement IDML bytes'), { mode: 0o600 });
    });
    await assert.rejects(runSyntheticReadinessWorker(input, { lockPath }), /without a successful receipt|identity/i);
    await rm(lockPath, { force: true }); // test fixture performs the explicit reconciliation cleanup

    await import('node:fs/promises').then(async ({ link }) => link(filePath, join(dir, 'alias.idml')));
    const replacement = await stat(filePath);
    await assert.rejects(runSyntheticReadinessWorker({ ...input, jobId: 'job-hardlink', materialization: { ...input.materialization,
      device: replacement.dev, inode: replacement.ino, sizeBytes: replacement.size, sha256: createHash('sha256').update(await readFile(filePath)).digest('hex') } }, { lockPath }), /without a successful receipt|identity/i);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
