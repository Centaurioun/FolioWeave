import { createHash, randomBytes } from 'node:crypto';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, open, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { buildScrubbedChildEnv } from './child-env.ts';

const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_RESPONSE_BYTES = 4096;
const MAX_DEADLINE_MS = 30_000;
const CAPABILITY = 'inspect-idml-bytes';
const consumedNonces = new Set<string>();

function hasControlOrNul(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function hasTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]/).includes('..');
}

export interface SyntheticMaterialization {
  readonly materializationId: string;
  readonly fileName: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly device: number;
  readonly inode: number;
  readonly linkCount: 1;
  /** In-process catalog authority; never serialized to the child. */
  readonly workspaceRoot: string;
  /** In-process catalog path; must resolve to workspaceRoot/fileName. */
  readonly absolutePath: string;
}

/** Server-resolved job scope carried through the private IPC frame. */
export interface SyntheticWorkerScope {
  readonly projectId: string;
  readonly documentId: string;
  readonly sourceArtifactId: string;
  readonly sourceSha256: string;
  readonly derivativeArtifactId: string;
  readonly issuePlanId: string;
  readonly issuePlanVersion: number;
  readonly catalogRequestDigest: string;
}

export interface SyntheticWorkerInput {
  readonly jobId: string;
  readonly scope: SyntheticWorkerScope;
  readonly materialization: SyntheticMaterialization;
  readonly deadlineMs: number;
}

export interface SyntheticLifecycleEvent {
  readonly state: 'locked' | 'ready' | 'running' | 'cancellation-requested' | 'termination-acknowledged' | 'response-received' | 'exited' | 'unknown-outcome' | 'refused';
  readonly sessionId: string;
  /** Existing durable readiness job ID; also the one-use IPC request identifier. */
  readonly requestId: string;
  readonly childPid?: number;
  readonly requestDigest: string;
  readonly nonceDigest: string;
  readonly deadlineAt: string;
  readonly occurredAt: string;
  readonly hostContacted: false;
  /** Confirms only this direct child process closed; it says nothing about InDesign. */
  readonly terminationAcknowledged?: boolean;
  readonly exitCode?: number | null;
  readonly exitSignal?: NodeJS.Signals | null;
  readonly responseDigest?: string;
}

export interface SyntheticReadinessReceipt {
  readonly kind: 'mock';
  readonly hostContacted: false;
  readonly jobId: string;
  readonly requestId: string;
  readonly materializationId: string;
  readonly fileName: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly device: number;
  readonly inode: number;
  readonly linkCount: 1;
  readonly requestDigest: string;
  readonly sessionId: string;
  readonly nonce: string;
  readonly capability: typeof CAPABILITY;
}

