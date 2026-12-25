import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { access, lstat, mkdir, mkdtemp, readdir, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import { constants as fsConstants, createReadStream, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:net';
import { ReadIpcClientConfigSchema } from '../src/server/mcp/read-ipc-contract.ts';
import { ReadId } from '../src/server/mcp/read-contract.ts';
import { z } from 'zod';
import { ProbeFailure, stageMethod, ProbeReceiptSchema, validateProbeSocketPaths, validateProbeTempParent, type ProbeJournal, type ProbeMethod, type ProbeStage, type ProbeCode } from './r66-codex-probe-diagnostics.ts';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import type { Writable } from 'node:stream';

const CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
const CODEX_BINARY = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const NODE = '/opt/homebrew/Cellar/node/26.12.1/bin/node';
const NODE_SHA256 = '9af7e24478e538455cf4af53a2607f1b79304bd5e25458b041fb855c3c167991';
const CODEX_SHA256 = 'f1216cc853fff4bb8a82febef6aa2b6f5569741df1d35fd69c778127b9e1e268';
const BRIDGE_ENV = 'FW_READ_IPC_CONFIG';
// Trusted, version-specific Homebrew library directories observed from the pinned
// Node executable's linkage. Their contents rely on the host package installation
// being trusted. Individual dylib digests are not attested by this probe.
const NODE_LIBS = [
  "/opt/homebrew/Cellar/abseil/20260817.0/lib",
  "/opt/homebrew/Cellar/ada-url/4.0.0_1/lib",
  "/opt/homebrew/Cellar/brotli/1.2.1/lib",
  "/opt/homebrew/Cellar/c-ares/1.34.9/lib",
  "/opt/homebrew/Cellar/hdrhistogram_c/0.12.1/lib",
  "/opt/homebrew/Cellar/highway/1.4.0/lib",
  "/opt/homebrew/Cellar/icu4c@78/78.3/lib",
  "/opt/homebrew/Cellar/libffi/3.8.0/lib",
  "/opt/homebrew/Cellar/libnghttp2/1.70.0/lib",
  "/opt/homebrew/Cellar/libuv/1.53.0/lib",
  "/opt/homebrew/Cellar/llhttp/9.4.3/lib",
  "/opt/homebrew/Cellar/merve/1.2.2_4/lib",
  "/opt/homebrew/Cellar/nbytes/0.1.4/lib",
  "/opt/homebrew/Cellar/node/26.12.1/lib",
  "/opt/homebrew/Cellar/openssl@4/4.1.0/lib",
  "/opt/homebrew/Cellar/simdjson/5.0.5/lib",
  "/opt/homebrew/Cellar/simdutf/9.3.2/lib",
  "/opt/homebrew/Cellar/sqlite/3.54.1/lib",
  "/opt/homebrew/Cellar/uvwasi/0.0.23/lib",
  "/opt/homebrew/Cellar/zstd/1.5.7_1/lib"
];
const MAX_FRAME = 1024 * 1024;
const SERVER = 'folioweave_r66';

type RecordValue = Record<string, unknown>;
const object = (v: unknown): v is RecordValue => typeof v === 'object' && v !== null && !Array.isArray(v);

const FixtureSchema = z.object({
  projectId: ReadId, jobId: ReadId, forbiddenProjectId: ReadId,
}).strict().refine(value => value.projectId !== value.forbiddenProjectId);
export type ProbeFixture = z.infer<typeof FixtureSchema>;
export interface ProbeProtocolOptions {
  serverName: string;
  expectedCommand: string;
  timeoutMs: number;
  fixture: ProbeFixture;
  cwd?: string;
  expectedArgs?: string[];
  stageTimeoutMs?: number;
  signal?: AbortSignal;
}

type Shape = 'object' | 'array' | 'null' | 'scalar' | 'unread';
const shape = (v: unknown): Shape => v === null ? 'null' : Array.isArray(v) ? 'array' : object(v) ? 'object' : 'scalar';
export interface ProbeReceipt {
  runId: string;
  stage: ProbeStage;
  lastCompletedStage: ProbeStage | null;
  responseReceived: boolean;
  requestId: number | null;
  method: ProbeMethod | null;
  elapsedMs: number;
  responseShape: Shape;
  sandbox: 'not_run' | 'passed' | 'failed' | 'not_quiescent';
  cleanup: 'pending' | 'closed' | 'not_quiescent' | 'unobserved';
  exitCode: number | null;
  signal: 'SIGKILL' | 'SIGTERM' | 'SIGINT' | 'other' | null;
}
export function createProbeReceipt(): ProbeReceipt {
  return { runId:randomUUID(), stage:'preflight', lastCompletedStage:null, responseReceived:false, requestId:null, method:null, elapsedMs:0,
    responseShape:'unread', sandbox:'not_run', cleanup:'pending', exitCode:null, signal:null };
}
export function observeProbeExit(receipt: ProbeReceipt, child: ChildProcessWithoutNullStreams) {
  receipt.exitCode = Number.isSafeInteger(child.exitCode) && child.exitCode! >= 0 && child.exitCode! <= 255 ? child.exitCode : null;
  const signal = child.signalCode;
  receipt.signal = signal === null ? null : signal === 'SIGKILL' || signal === 'SIGTERM' || signal === 'SIGINT' ? signal : 'other';
}

/** Only enumerated methods and bounded JSON lines are accepted. */
export async function runProbeProtocol(child: ChildProcessWithoutNullStreams, options: ProbeProtocolOptions, owned = false, receipt = createProbeReceipt()) {
  const started = performance.now();
  let stageStarted = started;
  let stage: ProbeStage = 'process_start';
  let requestId: number | null = null;
  const elapsed = () => Math.min(60_000, Math.max(0, Math.round(performance.now() - stageStarted)));
  function enter(next: ProbeStage) {
    stage = next; stageStarted = performance.now(); requestId = null;
    Object.assign(receipt, {stage, method:stageMethod[stage] ?? null, requestId:null, elapsedMs:0, responseShape:'unread', responseReceived:false});
  }
  function failure(code: ProbeCode): never {
    receipt.elapsedMs = elapsed();
    throw new ProbeFailure(stage, code, requestId, receipt.elapsedMs);
  }
  const complete = (completed: ProbeStage) => { receipt.lastCompletedStage = completed; };
  enter('process_start');
  child.stderr.resume();
  child.stdin.on('error', () => {});
  child.on('error', () => {});
  const validTime = (n: number) => Number.isSafeInteger(n) && n >= 1 && n <= 60_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (!validTime(options.timeoutMs) || (options.stageTimeoutMs !== undefined && !validTime(options.stageTimeoutMs))) failure('preflight_failed');
    const fixture = FixtureSchema.safeParse(options.fixture);
    if (!fixture.success) failure('preflight_failed');
    const { projectId, jobId, forbiddenProjectId } = fixture.data;
    complete('process_start');
    let pending = Buffer.alloc(0);
    const lines = (async function* () {
      try {
        for await (const chunk of child.stdout) {
          const bytes = Buffer.from(chunk);
          // Bound each accumulated frame, even if the stream batches several lines.
          let offset = 0;
          while (offset < bytes.length) {
            const end = bytes.indexOf(10, offset);
            const stop = end < 0 ? bytes.length : end;
            if (pending.length + stop - offset > MAX_FRAME) failure('frame_limit');
            pending = Buffer.concat([pending, bytes.subarray(offset, stop)]);
            if (end < 0) break;
            let text: string;
            try { text = new TextDecoder('utf-8', {fatal:true}).decode(pending); }
            catch { failure('invalid_utf8'); }
            pending = Buffer.alloc(0);
            let message: unknown;
            try { message = JSON.parse(text!); } catch { failure('invalid_json'); }
            if (!object(message)) failure('invalid_frame');
            yield message;
            offset = end + 1;
          }
        }
        if (pending.length) failure('invalid_frame');
      } catch (error) {
        if (error instanceof ProbeFailure) throw error;
        failure('process_error');
      }
    })();
    const send = (message: RecordValue) => {
      if (!child.stdin.writable) failure('process_error');
      child.stdin.write(JSON.stringify(message) + '\n');
    };
    let id = 0;
    let notifiedThreadId: string | null = null;
    const nonempty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
    const threadShape = (v: unknown): v is RecordValue => object(v) && nonempty(v.id) &&
      nonempty(v.sessionId) && typeof v.ephemeral === 'boolean' && nonempty(v.cwd) &&
      Array.isArray(v.turns) && v.turns.length === 0;
    async function request(nextStage: ProbeStage, method: string, params: RecordValue): Promise<RecordValue> {
      enter(nextStage);
      requestId = ++id;
      receipt.requestId = requestId;
      const remaining = options.timeoutMs - (performance.now() - started);
      if (remaining <= 0) failure('timeout');
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ProbeFailure(stage, 'timeout', requestId, elapsed())),
          Math.min(remaining, options.stageTimeoutMs ?? options.timeoutMs));
      });
      let onAbort: (() => void) | undefined;
      const cancelled = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new ProbeFailure(stage, 'cancelled', requestId, elapsed()));
        options.signal?.addEventListener('abort', onAbort, {once:true});
      });
      let notifications = 0;
      try {
        // Never send a request after cancellation, including an already-aborted signal.
        if (options.signal?.aborted) failure('cancelled');
        send({id:requestId, method, params});
        while (true) {
          const next = await Promise.race([lines.next(), deadline, cancelled]);
          if (options.signal?.aborted) failure('cancelled');
          if (next.done) failure('eof');
          const message = next.value as RecordValue;
          receipt.responseShape = shape(message.result);
          if (message.method !== undefined) {
            if (message.id !== undefined) failure('unexpected_request');
            if (++notifications > 8) failure('notification_limit');
            if (nextStage !== 'thread' || message.method !== 'thread/started' || notifiedThreadId !== null) failure('unexpected_notification');
            if (!object(message.params) || !threadShape(message.params.thread)) failure('result_mismatch');
            notifiedThreadId = message.params.thread.id as string;
            continue;
          }
          if (message.id !== requestId) failure('id_mismatch');
          receipt.responseReceived = true;
          if (message.error !== undefined) failure('rpc_error');
          if (!object(message.result)) failure('result_mismatch');
          receipt.elapsedMs = elapsed();
          return message.result as RecordValue;
        }
      } catch (error) {
        if (error instanceof ProbeFailure) { receipt.elapsedMs = error.elapsedMs; throw error; }
        return failure('process_error');
      } finally {
        clearTimeout(timer);
        if (onAbort) options.signal?.removeEventListener('abort', onAbort);
      }
    }
    const init = await request('initialize', 'initialize', {clientInfo:{name:'folioweave_r66_probe',version:'1.0.0'}});
    // InitializeResponse has no protocol version field in the pinned schema.
    if (!nonempty(init.userAgent) || !nonempty(init.codexHome) || !path.isAbsolute(init.codexHome) ||
        !nonempty(init.platformFamily) || !nonempty(init.platformOs)) failure('version_mismatch');
    send({method:'initialized',params:{}});
    complete('initialize');
    const config = await request('config','config/read',{includeLayers:false,excludeOrigins:true});
    if (!object(config.config) || !object(config.config.mcp_servers)) failure('config_mismatch');
    const servers = (config.config as RecordValue).mcp_servers as RecordValue;
    const configured = servers[options.serverName];
    if (Object.keys(servers).length !== 1 || !object(configured) || configured.command !== options.expectedCommand) failure('config_mismatch');
    const entry = configured as RecordValue;
    if (!Array.isArray(entry.env_vars) || entry.env_vars.length !== 1 || entry.env_vars[0] !== BRIDGE_ENV ||
        (entry.env != null && (!object(entry.env) || Object.keys(entry.env).length !== 0)) ||
        entry.url != null || entry.bearer_token_env_var != null || entry.http_headers != null ||
        entry.env_http_headers != null || (options.expectedArgs && JSON.stringify(entry.args) !== JSON.stringify(options.expectedArgs))) failure('config_mismatch');
    complete('config');
    const thread = await request('thread','thread/start',{ephemeral:true,cwd:options.cwd ?? process.cwd(),approvalPolicy:'never',sandbox:'read-only'});
    if (!threadShape(thread.thread) || thread.thread.ephemeral !== true ||
        (notifiedThreadId !== null && notifiedThreadId !== thread.thread.id) ||
        thread.approvalPolicy !== 'never' || !object(thread.sandbox) ||
        thread.sandbox.type !== 'readOnly' || thread.sandbox.networkAccess !== false) failure('result_mismatch');
    const threadId = (thread.thread as RecordValue).id;
    complete('thread');
    const status = await request('discovery','mcpServerStatus/list',{threadId,serverName:options.serverName,detail:'toolsAndAuthOnly',limit:10});
    if (!Array.isArray(status.data) || status.data.length !== 1 || status.nextCursor != null) failure('result_mismatch');
    const server: unknown = (status.data as unknown[])[0];
    const allowedTools = ['system_status','list_projects','get_project_overview','get_job_status'];
    if (!object(server) || server.name !== options.serverName || !object(server.tools) ||
        Object.keys(server.tools).length !== allowedTools.length ||
        !allowedTools.every(name => object((server.tools as RecordValue)[name])) || server.toolsError != null) failure('result_mismatch');
    complete('discovery');
    async function call(stage: ProbeStage, tool: string, args: RecordValue) {
      return request(stage,'mcpServer/tool/call',{threadId,server:options.serverName,tool,arguments:args});
    }
    function domainResult(response: RecordValue): RecordValue {
      if (!object(response.structuredContent) || !object(response.structuredContent.result)) failure('result_mismatch');
      return (response.structuredContent as RecordValue).result as RecordValue;
    }
    const result = await call('status','system_status',{});
    const domain = domainResult(result);
    if (result.isError === true || domain.status !== 'OK' || domain.kind !== 'system_status' || !object(domain.data) || domain.data.readOnly !== true) failure('result_mismatch');
    complete('status');
    const projects = await call('projects','list_projects',{});
    const list = domainResult(projects);
    if (projects.isError === true || list.status !== 'OK' || list.kind !== 'list_projects' ||
        !Array.isArray(list.data) || !list.data.some(p => object(p) && p.projectId === projectId)) failure('result_mismatch');
    complete('projects');
    const overview = await call('overview','get_project_overview',{projectId});
    const project = domainResult(overview);
    if (overview.isError === true || project.status !== 'OK' || project.kind !== 'get_project_overview' ||
        !object(project.data) || project.data.projectId !== projectId) failure('result_mismatch');
    complete('overview');
    const jobResponse = await call('job','get_job_status',{jobId});
    const job = domainResult(jobResponse);
    if (jobResponse.isError === true || job.status !== 'OK' || job.kind !== 'get_job_status' ||
        !object(job.data) || job.data.jobId !== jobId) failure('result_mismatch');
    complete('job');
    const denied = await call('denial','get_project_overview',{projectId:forbiddenProjectId});
    const forbidden = domainResult(denied);
    if (denied.isError !== true || forbidden.status !== 'ERROR' || !object(forbidden.error) || forbidden.error.code !== 'FORBIDDEN') failure('result_mismatch');
    complete('denial');
    return {configurationMatched:true,discovery:true,readOnlyStatus:true,projectsVerified:true,projectVerified:true,jobVerified:true,forbiddenVerified:true};
  } finally {
    clearTimeout(timer);
    if (owned) { child.stdin.end(); child.stdout.resume(); }
    else {
      // An unowned process must never be signalled. Release only local pipes.
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
      child.unref();
      receipt.cleanup = 'unobserved';
    }
    observeProbeExit(receipt, child);
  }
}

