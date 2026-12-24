import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { access, lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { ReadIpcClientConfigSchema } from '../src/server/mcp/read-ipc-contract.ts';
import { userInfo } from 'node:os';
import path from 'node:path';

const CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
const CODEX_BINARY = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const BRIDGE_ENV = 'FW_READ_IPC_CONFIG';
const MAX_FRAME = 1024 * 1024;
const SERVER = 'folioweave_r65';

type RecordValue = Record<string, unknown>;
const object = (v: unknown): v is RecordValue => typeof v === 'object' && v !== null && !Array.isArray(v);
const fail = (): never => { throw new Error('PROBE_PROTOCOL_FAILED'); };

export interface ProbeProtocolOptions {
  serverName: string;
  expectedCommand: string;
  timeoutMs: number;
  cwd?: string;
  expectedArgs?: string[];
}

/** Drive only the enumerated app-server methods. Raw replies and stderr never escape. */
export async function runProbeProtocol(child: ChildProcessWithoutNullStreams, options: ProbeProtocolOptions) {
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 60_000) {
    child.kill('SIGKILL');
    throw new Error('INVALID_PROBE_TIMEOUT');
  }
  child.stderr.resume();
  child.stdin.on('error', () => {});
  child.on('error', () => {});
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('PROBE_TIMEOUT')); }, options.timeoutMs);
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
    if (!object(server) || server.name !== options.serverName || !object(server.tools) ||
        !object(server.tools.system_status) || server.toolsError != null) fail();
    const result = await request('mcpServer/tool/call', {
      threadId, server: options.serverName, tool: 'system_status', arguments: {},
    });
    if (result.isError === true || !object(result.structuredContent) ||
        !object(result.structuredContent.result)) fail();
    const domain = (result.structuredContent as RecordValue).result as RecordValue;
    if (domain.status !== 'OK' || domain.kind !== 'system_status' ||
        !object(domain.data) || domain.data.readOnly !== true) fail();
    return { configurationMatched: true, discovery: true, readOnlyStatus: true };
  } catch {
    throw new Error('PROBE_PROTOCOL_FAILED');
  } finally {
    clearTimeout(timer!);
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.kill('SIGKILL');
  }
}

export interface IsolatedProbeOptions {
  authorization: 'R65_SYNTHETIC_ONLY';
  root: string;
  ipcConfig: unknown;
  bridgeCommand: string;
  bridgeArgs: string[];
}

function quote(value: string): string { return JSON.stringify(value); }

/** Build the same policy used by the launcher, also available for synthetic canaries. */
export function buildSandboxProfile(root: string, socketPath: string, home: string): string {
  if (![root, socketPath, home].every(p => path.isAbsolute(p) && !/[\x00-\x1f]/.test(p))) {
    throw new Error('INVALID_SANDBOX_PATH');
  }
  return [
    '(version 1)', '(allow default)',
    '(deny network-inbound)',
    `(deny network-outbound (require-not (remote unix-socket (path ${quote(socketPath)}))))`,
    `(deny file-read* (subpath ${quote(home)}))`,
    `(deny file-write* (require-all (require-not (subpath ${quote(root)})) (require-not (literal "/dev/null"))))`,
    '(deny mach-lookup (global-name "com.apple.securityd"))',
    '(deny mach-lookup (global-name "com.apple.SecurityServer"))',
    '(deny mach-lookup (global-name "com.apple.security.agent"))',
  ].join('\n');
}

/** macOS only. Caller supplies a fresh private temporary root and a synthetic bridge. */
export async function runIsolatedCodexProbe(options: IsolatedProbeOptions) {
  if (options?.authorization !== 'R65_SYNTHETIC_ONLY') throw new Error('OPT_IN_REQUIRED');
  if (process.platform !== 'darwin') throw new Error('MACOS_REQUIRED');
  const { root, bridgeCommand, bridgeArgs } = options;
  const parsed = ReadIpcClientConfigSchema.safeParse(options.ipcConfig);
  if (!parsed.success) throw new Error('INVALID_ISOLATED_INPUT');
  const ipcConfig = parsed.data;
  const { socketPath } = ipcConfig;
  if (![root, socketPath, bridgeCommand].every(p => typeof p === 'string' && path.isAbsolute(p) && !/[\x00-\x1f]/.test(p)) ||
      !Array.isArray(bridgeArgs) || !bridgeArgs.every(a => typeof a === 'string' && !/[\x00-\x1f]/.test(a))) throw new Error('INVALID_ISOLATED_INPUT');
  // Resolve and check the installed entrypoint and its fixed bundled target.
  for (const executable of [CODEX, CODEX_BINARY]) {
    if (await realpath(executable) !== executable || !(await lstat(executable)).isFile()) {
      throw new Error('INVALID_CODEX_INSTALLATION');
    }
    await access(executable, fsConstants.X_OK);
  }
  const rootReal = await realpath(root);
  const stat = await lstat(root);
  const home = await realpath(userInfo().homedir);
  if (rootReal !== root || !stat.isDirectory() || stat.isSymbolicLink() ||
      stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700 ||
      root === home || root.startsWith(home + '/') || path.dirname(socketPath) !== root ||
      await realpath(bridgeCommand) !== bridgeCommand) throw new Error('INVALID_ISOLATED_ROOT');
  const socketStat = await lstat(socketPath);
  if (!socketStat.isSocket() || socketStat.uid !== process.getuid?.()) throw new Error('INVALID_SYNTHETIC_SOCKET');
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
  const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, CODEX, 'app-server'], {
    cwd, env: {
      HOME: isolatedHome, CODEX_HOME: codexHome, TMPDIR: tmp + '/',
      PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8',
      FW_READ_IPC_CONFIG: JSON.stringify(ipcConfig),
    }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  return runProbeProtocol(child, { serverName: SERVER, expectedCommand: bridgeCommand, expectedArgs: bridgeArgs, cwd, timeoutMs: 45_000 });
}
