import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { access, lstat, mkdir, mkdtemp, readdir, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import { constants as fsConstants, createReadStream, realpathSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:net';
import { ReadIpcClientConfigSchema } from '../src/server/mcp/read-ipc-contract.ts';
import { ReadId } from '../src/server/mcp/read-contract.ts';
import { z } from 'zod';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';

const CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
const CODEX_BINARY = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
export const PINNED_NODE_RUNTIME_PATH = '/opt/homebrew/Cellar/node/26.12.1/bin/node';
const NODE = PINNED_NODE_RUNTIME_PATH;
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
const SERVER = 'folioweave_r65';

type RecordValue = Record<string, unknown>;
const object = (v: unknown): v is RecordValue => typeof v === 'object' && v !== null && !Array.isArray(v);
const fail = (): never => { throw new Error('PROBE_PROTOCOL_FAILED'); };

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
}

/** Drive only the enumerated app-server methods. Raw replies and stderr never escape. */
export async function runProbeProtocol(child: ChildProcessWithoutNullStreams, options: ProbeProtocolOptions, owned = false) {
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 60_000) {
    if (!owned) child.kill('SIGKILL');
    else child.stdin.end();
    throw new Error('INVALID_PROBE_TIMEOUT');
  }
  child.stderr.resume();
  child.stdin.on('error', () => {});
  child.on('error', () => {});
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { if (!owned) child.kill('SIGKILL'); reject(new Error('PROBE_TIMEOUT')); }, options.timeoutMs);
  });
  let pending = Buffer.alloc(0);
  const lines = (async function* () {
    for await (const chunk of child.stdout) {
      pending = Buffer.concat([pending, Buffer.from(chunk)]);
      let end: number;
      while ((end = pending.indexOf(10)) >= 0) {
        if (end > MAX_FRAME) fail();
        const line = pending.subarray(0, end);
        pending = pending.subarray(end + 1);
        let message: unknown;
        try { message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)); }
        catch { fail(); }
        if (!object(message)) fail();
        yield message as RecordValue;
      }
      if (pending.length > MAX_FRAME) fail();
    }
  })();
  const send = (message: RecordValue) => {
    if (!child.stdin.writable) fail();
    child.stdin.write(JSON.stringify(message) + '\n');
  };
  let id = 0;
  async function request(method: string, params: RecordValue): Promise<RecordValue> {
    const current = ++id;
    send({ id: current, method, params });
    while (true) {
      const next = await Promise.race([lines.next(), deadline]);
      if (next.done) fail();
      const message = next.value as RecordValue;
      if (message.id === undefined && typeof message.method === 'string') continue;
      if (message.id !== current || message.method !== undefined || message.error !== undefined || !object(message.result)) fail();
      return message.result as RecordValue;
    }
  }
  try {
    const fixture = FixtureSchema.safeParse(options.fixture);
    if (!fixture.success) throw new Error('INVALID_SYNTHETIC_FIXTURE');
    const { projectId, jobId, forbiddenProjectId } = fixture.data;
    await request('initialize', { clientInfo: { name: 'folioweave_r65_probe', version: '1.0.0' } });
    send({ method: 'initialized', params: {} });
    const config = await request('config/read', { includeLayers: false, excludeOrigins: true });
    if (!object(config.config) || !object(config.config.mcp_servers)) fail();
    const servers = (config.config as RecordValue).mcp_servers as RecordValue;
    const configured = servers[options.serverName];
    if (Object.keys(servers).length !== 1 || !object(configured) || configured.command !== options.expectedCommand) fail();
    const entry = configured as RecordValue;
    if (!Array.isArray(entry.env_vars) || entry.env_vars.length !== 1 || entry.env_vars[0] !== BRIDGE_ENV ||
        (entry.env != null && (!object(entry.env) || Object.keys(entry.env).length !== 0)) ||
        entry.url != null || entry.bearer_token_env_var != null || entry.http_headers != null ||
        entry.env_http_headers != null ||
        (options.expectedArgs && JSON.stringify(entry.args) !== JSON.stringify(options.expectedArgs))) fail();
    const thread = await request('thread/start', { ephemeral: true, cwd: options.cwd ?? process.cwd(), approvalPolicy: 'never', sandbox: 'read-only' });
    if (!object(thread.thread) || typeof thread.thread.id !== 'string' || thread.thread.ephemeral !== true) fail();
    const threadId = (thread.thread as RecordValue).id as string;
    const status = await request('mcpServerStatus/list', {
      threadId, serverName: options.serverName, detail: 'toolsAndAuthOnly', limit: 10,
    });
    if (!Array.isArray(status.data) || status.data.length !== 1 || status.nextCursor != null) fail();
    const server: unknown = (status.data as unknown[])[0];
    const allowedTools = ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'];
    if (!object(server) || server.name !== options.serverName || !object(server.tools) ||
        Object.keys(server.tools).length !== allowedTools.length ||
        !allowedTools.every(name => object((server.tools as RecordValue)[name])) || server.toolsError != null) fail();
    async function call(tool: string, args: RecordValue) {
      return request('mcpServer/tool/call', { threadId, server: options.serverName, tool, arguments: args });
    }
    function domainResult(response: RecordValue): RecordValue {
      if (!object(response.structuredContent) || !object(response.structuredContent.result)) fail();
      return (response.structuredContent as RecordValue).result as RecordValue;
    }
    const result = await call('system_status', {});
    if (result.isError === true || !object(result.structuredContent) ||
        !object(result.structuredContent.result)) fail();
    const domain = (result.structuredContent as RecordValue).result as RecordValue;
    if (domain.status !== 'OK' || domain.kind !== 'system_status' ||
        !object(domain.data) || domain.data.readOnly !== true) fail();
    const projects = await call('list_projects', {});
    const list = domainResult(projects);
    if (projects.isError === true || list.status !== 'OK' || list.kind !== 'list_projects' ||
        !Array.isArray(list.data) || !list.data.some(p => object(p) && p.projectId === projectId)) fail();
    const overview = await call('get_project_overview', { projectId });
    const project = domainResult(overview);
    if (overview.isError === true || project.status !== 'OK' || project.kind !== 'get_project_overview' ||
        !object(project.data) || project.data.projectId !== projectId) fail();
    const jobResponse = await call('get_job_status', { jobId });
    const job = domainResult(jobResponse);
    if (jobResponse.isError === true || job.status !== 'OK' || job.kind !== 'get_job_status' ||
        !object(job.data) || job.data.jobId !== jobId) fail();
    const denied = await call('get_project_overview', { projectId: forbiddenProjectId });
    const forbidden = domainResult(denied);
    if (denied.isError !== true || forbidden.status !== 'ERROR' ||
        !object(forbidden.error) || forbidden.error.code !== 'FORBIDDEN') fail();
    return { configurationMatched: true, discovery: true, readOnlyStatus: true,
      projectsVerified: true, projectVerified: true, jobVerified: true, forbiddenVerified: true };
  } catch {
    throw new Error('PROBE_PROTOCOL_FAILED');
  } finally {
    clearTimeout(timer!);
    if (owned) {
      child.stdin.end();
      child.stdout.resume();
    } else {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.kill('SIGKILL');
    }
  }
}