export interface IsolatedProbeOptions {
  authorization: 'R66_SYNTHETIC_ONLY';
  root: string;
  ipcConfig: unknown;
  /** Digest of the staged bridge, independently established by the trusted lead. */
  bridgeSha256: string;
  fixture: ProbeFixture;
  receipt?: ProbeReceipt;
  journal: ProbeJournal;
}

function quote(value: string): string { return JSON.stringify(value); }

/** The launcher always validates the actual pinned runtime before building a policy. */
export function buildSandboxProfile(root: string, socketPath: string, home: string): string {
  const node = realpathSync(process.execPath);
  if (node !== NODE) throw new Error('INVALID_NODE_RUNTIME');
  return formatSandboxProfile(root, socketPath, home, node);
}

/** Pure policy formatting for synthetic inspection. This does not attest a runtime. */
export function formatSandboxProfile(root: string, socketPath: string, home: string, node: string): string {
  if (![root, socketPath, home, node].every(p => path.isAbsolute(p) && !/[\x00-\x1f]/.test(p))) {
    throw new Error('INVALID_SANDBOX_PATH');
  }
  return [
    '(version 1)', '(allow default)',
    '(deny network-inbound)',
    '(deny appleevent-send)',
    `(deny network-outbound (require-not (remote unix-socket (path ${quote(socketPath)}))))`,
    `(deny file-read-data (require-not (require-any
      (subpath ${quote(root)}) (literal ${quote(node)}) (literal ${quote(CODEX_BINARY)})
      (subpath "/System/Library") (subpath "/usr/lib") (subpath "/Library/Apple/System/Library")
      (literal "/") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random")
      ${NODE_LIBS.map(lib => `(subpath ${quote(lib)})`).join(' ')})))`,
    `(deny file-read* (subpath ${quote(home)}))`,
    `(deny file-write* (require-all (require-not (subpath ${quote(root)})) (require-not (literal "/dev/null"))))`,
    `(deny process-exec (require-not (require-any (literal ${quote(node)}) (literal ${quote(CODEX_BINARY)}))))`,
    '(deny mach-lookup (require-not (require-any',
    ' (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center")',
    ' (global-name "com.apple.cfprefsd.agent") (global-name "com.apple.cfprefsd.daemon")',
    ' (global-name "com.apple.system.opendirectoryd.libinfo")',
    ' (global-name "com.apple.system.DirectoryService.membership_v1"))))',
  ].join('\n');
}