export interface SyntheticWorkerOptions {
  readonly lockPath: string;
  readonly onLifecycle?: (event: SyntheticLifecycleEvent) => void | Promise<void>;
  /** Deterministic seams for fault tests. Production defaults are fixed. */
  readonly spawn?: typeof nodeSpawn;
  readonly sessionId?: string;
  readonly nonce?: string;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

const CHILD = String.raw`const fs=require('node:fs'), crypto=require('node:crypto'); let data=''; process.stdin.setEncoding('utf8'); process.stdin.on('data',c=>{data+=c;if(Buffer.byteLength(data)>16384)process.exit(21)}); process.stdin.on('end',()=>{try{if(!data.endsWith('\n')||data.indexOf('\n')!==data.length-1)process.exit(22);const q=JSON.parse(data),keys=['requestId','sessionId','nonce','requestDigest','parentPid','path','deadlineMs','capability','target'];if(!q||Object.keys(q).length!==keys.length||!keys.every(k=>Object.hasOwn(q,k))||q.parentPid!==process.ppid||typeof q.requestId!=='string'||!q.requestId||q.capability!=='inspect-idml-bytes'||!Number.isSafeInteger(q.deadlineMs)||q.deadlineMs<1||q.deadlineMs>30000||q.target.path!==q.path)process.exit(26);const fd=fs.openSync(q.path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);try{const s=fs.fstatSync(fd);if(!s.isFile()||s.dev!==q.target.device||s.ino!==q.target.inode||s.nlink!==1||s.size!==q.target.sizeBytes)process.exit(23);const b=fs.readFileSync(fd),after=fs.fstatSync(fd),hash=crypto.createHash('sha256').update(b).digest('hex');if(b.length!==q.target.sizeBytes||after.dev!==s.dev||after.ino!==s.ino||after.nlink!==1||hash!==q.target.sha256)process.exit(24);const r={requestId:q.requestId,sessionId:q.sessionId,nonce:q.nonce,requestDigest:q.requestDigest,parentPid:process.ppid,capability:'inspect-idml-bytes',target:q.target,receipt:{kind:'mock',hostContacted:false,sha256:hash,sizeBytes:b.length,device:s.dev,inode:s.ino,linkCount:1}};process.stdout.write(JSON.stringify(r)+'\n')}finally{fs.closeSync(fd)}}catch{process.exit(25)}});`;

const sha = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const iso = (ms: number): string => new Date(ms).toISOString();
function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
function fail(message: string): never { throw new Error(message); }

function validate(input: SyntheticWorkerInput, options: SyntheticWorkerOptions): { path: string; target: Record<string, unknown>; request: Record<string, unknown>; digest: string } {
  const m = input?.materialization;
  const scope = input?.scope;
  if (!options || typeof options.lockPath !== 'string' || options.lockPath.length === 0 || options.lockPath.length > 2048 ||
      hasControlOrNul(options.lockPath) || !isAbsolute(options.lockPath) || hasTraversalSegment(options.lockPath) ||
      !basename(options.lockPath) || basename(options.lockPath) === '.' || basename(options.lockPath) === '..') fail('Invalid synthetic worker lockPath.');
  if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > MAX_DEADLINE_MS)) fail('Invalid synthetic worker timeoutMs.');
  if (!input || typeof input.jobId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.jobId) ||
      !scope || !/^[A-Za-z0-9._:-]{1,128}$/.test(scope.projectId) || !/^[A-Za-z0-9._:-]{1,128}$/.test(scope.documentId) ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(scope.sourceArtifactId) || !/^[a-f0-9]{64}$/.test(scope.sourceSha256) ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(scope.derivativeArtifactId) || !/^[A-Za-z0-9._:-]{1,128}$/.test(scope.issuePlanId) ||
      !Number.isSafeInteger(scope.issuePlanVersion) || scope.issuePlanVersion < 1 || !/^[a-f0-9]{64}$/.test(scope.catalogRequestDigest) ||
      !m || typeof m.materializationId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(m.materializationId) ||
      typeof m.fileName !== 'string' || hasControlOrNul(m.fileName) || !m.fileName.endsWith('.idml') || m.fileName !== basename(m.fileName) || m.fileName.includes(sep) || m.fileName.includes('\\') || m.fileName === '.' || m.fileName === '..' ||
      typeof m.workspaceRoot !== 'string' || hasControlOrNul(m.workspaceRoot) || !isAbsolute(m.workspaceRoot) || hasTraversalSegment(m.workspaceRoot) ||
      typeof m.absolutePath !== 'string' || hasControlOrNul(m.absolutePath) || !isAbsolute(m.absolutePath) || hasTraversalSegment(m.absolutePath) ||
      resolve(m.absolutePath) !== resolve(m.workspaceRoot, m.fileName) ||
      !/^[a-f0-9]{64}$/.test(m.sha256) || !Number.isSafeInteger(m.sizeBytes) || m.sizeBytes < 0 || m.sizeBytes > 64 * 1024 * 1024 ||
      !Number.isSafeInteger(m.device) || !Number.isSafeInteger(m.inode) || m.linkCount !== 1 ||
      !Number.isSafeInteger(input.deadlineMs) || input.deadlineMs < 1 || input.deadlineMs > MAX_DEADLINE_MS) fail('Invalid synthetic worker request.');
  const path = resolve(m.workspaceRoot, m.fileName);
  const target = { ...scope, path, derivativeSha256: m.sha256, materializationId: m.materializationId, fileName: m.fileName, sha256: m.sha256, sizeBytes: m.sizeBytes, device: m.device, inode: m.inode, linkCount: m.linkCount };
  const request = { jobId: input.jobId, materializationId: m.materializationId, target, capability: CAPABILITY, deadlineMs: input.deadlineMs };
  return { path, target, request, digest: sha(JSON.stringify(request)) };
}

