import { access, lstat, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const entry = join(root, 'dist-server', 'mcp-stdio.js');
const node = process.execPath;
const quote = JSON.stringify;

async function directory(input, privateOnly) {
  const path = resolve(input);
  const stat = await lstat(path);
  if (path === sep || path !== await realpath(path) || !stat.isDirectory() ||
      stat.uid !== process.getuid?.() || (stat.mode & (privateOnly ? 0o077 : 0o022)) ||
      /[\u0000-\u001f\u007f]/u.test(path)) throw new Error('Yerel klasör sahipliğini ve erişim izinlerini kontrol edin.');
  await access(path, constants.R_OK | constants.X_OK | (privateOnly ? constants.W_OK : 0));
  return path;
}

async function main() {
  const [client, mode = 'read-only', ...extra] = process.argv.slice(2);
  if (extra.length || !['claude', 'codex', 'cli'].includes(client) || !['read-only', 'proposals'].includes(mode)) {
    throw new Error('npm run setup:client -- <claude|codex|cli> [read-only|proposals]');
  }
  const [major, minor, patch] = process.versions.node.split('.').map(Number);
  if (major !== 22 || minor < 23 || (minor === 23 && patch < 3)) throw new Error('Node 22.23.3 veya daha yeni bir Node 22 sürümü gerekli.');
  const stat = await lstat(entry).catch(() => null);
  if (!stat?.isFile() || stat.nlink !== 1 || await realpath(entry) !== entry) {
    throw new Error('MCP sunucusu bulunamadı. Önce npm run build:server komutuyla sunucuyu oluşturun.');
  }
  const workspace = await directory(process.env.FOLIOWEAVE_DATA_DIR ?? join(homedir(), '.local', 'share', 'folioweave'), true);
  const manifest = join(workspace, 'projects-v1', 'workspace-v1.json');
  const file = await lstat(manifest).catch(() => null);
  if (!file?.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.() || await realpath(manifest) !== manifest) {
    throw new Error('Yerel çalışma alanını önce FolioWeave ile açın.');
  }
  const env = { FOLIOWEAVE_DATA_DIR: workspace, FOLIOWEAVE_AGENT_PROPOSALS: mode === 'proposals' ? '1' : '0' };
  if (process.env.FOLIOWEAVE_INBOX_DIR) {
    const inbox = await directory(process.env.FOLIOWEAVE_INBOX_DIR, false);
    if (inbox === workspace || inbox.startsWith(workspace + sep) || workspace.startsWith(inbox + sep)) {
      throw new Error('Gelen dosya klasörünü veri dizininden ayrı tutun.');
    }
    env.FOLIOWEAVE_INBOX_DIR = inbox;
  }
  if (mode === 'proposals') process.stderr.write('Yerel sunucuda öneri modunu ve tarayıcı eşleştirmesini ayrıca etkinleştirin. Anahtarları istemci ayarlarına eklemeyin.\n');
  if (client === 'cli') {
    const executable=join(root,'dist-server','folioweave.js');
    const file=await lstat(executable);
    if (!file.isFile() || file.nlink!==1 || await realpath(executable)!==executable)
      throw new Error('CLI için npm run build:server komutunu kullanın.');
    process.stdout.write(JSON.stringify({
      command:node,args:[executable],env,unset:env.FOLIOWEAVE_INBOX_DIR?[]:['FOLIOWEAVE_INBOX_DIR'],
      input:'stdin-json',firstCommands:[['doctor'],['guide'],['tools']],
      editorPairingRequired:mode==='proposals',nativeExecution:'editor-only',
    },null,2)+'\n');
    return;
  }
  if (client === 'claude') {
    process.stdout.write(JSON.stringify({ mcpServers: { folioweave: { command: node, args: [entry], env } } }, null, 2) + '\n');
  } else {
    process.stdout.write(['[mcp_servers.folioweave]', 'command = ' + quote(node), 'args = [' + quote(entry) + ']',
      '', '[mcp_servers.folioweave.env]', ...Object.entries(env).map(([k, v]) => k + ' = ' + quote(v)), ''].join('\n'));
  }
}

main().catch(error => {
  process.stderr.write((error.code ? 'Çalışma alanını ve dosya izinlerini kontrol edin.' : error.message) + '\n');
  process.exitCode = 1;
});