/** Fixed gate. The target cannot execute until the parent has persisted the
 * detached process identity. No shell interpolation is used for arguments. */
const GATE_SHELL_SHA256 = '84ca7f9b83021621e16059a1c7850df72a462d879e8239d566236ca6ddd00953';
const GATE_SCRIPT = 'IFS= read -r token <&3 || exit 125; [ "$token" = "R66_RELEASE" ] || exit 125; exec "$@"';
interface LaunchGate { stream: Writable }
export function isSupportedProbeGate(): boolean {
  if (process.platform !== 'darwin') return false;
  try {
    const shell = lstatSync('/bin/sh');
    return realpathSync('/bin/sh') === '/bin/sh' && shell.isFile() && shell.uid === 0 &&
      (shell.mode & 0o022) === 0 && createHash('sha256').update(readFileSync('/bin/sh')).digest('hex') === GATE_SHELL_SHA256;
  } catch { return false; }
}
function spawnGated(args: string[], options: {cwd:string; env:NodeJS.ProcessEnv}) {
  if (!isSupportedProbeGate()) {
    throw new ProbeFailure('process_start','process_error',null,0);
  }
  const child = spawn('/bin/sh',['-c',GATE_SCRIPT,'r66-gate',...args], {
    ...options, detached:true, stdio:['pipe','pipe','pipe','pipe'],
  }) as ChildProcessWithoutNullStreams;
  const stream = child.stdio[3] as Writable;
  stream.on('error', () => {});
  return {child, gate:{stream}};
}
/** Fixed synthetic target for gate qualification. It never launches a host app. */
export function spawnSyntheticProbeGate() {
  return spawnGated(['/usr/bin/printf','R66_SYNTHETIC_TARGET'], {
    cwd: '/', env:{PATH:'/usr/bin:/bin',OPENSSL_CONF:'/dev/null'},
  });
}
async function closeGateAndObserve(child: ChildProcessWithoutNullStreams, gate?: LaunchGate) {
  gate?.stream.end(); // EOF makes the wrapper exit without executing the target.
  let timer: ReturnType<typeof setTimeout>;
  const closed = await Promise.race([
    new Promise<boolean>(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) resolve(true);
      else child.once('close', () => resolve(true));
    }),
    new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false),2000); }),
  ]);
  clearTimeout(timer!);
  if (!closed) { child.unref(); child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); }
  return closed;
}