export async function runSyntheticReadinessWorker(input: SyntheticWorkerInput, options: SyntheticWorkerOptions): Promise<SyntheticReadinessReceipt> {
  const prepared = validate(input, options);
  if (options.signal?.aborted) fail('Worker request was cancelled before dispatch.');
  const now = options.now ?? Date.now;
  const sessionId = options.sessionId ?? randomBytes(16).toString('hex');
  const nonce = options.nonce ?? randomBytes(32).toString('hex');
  if (hasControlOrNul(sessionId) || hasControlOrNul(nonce) || !/^[a-f0-9]{32,128}$/.test(sessionId) || !/^[a-f0-9]{32,128}$/.test(nonce) || consumedNonces.has(nonce)) fail('Session or nonce is invalid or already consumed.');
  consumedNonces.add(nonce); // A failed/dispatched nonce is never made available for retry.
  const parentPid = process.pid;
  const requestId = input.jobId;
  const requestDigest = sha(JSON.stringify({ requestId, sessionId, nonce, parentPid, path: prepared.path, request: prepared.request }));
  const startedAt = now();
  const deadlineAt = startedAt + input.deadlineMs;
  const event = async (state: SyntheticLifecycleEvent['state'], fields: Partial<SyntheticLifecycleEvent> = {}): Promise<void> => {
    await options.onLifecycle?.({ state, sessionId, requestId, requestDigest, nonceDigest: sha(nonce), deadlineAt: iso(deadlineAt), occurredAt: iso(now()), hostContacted: false, ...fields });
  };
  try {
    const [rootStat, fileStat, realRoot, realFileDir, realFile] = await Promise.all([
      lstat(input.materialization.workspaceRoot),
      lstat(prepared.path),
      realpath(input.materialization.workspaceRoot),
      realpath(dirname(prepared.path)),
      realpath(prepared.path),
    ]);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !fileStat.isFile() || fileStat.isSymbolicLink() ||
        realFileDir !== realRoot || realFile !== join(realRoot, input.materialization.fileName)) {
      await event('refused');
      fail('Synthetic worker materialization path is a symlink or escapes workspaceRoot.');
    }
    if (!options.spawn) {
      await access(process.execPath, fsConstants.X_OK);
    }
  } catch (error) {
    await event('refused');
    fail(error instanceof Error ? error.message : 'Synthetic worker materialization or executable is unsafe.');
  }
  try {
    const lockDirectory = await lstat(dirname(options.lockPath));
    if (!lockDirectory.isDirectory() || lockDirectory.isSymbolicLink() || (lockDirectory.mode & 0o077) !== 0 || lockDirectory.uid !== process.getuid?.()) fail('Worker lock directory must be private and owned by this user.');
  } catch { await event('refused'); fail('Synthetic worker lock directory is unavailable or unsafe.'); }
  let lock;
  try {
    lock = await open(options.lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW, 0o600);
  } catch { await event('refused'); fail('Synthetic worker lock is held or unsafe; stale locks are not reclaimed.'); }
  await lock.writeFile(JSON.stringify({ jobId: input.jobId, sessionId, requestDigest, createdAt: iso(now()) }));
  const openedLock = await lock.stat();
  if (!openedLock.isFile() || openedLock.nlink !== 1 || (openedLock.mode & 0o077) !== 0) { await lock.close(); await event('refused'); fail('Synthetic worker lock is unsafe.'); }
  const lockIdentity = { dev: openedLock.dev, ino: openedLock.ino };
  await lock.sync();
  await lock.close();
  await event('locked');
  let child: ChildProcess | undefined;
  let spawned: Promise<void>;
  let dispatched = false;
  let preserveLock = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let removeAbortListener: (() => void) | undefined;
  let responseBytes = Buffer.alloc(0);
  let responseValue: unknown;
  let responseError: Error | undefined;
  const closePromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveClose, rejectClose) => {
    try {
      child = (options.spawn ?? nodeSpawn)(process.execPath, ['-e', CHILD], { shell: false, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, cwd: dirname(prepared.path), env: buildScrubbedChildEnv([]) });
    } catch (error) { rejectClose(error); return; }
    spawned = new Promise<void>((resolveSpawn, rejectSpawn) => {
      child!.once('spawn', resolveSpawn);
      child!.once('error', rejectSpawn);
    });
    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (responseBytes.byteLength + buffer.byteLength > MAX_RESPONSE_BYTES) {
        responseError = new Error('Oversized worker response.');
        try { child?.kill('SIGKILL'); } catch { /* process close remains the authority */ }
        return;
      }
      responseBytes = Buffer.concat([responseBytes, buffer]);
    });
    child.stdout?.on('error', (error) => { responseError = error; });
    child.on('error', rejectClose);
    child.on('close', (code, signal) => resolveClose({ code, signal }));
  });
  const pid = child?.pid;
  try {
    if (!child?.stdin || !pid) fail('Worker process failed to start.');
    const startupRemaining = Math.min(deadlineAt - now(), options.timeoutMs ?? input.deadlineMs);
    if (startupRemaining <= 0 || options.signal?.aborted) fail('Worker deadline or cancellation arrived before dispatch.');
    await Promise.race([spawned!, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Worker startup deadline elapsed.')), startupRemaining); })]);
    if (timeout) clearTimeout(timeout);
    timeout = undefined;
    if (now() >= deadlineAt || options.signal?.aborted) fail('Worker deadline or cancellation arrived before dispatch.');
    await event('ready', { childPid: pid });
    if (now() >= deadlineAt || options.signal?.aborted) fail('Worker deadline or cancellation arrived before dispatch.');
    const request = { requestId, sessionId, nonce, requestDigest, parentPid, path: prepared.path, deadlineMs: input.deadlineMs, capability: CAPABILITY, target: prepared.target };
    const frame = Buffer.from(JSON.stringify(request) + '\n');
    if (frame.byteLength > MAX_REQUEST_BYTES) fail('Worker request exceeds size bound.');
    await event('running', { childPid: pid });
    dispatched = true;
    child.stdin.end(frame);
    const remaining = Math.min(options.timeoutMs ?? input.deadlineMs, deadlineAt - now());
    if (remaining <= 0) fail('Worker deadline elapsed.');
    const cancellation = new Promise<never>((_, reject) => {
      if (!options.signal) return;
      const onAbort = (): void => reject(new Error('Worker request cancelled; outcome unknown.'));
      options.signal.addEventListener('abort', onAbort, { once: true });
      removeAbortListener = () => options.signal?.removeEventListener('abort', onAbort);
    });
    // Node's child `close` event follows OS process exit and stdio closure. It is
    // process-level evidence for this synthetic worker only, never host evidence.
    const close = await Promise.race([
      closePromise,
      cancellation,
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Worker deadline elapsed; outcome unknown.')), remaining); }),
    ]);
    removeAbortListener?.();
    if (timeout) clearTimeout(timeout);
    if (close.code !== 0 || close.signal !== null) fail('Worker exited without a successful receipt.');
    if (responseError || responseBytes.length === 0 || responseBytes.length > MAX_RESPONSE_BYTES || responseBytes[responseBytes.length - 1] !== 10 || responseBytes.subarray(0, -1).includes(10)) fail('Malformed or bounded worker response required.');
    const responseText = responseBytes.subarray(0, -1).toString('utf8');
    try { responseValue = JSON.parse(responseText); } catch { fail('Worker response is not JSON.'); }
    if (JSON.stringify(responseValue) !== responseText) fail('Worker response is not a canonical, duplicate-free envelope.');
    const outer = responseValue as Record<string, unknown>;
    if (!exactKeys(outer, ['requestId', 'sessionId', 'nonce', 'requestDigest', 'parentPid', 'capability', 'target', 'receipt']) ||
        outer.requestId !== requestId || outer.sessionId !== sessionId || outer.nonce !== nonce || outer.requestDigest !== requestDigest || outer.parentPid !== parentPid || outer.capability !== CAPABILITY ||
        JSON.stringify(outer.target) !== JSON.stringify(prepared.target)) fail('Worker response envelope does not match the request.');
    const receipt = outer.receipt;
    if (!exactKeys(receipt, ['kind', 'hostContacted', 'sha256', 'sizeBytes', 'device', 'inode', 'linkCount']) ||
        receipt.kind !== 'mock' || receipt.hostContacted !== false || receipt.sha256 !== input.materialization.sha256 ||
        receipt.sizeBytes !== input.materialization.sizeBytes || receipt.device !== input.materialization.device ||
        receipt.inode !== input.materialization.inode || receipt.linkCount !== 1 || now() > deadlineAt) fail('Synthetic receipt does not match the materialized file or deadline.');
    await event('response-received', { childPid: pid, responseDigest: sha(responseBytes) });
    await event('exited', { childPid: pid, exitCode: close.code, terminationAcknowledged: true, responseDigest: sha(responseBytes) });
    return Object.freeze({ kind: 'mock', hostContacted: false, jobId: input.jobId, requestId, materializationId: input.materialization.materializationId, fileName: input.materialization.fileName, sha256: input.materialization.sha256, sizeBytes: input.materialization.sizeBytes, device: input.materialization.device, inode: input.materialization.inode, linkCount: 1, requestDigest, sessionId, nonce, capability: CAPABILITY });
  } catch (error) {
    if (timeout) clearTimeout(timeout);
    let terminationAcknowledged = false;
    let observedExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    if (dispatched) {
      preserveLock = true;
      try { await event('cancellation-requested', { childPid: pid }); } catch { /* journal failure does not delay process termination */ }
      if (child && child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* actual close event is the termination evidence */ }
      }
      observedExit = await Promise.race([closePromise, new Promise<undefined>((resolveClose) => setTimeout(() => resolveClose(undefined), 1000))]).catch(() => undefined);
      terminationAcknowledged = observedExit !== undefined;
      if (terminationAcknowledged) {
        try { await event('termination-acknowledged', { childPid: pid, terminationAcknowledged: true, ...(observedExit?.code !== null && observedExit?.code !== undefined ? { exitCode: observedExit.code } : {}), ...(observedExit?.signal ? { exitSignal: observedExit.signal } : {}) }); }
        catch { /* exact child close remains locally observed; journal failure keeps the operation lock */ }
      }
      // Any dispatched failure remains locked until explicit reconciliation; child exit says nothing about a host operation.
      try { await event('unknown-outcome', { childPid: pid, terminationAcknowledged, ...(observedExit?.code !== null && observedExit?.code !== undefined ? { exitCode: observedExit.code } : {}), ...(observedExit?.signal ? { exitSignal: observedExit.signal } : {}) }); } catch { /* retain lock if lifecycle persistence is unavailable */ }
    }
    else {
      if (child && child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* actual close event is the termination evidence */ }
      }
      observedExit = await Promise.race([closePromise, new Promise<undefined>((resolveClose) => setTimeout(() => resolveClose(undefined), 1000))]).catch(() => undefined);
      preserveLock = observedExit === undefined;
      await event('refused', { ...(pid ? { childPid: pid } : {}), ...(observedExit ? { terminationAcknowledged: true, ...(observedExit.code !== null ? { exitCode: observedExit.code } : {}), ...(observedExit.signal ? { exitSignal: observedExit.signal } : {}) } : {}) });
    }
    throw new Error(error instanceof Error ? error.message : 'Synthetic worker failed closed.');
  } finally {
    if (timeout) clearTimeout(timeout);
    removeAbortListener?.();
    if (!preserveLock) {
      try {
        const currentLock = await lstat(options.lockPath);
        if (currentLock.isFile() && !currentLock.isSymbolicLink() && currentLock.nlink === 1 && currentLock.dev === lockIdentity.dev && currentLock.ino === lockIdentity.ino) await unlink(options.lockPath);
      } catch { /* A replaced or missing lock is left untouched. */ }
    }
  }
}
