import { access, lstat, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const entry = join(root, 'dist-server', 'mcp-stdio.js');
const node = process.execPath;
const quote = JSON.stringify;

const USAGE_ERROR = 'npm run setup:client -- <claude|codex|cli> [read-only|proposals]';
const DIR_PERMISSION_ERROR = 'Yerel klasör sahipliğini ve erişim izinlerini kontrol edin.';
const NODE_VERSION_ERROR = 'Node 22.23.3 veya daha yeni bir Node 22 sürümü gerekli.';
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

function isSafeDirectoryStat(stat, privateOnly) {
  if (!stat.isDirectory()) return false;
  if (stat.uid !== process.getuid?.()) return false;
  const disallowedMask = privateOnly ? 0o077 : 0o022;
  return (stat.mode & disallowedMask) === 0;
}

async function directory(input, privateOnly) {
  const dirPath = resolve(input);
  const stat = await lstat(dirPath);
  if (dirPath === sep || CONTROL_CHAR_PATTERN.test(dirPath)) {
    throw new Error(DIR_PERMISSION_ERROR);
  }
  if (dirPath !== await realpath(dirPath) || !isSafeDirectoryStat(stat, privateOnly)) {
    throw new Error(DIR_PERMISSION_ERROR);
  }
  await access(dirPath, constants.R_OK | constants.X_OK | (privateOnly ? constants.W_OK : 0));
  return dirPath;
}

function parseCliArgs(argv) {
  const [client, mode = 'read-only', ...extra] = argv;
  if (extra.length) throw new Error(USAGE_ERROR);
  if (!['claude', 'codex', 'cli'].includes(client)) throw new Error(USAGE_ERROR);
  if (!['read-only', 'proposals'].includes(mode)) throw new Error(USAGE_ERROR);
  return { client, mode };
}

function assertSupportedNodeVersion(version) {
  const [major, minor, patch] = version.split('.').map(Number);
  if (major !== 22) throw new Error(NODE_VERSION_ERROR);
  if (minor < 23) throw new Error(NODE_VERSION_ERROR);
  if (minor === 23 && patch < 3) throw new Error(NODE_VERSION_ERROR);
}

async function verifyRegularFile(filePath, stat, requireUidMatch) {
  if (!stat?.isFile()) return false;
  if (stat.nlink !== 1) return false;
  if (requireUidMatch && stat.uid !== process.getuid?.()) return false;
  return (await realpath(filePath)) === filePath;
}

async function assertPresentRegularFile(filePath, requireUidMatch, message) {
  const stat = await lstat(filePath).catch(() => null);
  if (!(await verifyRegularFile(filePath, stat, requireUidMatch))) {
    throw new Error(message);
  }
}

function isOverlappingDirectory(first, second) {
  if (first === second) return true;
  if (first.startsWith(second + sep)) return true;
  return second.startsWith(first + sep);
}

async function resolvePrivateSocketPath(workspace) {
  const configured = process.env.FOLIOWEAVE_MCP_SOCKET_PATH;
  if (!configured) {
    return join(workspace, 'mcp.sock');
  }
  const socketPath = resolve(configured);
  if (CONTROL_CHAR_PATTERN.test(socketPath) || Buffer.byteLength(socketPath, 'utf8') > 100) {
    throw new Error(DIR_PERMISSION_ERROR);
  }
  const socketDir = await directory(dirname(socketPath), true);
  return join(socketDir, socketPath.slice(dirname(socketPath).length + 1));
}

async function buildClientEnv(workspace, mode) {
  const socketPath = await resolvePrivateSocketPath(workspace);
  const env = {
    FOLIOWEAVE_DATA_DIR: workspace,
    FOLIOWEAVE_AGENT_PROPOSALS: mode === 'proposals' ? '1' : '0',
    FOLIOWEAVE_MCP_TRANSPORT: 'host-ipc',
  };
  if (process.env.FOLIOWEAVE_MCP_SOCKET_PATH) {
    env.FOLIOWEAVE_MCP_SOCKET_PATH = socketPath;
  }
  if (!process.env.FOLIOWEAVE_INBOX_DIR) return env;
  const inbox = await directory(process.env.FOLIOWEAVE_INBOX_DIR, false);
  if (isOverlappingDirectory(inbox, workspace)) {
    throw new Error('Gelen dosya klasörünü veri dizininden ayrı tutun.');
  }
  env.FOLIOWEAVE_INBOX_DIR = inbox;
  return env;
}

async function writeCliSetup(env, mode) {
  const executable = join(root, 'dist-server', 'folioweave.js');
  const file = await lstat(executable);
  if (!(await verifyRegularFile(executable, file, false))) {
    throw new Error('CLI için npm run build:server komutunu kullanın.');
  }
  process.stdout.write(JSON.stringify({
    command: node,
    args: [executable],
    env,
    unset: env.FOLIOWEAVE_INBOX_DIR ? [] : ['FOLIOWEAVE_INBOX_DIR'],
    transport: 'host-ipc',
    hostRequired: true,
    input: 'stdin-json',
    firstCommands: [['doctor'], ['guide'], ['tools']],
    editorPairingRequired: mode === 'proposals',
    nativeExecution: 'editor-only',
  }, null, 2) + '\n');
}

function writeMcpSetup(client, env) {
  if (client === 'claude') {
    process.stdout.write(
      JSON.stringify({ mcpServers: { folioweave: { command: node, args: [entry], env } } }, null, 2) + '\n',
    );
    return;
  }
  process.stdout.write([
    '[mcp_servers.folioweave]',
    'command = ' + quote(node),
    'args = [' + quote(entry) + ']',
    '',
    '[mcp_servers.folioweave.env]',
    ...Object.entries(env).map(([k, v]) => k + ' = ' + quote(v)),
    '',
  ].join('\n'));
}

async function main() {
  const { client, mode } = parseCliArgs(process.argv.slice(2));
  assertSupportedNodeVersion(process.versions.node);
  await assertPresentRegularFile(
    entry,
    false,
    'MCP sunucusu bulunamadı. Önce npm run build:server komutuyla sunucuyu oluşturun.',
  );
  const workspace = await directory(process.env.FOLIOWEAVE_DATA_DIR ?? join(homedir(), '.local', 'share', 'folioweave'), true);
  const manifest = join(workspace, 'projects-v1', 'workspace-v1.json');
  await assertPresentRegularFile(
    manifest,
    true,
    'Yerel çalışma alanını önce FolioWeave ile açın.',
  );
  const env = await buildClientEnv(workspace, mode);
  if (mode === 'proposals') {
    process.stderr.write('Yerel sunucuda öneri modunu ve tarayıcı eşleştirmesini ayrıca etkinleştirin. Anahtarları istemci ayarlarına eklemeyin.\n');
  }
  if (client === 'cli') {
    await writeCliSetup(env, mode);
    return;
  }
  writeMcpSetup(client, env);
}

main().catch(error => {
  process.stderr.write((error.code ? 'Çalışma alanını ve dosya izinlerini kontrol edin.' : error.message) + '\n');
  process.exitCode = 1;
});