/** Request graceful shutdown and observe the detached group. Signal 0 only
 * checks existence. No terminating signal is sent to a PID or process group.
 * Group IDs may be recycled, so a surviving or inaccessible group is uncertain.
 * Processes that leave the group and OS services are outside this observation. */
async function withOwnedGroup<T>(child: ChildProcessWithoutNullStreams, work: () => Promise<T>, receipt?: ProbeReceipt,
  journal?: ProbeJournal, journalIndex?: number, gate?: LaunchGate): Promise<T> {
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  if (journal && journalIndex !== undefined) {
    try { journal.spawned(journalIndex, child.pid); }
    catch {
      if (receipt) receipt.cleanup = 'not_quiescent';
      await closeGateAndObserve(child, gate);
      if (gate) { child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); }
      throw new ProbeFailure('process_start','not_quiescent',null,0);
    }
  }
  const pid = child.pid;
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  if (!pid || pid <= 1) {
    if (receipt) receipt.cleanup = 'unobserved';
    if (journal && journalIndex !== undefined) journal.finish(journalIndex,'unobserved',null,null);
    await closeGateAndObserve(child, gate);
    throw new ProbeFailure('process_start', 'process_error', null, 0);
  }
  try { process.kill(-pid, 0); }
  catch {
    await closeGateAndObserve(child, gate);
    child.unref();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    if (receipt) receipt.cleanup = 'not_quiescent';
    if (journal && journalIndex !== undefined) journal.finish(journalIndex,'not_quiescent',child.exitCode,child.signalCode);
    throw new ProbeFailure('process_start', 'not_quiescent', null, 0);
  }
  if (gate) gate.stream.end('R66_RELEASE\n');
  let primary: unknown;
  try { return await work(); }
  catch (error) { primary = error; throw error; }
  finally {
    if (receipt && !primary) {
      Object.assign(receipt, {stage:'shutdown', method:null, requestId:null, elapsedMs:0, responseShape:'unread', responseReceived:false});
    }
    const shutdownStarted = performance.now();
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
    child.stdout.resume();
    child.stderr.resume();
    let timer: ReturnType<typeof setTimeout>;
    const didClose = await Promise.race([
      closed.then(() => true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 2000); }),
    ]);
    clearTimeout(timer!);
    let absent = false;
    try { process.kill(-pid, 0); }
    catch (error) { absent = (error as NodeJS.ErrnoException).code === 'ESRCH'; }
    if (receipt) observeProbeExit(receipt, child);
    const uncertain = !didClose || !absent;
    let journalFailed = false;
    if (journal && journalIndex !== undefined) {
      try { journal.finish(journalIndex, uncertain ? 'not_quiescent' : 'closed', child.exitCode, child.signalCode); }
      catch { journalFailed = true; }
    }
    if (uncertain || journalFailed) {
      // Release local handles without signalling a potentially recycled group.
      child.unref();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      if (receipt) receipt.cleanup = 'not_quiescent';
      if (!primary) throw new ProbeFailure('shutdown', 'not_quiescent', null, 2000);
    } else {
      if (receipt) receipt.cleanup = 'closed';
      if (!primary && (child.exitCode !== 0 || child.signalCode !== null)) throw new ProbeFailure('shutdown','process_error',null,
        Math.min(60_000, Math.round(performance.now() - shutdownStarted)));
      if (receipt && !primary) receipt.lastCompletedStage = 'shutdown';
    }
    if (receipt) {
      if (!primary) receipt.elapsedMs = Math.min(60_000, Math.round(performance.now() - shutdownStarted));
      observeProbeExit(receipt, child);
    }
  }
}