export interface IsolatedProbeOptions {
  authorization: 'R65_SYNTHETIC_ONLY';
  root: string;
  ipcConfig: unknown;
  /** Digest of the staged bridge, independently established by the trusted lead. */
  bridgeSha256: string;
  fixture: ProbeFixture;
}

function quote(value: string): string { return JSON.stringify(value); }

/** Validate and authorize the actual pinned sandbox runtime, independent of the test host. */
export async function buildSandboxProfile(root: string, socketPath: string, home: string): Promise<string> {
  let node: string;
  try {
    node = await realpath(NODE);
    if (node !== NODE || await fileSha256(NODE) !== NODE_SHA256) throw new Error('INVALID_NODE_RUNTIME');
  } catch {
    throw new Error('INVALID_NODE_RUNTIME');
  }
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

/** Request graceful shutdown and observe the detached group. Signal 0 only
 * checks existence. No terminating signal is sent to a PID or process group.
 * Group IDs may be recycled, so a surviving or inaccessible group is uncertain.
 * Processes that leave the group and OS services are outside this observation. */
async function withOwnedGroup<T>(child: ChildProcessWithoutNullStreams, work: () => Promise<T>): Promise<T> {
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  const pid = child.pid;
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  if (!pid || pid <= 1) {
    child.stdin.end();
    throw new Error('PROBE_PROCESS_GROUP_UNAVAILABLE');
  }
  try { process.kill(-pid, 0); }
  catch {
    child.unref();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    throw new Error(`PROBE_PROCESS_GROUP_NOT_QUIESCENT pid=${pid}`);
  }
  try { return await work(); }
  finally {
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
    if (!didClose || !absent) {
      // Release local handles without signalling a potentially recycled group.
      child.unref();
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      throw new Error(`PROBE_PROCESS_GROUP_NOT_QUIESCENT pid=${pid}`);
    }
  }
}

export async function runOwnedProbeProtocol(child: ChildProcessWithoutNullStreams, options: ProbeProtocolOptions) {
  return withOwnedGroup(child, () => runProbeProtocol(child, options, true));
}

async function fileSha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/** No bypass is available. Exercise the actual policy using synthetic data only. */
export async function runSandboxPreflight(root: string, socketPath: string, home: string) {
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
    const profile = await buildSandboxProfile(root, socketPath, home);
    const child = spawn('/usr/bin/sandbox-exec', [
      '-p', profile, NODE, '-e', outer, nested,
      writeCanary, socketPath, canary, String(address.port),
    ], { cwd: root, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: '/usr/bin:/bin', OPENSSL_CONF: '/dev/null', HOME: root, TMPDIR: root + '/' } });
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
    });
    const observed: unknown = JSON.parse(stdout);
    if (!object(observed) || observed.write !== true || observed.unix !== true ||
        observed.readOutside !== false || observed.writeOutside !== false ||
        observed.unrelatedExec !== false || observed.ip !== false) throw new Error('SANDBOX_PREFLIGHT_FAILED');
  } catch (error) {
    if (error instanceof Error && (error.message.startsWith('PROBE_PROCESS_GROUP_NOT_QUIESCENT') || error.message === 'PROBE_PROCESS_GROUP_UNAVAILABLE')) {
      preserveCanaries = true;
      throw new Error(`SANDBOX_PREFLIGHT_GROUP_NOT_QUIESCENT: ${error.message} ${protectedDir} ${writeCanary}`);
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
  if (options?.authorization !== 'R65_SYNTHETIC_ONLY') throw new Error('OPT_IN_REQUIRED');
  if (process.platform !== 'darwin') throw new Error('MACOS_REQUIRED');
  const { root, bridgeSha256 } = options;
  const fixture = FixtureSchema.safeParse(options.fixture);
  if (!fixture.success) throw new Error('INVALID_SYNTHETIC_FIXTURE');
  const parsed = ReadIpcClientConfigSchema.safeParse(options.ipcConfig);
  if (!parsed.success) throw new Error('INVALID_ISOLATED_INPUT');
  const ipcConfig = parsed.data;
  const { socketPath } = ipcConfig;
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
  await runSandboxPreflight(root, socketPath, home);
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
  const profile = await buildSandboxProfile(root, socketPath, home);
  const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, CODEX_BINARY, 'app-server'], {
    cwd, env: {
      HOME: isolatedHome, CODEX_HOME: codexHome, TMPDIR: tmp + '/',
      PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8', OPENSSL_CONF: '/dev/null',
      FW_READ_IPC_CONFIG: JSON.stringify(ipcConfig),
    }, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  // On any setup or probe failure, retain the synthetic root and its known
  // codex-home/work/home/tmp entries for the caller to inspect and dispose.
  return runOwnedProbeProtocol(child, { serverName: SERVER, expectedCommand: bridgeCommand, expectedArgs: bridgeArgs, fixture: fixture.data, cwd, timeoutMs: 45_000 });
}