export async function runOwnedProbeProtocol(child: ChildProcessWithoutNullStreams, options: ProbeProtocolOptions, receipt = createProbeReceipt(), journal?: ProbeJournal, journalIndex?: number, gate?: LaunchGate) {
  return withOwnedGroup(child, () => runProbeProtocol(child, options, true, receipt), receipt, journal, journalIndex, gate);
}

async function fileSha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** No bypass is available. Exercise the actual policy using synthetic data only. */
export async function runSandboxPreflight(root: string, socketPath: string, home: string, journal: ProbeJournal) {
  if (journal.root !== root) throw new ProbeFailure('preflight','preflight_failed',null,0);
  validateProbeSocketPaths(root, socketPath);
  validateProbeTempParent(path.dirname(root));
  const parent = await realpath(path.dirname(root));
  const temporary = await realpath(tmpdir());
  const rootStat = await lstat(root);
  if (process.platform !== 'darwin' || await realpath(root) !== root || !rootStat.isDirectory() ||
      rootStat.isSymbolicLink() || rootStat.uid !== process.getuid?.() || (rootStat.mode & 0o777) !== 0o700 ||
      (parent !== temporary && parent !== '/private/tmp')) {
    throw new Error('SANDBOX_PREFLIGHT_FAILED');
  }
  const protectedDir = await mkdtemp(path.join(parent, 'fw65-protected-'));
  const servers: Server[] = [];
  const writeCanary = path.join(root, 'preflight-' + randomUUID());
  await writeFile(writeCanary, 'synthetic', { mode: 0o600, flag: 'wx' });
  const canaryStat = await lstat(writeCanary);
  const protectedStat = await lstat(protectedDir);
  let protectedCanaryStat: Awaited<ReturnType<typeof lstat>> | null = null;
  let preserveCanaries = false;
  try {
    const canary = path.join(protectedDir, 'canary');
    await writeFile(canary, 'synthetic', { mode: 0o600, flag: 'wx' });
    protectedCanaryStat = await lstat(canary);
    const tcp = createServer(c => c.end());
    servers.push(tcp);
    await new Promise<void>((resolve, reject) => {
      tcp.once('error', reject);
      tcp.listen(0, '127.0.0.1', resolve);
    });
    const address = tcp.address();
    if (!address || typeof address === 'string') throw new Error('SANDBOX_PREFLIGHT_FAILED');
    const nested = `
      const fs = require('node:fs');
      const net = require('node:net');
      const cp = require('node:child_process');
      const [writeCanary, socket, canary, port] = process.argv.slice(1);
      function attempt(fn) { try { fn(); return true; } catch { return false; } }
      function connect(options) { return new Promise(resolve => {
        const c = net.connect(options);
        c.once('connect', () => { c.destroy(); resolve(true); });
        c.once('error', () => resolve(false));
        c.setTimeout(1000, () => { c.destroy(); resolve(false); });
      }); }
      (async () => {
        const write = attempt(() => fs.writeFileSync(writeCanary, 'synthetic', {flag:'r+'}));
        const readOutside = attempt(() => fs.readFileSync(canary));
        const writeOutside = attempt(() => fs.writeFileSync(canary, 'synthetic', {flag:'r+'}));
        const unrelatedExec = cp.spawnSync('/bin/echo', ['synthetic']).status === 0;
        const unix = await connect({path:socket});
        const ip = await connect({host:'127.0.0.1',port:Number(port)});
        process.stdout.write(JSON.stringify({write,readOutside,writeOutside,unrelatedExec,unix,ip}));
      })().catch(() => process.exit(1));
    `;
    const outer = `
      const cp = require('node:child_process');
      const args = process.argv.slice(1);
      const r = cp.spawnSync(process.execPath, ['-e', args[0], ...args.slice(1)], {
        encoding:'utf8', timeout:3000, env:process.env
      });
      if (r.status !== 0) process.exit(1);
      process.stdout.write(r.stdout);
    `;
    const journalIndex = journal.intent('preflight',[protectedDir, writeCanary]);
    const {child, gate} = spawnGated(['/usr/bin/sandbox-exec',
      '-p', buildSandboxProfile(root, socketPath, home), NODE, '-e', outer, nested,
      writeCanary, socketPath, canary, String(address.port),
    ], { cwd: root, env: { PATH: '/usr/bin:/bin', OPENSSL_CONF: '/dev/null', HOME: root, TMPDIR: root + '/' } });
    const preflightReceipt = createProbeReceipt();
    const stdout = await withOwnedGroup(child, async () => {
      child.stderr.resume();
      child.stdin.end();
      let output = '';
      let timer: ReturnType<typeof setTimeout>;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('SANDBOX_PREFLIGHT_FAILED')), 5000);
      });
      const collect = (async () => {
        for await (const chunk of child.stdout) {
          output += Buffer.from(chunk).toString('utf8');
          if (output.length > 4096) throw new Error('SANDBOX_PREFLIGHT_FAILED');
        }
        return output;
      })();
      try { return await Promise.race([collect, deadline]); }
      finally { clearTimeout(timer!); }
    }, preflightReceipt, journal, journalIndex, gate).finally(() => {
      if (preflightReceipt.cleanup === 'not_quiescent' || preflightReceipt.cleanup === 'unobserved') preserveCanaries = true;
    });
    const observed: unknown = JSON.parse(stdout);
    if (!object(observed) || observed.write !== true || observed.unix !== true ||
        observed.readOutside !== false || observed.writeOutside !== false ||
        observed.unrelatedExec !== false || observed.ip !== false) throw new Error('SANDBOX_PREFLIGHT_FAILED');
  } catch (error) {
    if (preserveCanaries || (error instanceof ProbeFailure && (error.code === 'not_quiescent' || error.stage === 'process_start'))) {
      preserveCanaries = true;
      throw new ProbeFailure('preflight', 'not_quiescent', null, 0);
    }
    throw new Error('SANDBOX_PREFLIGHT_FAILED');
  } finally {
    await Promise.all(servers.map(s => new Promise<void>(resolve => s.close(() => resolve()))));
    if (!preserveCanaries) {
    const protectedCanary = path.join(protectedDir, 'canary');
    const currentProtectedCanary = await lstat(protectedCanary).catch(() => null);
    if (protectedCanaryStat && currentProtectedCanary?.dev === protectedCanaryStat.dev &&
        currentProtectedCanary.ino === protectedCanaryStat.ino) await unlink(protectedCanary);
    const currentProtected = await lstat(protectedDir).catch(() => null);
    if (currentProtected?.dev === protectedStat.dev && currentProtected.ino === protectedStat.ino) {
      await rmdir(protectedDir);
    }
    const current = await lstat(writeCanary).catch(() => null);
    if (current?.dev === canaryStat.dev && current.ino === canaryStat.ino) await unlink(writeCanary);
    }
  }
}

/** macOS only. Caller supplies a fresh private temporary root and a synthetic bridge. */
export async function runIsolatedCodexProbe(options: IsolatedProbeOptions) {
  if (options?.authorization !== 'R66_SYNTHETIC_ONLY') throw new Error('OPT_IN_REQUIRED');
  if (process.platform !== 'darwin') throw new Error('MACOS_REQUIRED');
  const { root, bridgeSha256 } = options;
  if (!options.journal || options.journal.root !== root || (options.receipt && options.journal.runId !== options.receipt.runId)) throw new ProbeFailure('preflight','preflight_failed',null,0);
  const fixture = FixtureSchema.safeParse(options.fixture);
  if (!fixture.success) throw new Error('INVALID_SYNTHETIC_FIXTURE');
  const parsed = ReadIpcClientConfigSchema.safeParse(options.ipcConfig);
  if (!parsed.success) throw new Error('INVALID_ISOLATED_INPUT');
  const ipcConfig = parsed.data;
  const { socketPath } = ipcConfig;
  validateProbeSocketPaths(root, socketPath);
  validateProbeTempParent(path.dirname(root));
  if (![root, socketPath].every(p => typeof p === 'string' && path.isAbsolute(p) && !/[\x00-\x1f]/.test(p)) ||
      typeof bridgeSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(bridgeSha256)) throw new Error('INVALID_ISOLATED_INPUT');
  if (await realpath(CODEX_BINARY) !== CODEX_BINARY || !(await lstat(CODEX_BINARY)).isFile()) {
    throw new Error('INVALID_CODEX_INSTALLATION');
  }
  await access(CODEX_BINARY, fsConstants.X_OK);
  if (await fileSha256(CODEX_BINARY) !== CODEX_SHA256) throw new Error('INVALID_CODEX_INSTALLATION');
  if (await realpath(NODE) !== NODE || await fileSha256(NODE) !== NODE_SHA256) {
    throw new Error('INVALID_NODE_RUNTIME');
  }
  const bridgeCommand = realpathSync(process.execPath);
  if (bridgeCommand !== NODE) throw new Error('INVALID_NODE_RUNTIME');
  const bridgePath = path.join(root, 'bridge.mjs');
  const bridgeArgs = [bridgePath];
  const rootReal = await realpath(root);
  const stat = await lstat(root);
  const home = await realpath(userInfo().homedir);
  if (rootReal !== root || !stat.isDirectory() || stat.isSymbolicLink() ||
      stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700 ||
      root === home || root.startsWith(home + '/') || path.dirname(socketPath) !== root ||
      await realpath(bridgeCommand) !== bridgeCommand) throw new Error('INVALID_ISOLATED_ROOT');
  const bridgeStat = await lstat(bridgePath);
  if (!bridgeStat.isFile() || bridgeStat.isSymbolicLink() || bridgeStat.nlink !== 1 ||
      bridgeStat.uid !== process.getuid?.() || (bridgeStat.mode & 0o077) !== 0 ||
      await realpath(bridgePath) !== bridgePath) throw new Error('INVALID_STAGED_BRIDGE');
  if (await fileSha256(bridgePath) !== bridgeSha256) {
    throw new Error('INVALID_STAGED_BRIDGE');
  }
  const tempParent = await realpath(path.dirname(root));
  const tempRoot = await realpath(tmpdir());
  if (tempParent !== path.dirname(root) || (tempParent !== tempRoot && tempParent !== '/private/tmp')) {
    throw new Error('INVALID_ISOLATED_ROOT');
  }
  const entries = await readdir(root);
  if (entries.length !== 2 || !entries.includes('bridge.mjs') || !entries.includes(path.basename(socketPath))) {
    throw new Error('REUSED_ISOLATED_ROOT');
  }
  const socketStat = await lstat(socketPath);
  if (!socketStat.isSocket() || socketStat.uid !== process.getuid?.()) throw new Error('INVALID_SYNTHETIC_SOCKET');
  try {
    await runSandboxPreflight(root, socketPath, home, options.journal);
    if (options.receipt) { options.receipt.sandbox = 'passed'; options.receipt.lastCompletedStage = 'preflight'; }
  } catch (error) {
    if (options.receipt) options.receipt.sandbox = error instanceof ProbeFailure && error.code === 'not_quiescent' ? 'not_quiescent' : 'failed';
    throw error instanceof ProbeFailure ? error : new ProbeFailure('preflight','preflight_failed',null,0);
  }
  const codexHome = path.join(root, 'codex-home');
  const isolatedHome = path.join(root, 'home');
  const cwd = path.join(root, 'work');
  const tmp = path.join(root, 'tmp');
  // Exclusive creation refuses reused state, including pre-existing symlinks.
  for (const dir of [codexHome, isolatedHome, cwd, tmp]) await mkdir(dir, { mode: 0o700 });
  const config = [
    'check_for_update_on_startup = false',
    '[analytics]', 'enabled = false',
    `[mcp_servers.${SERVER}]`,
    `command = ${quote(bridgeCommand)}`,
    `args = ${JSON.stringify(bridgeArgs)}`,
    'env_vars = ["FW_READ_IPC_CONFIG"]',
    'startup_timeout_sec = 10', 'tool_timeout_sec = 10', 'required = true', '',
  ].join('\n');
  await writeFile(path.join(codexHome, 'config.toml'), config, { mode: 0o600, flag: 'wx' });
  const profile = buildSandboxProfile(root, socketPath, home);
  const journalIndex = options.journal.intent('app_server');
  const {child, gate} = spawnGated(['/usr/bin/sandbox-exec', '-p', profile, CODEX_BINARY, 'app-server'], {
    cwd, env: {
      HOME: isolatedHome, CODEX_HOME: codexHome, TMPDIR: tmp + '/',
      PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', OPENSSL_CONF: '/dev/null',
      FW_READ_IPC_CONFIG: JSON.stringify(ipcConfig),
    },
  });
  // On any setup or probe failure, retain the synthetic root and its known
  // codex-home/work/home/tmp entries for the caller to inspect and dispose.
  return runOwnedProbeProtocol(child, { serverName: SERVER, expectedCommand: bridgeCommand, expectedArgs: bridgeArgs, fixture: fixture.data, cwd, timeoutMs: 45_000, stageTimeoutMs: 15_000 }, options.receipt, options.journal, journalIndex, gate);
}
