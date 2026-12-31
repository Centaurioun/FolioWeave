import { execFileSync } from 'node:child_process';
import { constants, existsSync, realpathSync } from 'node:fs';
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const entry = join(root, 'dist-server', 'mcp-stdio.js');

const USAGE_ERROR = 'npm run setup:client -- <claude|codex|cli> [auto|read-only|proposals] [--node <path>]';
const DIR_PERMISSION_ERROR = 'Yerel klasör sahipliğini ve erişim izinlerini kontrol edin.';
const NODE_VERSION_ERROR = 'Node 22.23.3 veya daha yeni bir Node 22 sürümü gerekli (>=22.23.3 <23).';
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

export const POPPLER_BINARIES = ['pdftotext', 'pdffonts', 'pdfinfo', 'pdftoppm'];
export const MANAGED_SKILL_NAMES = [
  'folioweave-issue-production',
  'folioweave-design-dna',
  'folioweave-editorial-qc',
];

export function isSupportedNode22Version(rawVersion) {
  const cleaned = String(rawVersion ?? '').trim().replace(/^v/, '');
  const parts = cleaned.split('.').map((part) => Number.parseInt(part, 10));
  if (parts.length < 3) return false;
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return false;
  const [major, minor, patch] = parts;
  if (major !== 22) return false;
  if (minor > 23) return true;
  return minor === 23 && patch >= 3;
}

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export function isSafeDirectoryStat(stat, privateOnly) {
  if (!stat.isDirectory()) return false;
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return false;
  const disallowedMask = privateOnly ? 0o077 : 0o022;
  return (stat.mode & disallowedMask) === 0;
}

function isPermittedDirectoryAlias(dirPath, canonical) {
  if (dirPath === canonical) return true;
  if (process.platform !== 'darwin') return false;
  return dirPath.startsWith('/tmp/') || dirPath.startsWith('/var/');
}

export async function verifySafeDirectory(input, privateOnly) {
  const dirPath = resolve(input);
  const stat = await lstat(dirPath);
  if (stat.isSymbolicLink() || dirPath === sep) throw new Error(DIR_PERMISSION_ERROR);
  if (CONTROL_CHAR_PATTERN.test(dirPath)) throw new Error(DIR_PERMISSION_ERROR);
  const canonical = await realpath(dirPath);
  if (!isPermittedDirectoryAlias(dirPath, canonical)) throw new Error(DIR_PERMISSION_ERROR);
  if (!isSafeDirectoryStat(stat, privateOnly)) throw new Error(DIR_PERMISSION_ERROR);
  const requiredMode = privateOnly
    ? constants.R_OK | constants.X_OK | constants.W_OK
    : constants.R_OK | constants.X_OK;
  await access(canonical, requiredMode);
  return canonical;
}

export async function verifyRegularFile(filePath, stat, requireUidMatch) {
  if (!stat?.isFile()) return false;
  if (stat.nlink !== 1) return false;
  if (requireUidMatch && typeof process.getuid === 'function') {
    if (stat.uid !== process.getuid()) return false;
  }
  return (await realpath(filePath)) === filePath;
}

export async function assertPresentRegularFile(filePath, requireUidMatch, message) {
  const stat = await lstat(filePath).catch(() => null);
  if (!(await verifyRegularFile(filePath, stat, requireUidMatch))) {
    throw new Error(message);
  }
}

export function isOverlappingDirectory(first, second) {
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
  const socketDir = await verifySafeDirectory(dirname(socketPath), true);
  return join(socketDir, socketPath.slice(dirname(socketPath).length + 1));
}

async function listMatchingSubdirNodes(baseDir, prefix, suffixParts) {
  try {
    const entries = await readdir(baseDir, { withFileTypes: true });
    return entries
      .filter((item) => item.isDirectory() && (!prefix || item.name.startsWith(prefix)))
      .map((item) => item.name)
      .sort()
      .reverse()
      .map((name) => join(baseDir, name, ...suffixParts));
  } catch {
    return [];
  }
}

export async function collectNode22CandidatePaths(options = {}) {
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const candidates = [
    options.preferredPath,
    env.FOLIOWEAVE_NODE_BIN,
    options.currentExecPath,
    '/opt/homebrew/opt/node@22/bin/node',
    '/usr/local/opt/node@22/bin/node',
  ].filter(Boolean);

  const dynamicSets = await Promise.all([
    listMatchingSubdirNodes(join(home, '.nvm', 'versions', 'node'), 'v22.', ['bin', 'node']),
    listMatchingSubdirNodes(join(home, '.local', 'share', 'fnm', 'node-versions'), 'v22.', ['installation', 'bin', 'node']),
    listMatchingSubdirNodes(join(home, '.fnm', 'node-versions'), 'v22.', ['installation', 'bin', 'node']),
    listMatchingSubdirNodes(join(home, '.local', 'share', 'mise', 'installs', 'node'), '22.', ['bin', 'node']),
    listMatchingSubdirNodes(join(home, '.asdf', 'installs', 'nodejs'), '22.', ['bin', 'node']),
    listMatchingSubdirNodes(join(home, '.volta', 'tools', 'image', 'node'), '22.', ['bin', 'node']),
    listMatchingSubdirNodes(join(home, 'Library', 'Application Support', 'FolioWeave-Handoff'), '', ['runtime', 'bin', 'node']),
  ]);
  for (const list of dynamicSets) candidates.push(...list);

  for (const segment of String(env.PATH ?? '').split(':').filter(Boolean)) {
    candidates.push(join(segment, 'node'));
  }
  if (Array.isArray(options.extraCandidates)) candidates.push(...options.extraCandidates);
  return [...new Set(candidates)];
}

function readNodeBinaryVersion(nodePath) {
  try {
    return execFileSync(nodePath, ['--version'], {
      encoding: 'utf8',
      timeout: 2_000,
      shell: false,
      windowsHide: true,
    }).trim().replace(/^v/, '');
  } catch {
    return null;
  }
}

async function resolveBinaryVersion(canonical, currentExecPath, currentVersion) {
  if (currentExecPath && currentVersion) {
    const canonicalCurrent = await realpath(currentExecPath).catch(() => currentExecPath);
    if (canonical === canonicalCurrent) return currentVersion;
  }
  return readNodeBinaryVersion(canonical);
}

export async function probeNodeBinary(candidatePath, currentExecPath, currentVersion) {
  try {
    await access(candidatePath, constants.X_OK);
    const canonical = await realpath(candidatePath);
    const st = await lstat(canonical);
    if (!st.isFile() || (st.mode & 0o002) !== 0) return null;

    const version = await resolveBinaryVersion(canonical, currentExecPath, currentVersion);
    if (!version || !isSupportedNode22Version(version)) return null;
    return { nodePath: canonical, version, containsSpaces: /\s/.test(canonical) };
  } catch {
    return null;
  }
}

export async function resolveSupportedNode22Binary(options = {}) {
  const currentExecPath = options.currentExecPath ?? process.execPath;
  const currentVersion = options.currentVersion ?? process.versions.node;
  const candidates = await collectNode22CandidatePaths({ ...options, currentExecPath });
  for (const candidate of candidates) {
    const probed = await probeNodeBinary(candidate, currentExecPath, currentVersion);
    if (probed) return probed;
  }
  throw new Error(NODE_VERSION_ERROR);
}

export async function checkBunInstallation(requiredVersion, homeDir = homedir()) {
  const pathDirs = String(process.env.PATH ?? '').split(':').filter(Boolean);
  const candidates = new Set([
    join(homeDir, '.bun', 'bin', 'bun'),
    '/opt/homebrew/bin/bun',
    '/usr/local/bin/bun',
    ...pathDirs.map((seg) => join(seg, 'bun')),
  ]);
  const installHint = `curl -fsSL https://bun.sh/install | bash -s "bun-v${requiredVersion}"`;

  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      const canonical = await realpath(candidate);
      const version = execFileSync(canonical, ['--version'], {
        encoding: 'utf8',
        timeout: 2_000,
        shell: false,
        windowsHide: true,
      }).trim();
      return { ok: version === requiredVersion, requiredVersion, path: canonical, version, matchesPin: version === requiredVersion, installHint };
    } catch {
      // Try next candidate
    }
  }
  return { ok: false, requiredVersion, path: null, version: null, matchesPin: false, installHint };
}

async function resolveExecutableFile(bin, dirs) {
  for (const dir of dirs) {
    const candidate = join(dir, bin);
    try {
      await access(candidate, constants.X_OK);
      const canonical = await realpath(candidate);
      const st = await lstat(canonical);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      if ((st.mode & 0o002) === 0) return canonical;
    } catch {
      // Try next directory
    }
  }
  return null;
}

export async function checkPopplerTools(searchDirsOverride) {
  const pathDirs = String(process.env.PATH ?? '').split(':').filter(Boolean);
  const dirs = searchDirsOverride ?? [...new Set(['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', ...pathDirs])];
  const tools = {};
  const missing = [];
  for (const bin of POPPLER_BINARIES) {
    const resolved = await resolveExecutableFile(bin, dirs);
    tools[bin] = { present: Boolean(resolved), path: resolved };
    if (!resolved) missing.push(bin);
  }
  return { ok: missing.length === 0, tools, missing, installHint: 'brew install poppler' };
}

export function buildMcpLaunchSpec(nodePath, entryPath, options = {}) {
  const label = options.label ?? 'folioweave-mcp';
  const wrapperPath = options.wrapperPath;
  if (wrapperPath && !/\s/.test(wrapperPath)) {
    return { command: wrapperPath, args: [], wrappedForSpaces: true, mode: 'wrapper-script', nodePath, entryPath };
  }
  if (/\s/.test(nodePath) || /\s/.test(entryPath)) {
    return {
      command: '/bin/sh',
      args: ['-c', 'n="$1"; e="$2"; shift 2; exec "$n" "$e" "$@"', label, nodePath, entryPath],
      wrappedForSpaces: true,
      mode: 'sh-exec',
      nodePath,
      entryPath,
    };
  }
  return { command: nodePath, args: [entryPath], wrappedForSpaces: false, mode: 'direct', nodePath, entryPath };
}

export async function writeSpaceSafeWrapperScript(wrapperPath, nodePath, entryPath) {
  const resolved = resolve(wrapperPath);
  const parent = dirname(resolved);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const parentStat = await lstat(parent);
  if (!isSafeDirectoryStat(parentStat, true)) throw new Error(DIR_PERMISSION_ERROR);
  const existing = await lstat(resolved).catch(() => null);
  if (existing?.isSymbolicLink()) throw new Error('Güvenlik hatası: wrapper hedefi sembolik bağlantı olamaz.');

  const content = ['#!/bin/sh', `exec ${shellQuote(nodePath)} ${shellQuote(entryPath)} "$@"`, ''].join('\n');
  const tmpPath = `${resolved}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o700 });
  await chmod(tmpPath, 0o700);
  await rename(tmpPath, resolved);
  return resolved;
}

/**
 * @param {string} workspace
 * @param {'auto' | 'manual' | 'read-only' | 'proposals'} mode
 * @param {string=} explicitInbox
 * @returns {Promise<Record<string, string>>}
 */
export async function buildClientEnv(workspace, mode, explicitInbox) {
  const socketPath = await resolvePrivateSocketPath(workspace);
  const env = {
    FOLIOWEAVE_DATA_DIR: workspace,
    FOLIOWEAVE_AGENT_PROPOSALS: mode === 'read-only' ? '0' : '1',
    FOLIOWEAVE_MCP_TRANSPORT: 'host-ipc',
  };
  if (mode === 'auto') env.FOLIOWEAVE_LOCAL_MODE = 'auto';
  else if (mode === 'proposals' || mode === 'manual') env.FOLIOWEAVE_LOCAL_MODE = 'manual';
  if (process.env.FOLIOWEAVE_MCP_SOCKET_PATH) {
    env.FOLIOWEAVE_MCP_SOCKET_PATH = socketPath;
  }

  const rawInbox = explicitInbox ?? process.env.FOLIOWEAVE_INBOX_DIR;
  if (!rawInbox) return env;
  const inbox = await verifySafeDirectory(rawInbox, false);
  if (isOverlappingDirectory(inbox, workspace)) throw new Error('Gelen dosya klasörünü veri dizininden ayrı tutun.');
  env.FOLIOWEAVE_INBOX_DIR = inbox;
  return env;
}

export function formatCodexTomlBlock(launch, env) {
  return [
    '[mcp_servers.folioweave]',
    `command = ${JSON.stringify(launch.command)}`,
    `args = [${launch.args.map((arg) => JSON.stringify(arg)).join(', ')}]`,
    '',
    '[mcp_servers.folioweave.env]',
    ...Object.entries(env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`),
    '',
  ].join('\n');
}

export async function atomicWriteFileWithBackup(targetPath, nextContent, mode = 0o600) {
  const existingStat = await lstat(targetPath).catch(() => null);
  if (existingStat?.isSymbolicLink()) throw new Error(`Refusing to overwrite symlinked config file: ${targetPath}`);
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });

  let backupPath = null;
  if (existingStat?.isFile()) {
    const current = await readFile(targetPath, 'utf8');
    if (current === nextContent) return null;
    backupPath = `${targetPath}.bak.${Date.now()}`;
    await copyFile(targetPath, backupPath);
    await chmod(backupPath, 0o600);
  }
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmpPath, nextContent, { encoding: 'utf8', mode });
  await chmod(tmpPath, mode);
  await rename(tmpPath, targetPath);
  return backupPath;
}

function readExistingJsonObject(configPath) {
  if (!existsSync(configPath)) return Promise.resolve({});
  return readFile(configPath, 'utf8').then((raw) => {
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object') {
      throw new Error(`Existing JSON config is not an object: ${configPath}`);
    }
    if (Array.isArray(parsed)) {
      throw new Error(`Existing JSON config is not an object: ${configPath}`);
    }
    return parsed;
  });
}

function extractExistingMcpServers(rootObj) {
  const rawServers = rootObj.mcpServers;
  if (!rawServers || typeof rawServers !== 'object') return {};
  if (Array.isArray(rawServers)) return {};
  return rawServers;
}

export async function mergeJsonMcpConfig(options) {
  const { configPath, launch, env, dryRun = false } = options;
  const rootObj = await readExistingJsonObject(configPath);
  const existingServers = extractExistingMcpServers(rootObj);
  const nextServers = { ...existingServers, folioweave: { command: launch.command, args: launch.args, env } };
  const serialized = `${JSON.stringify({ ...rootObj, mcpServers: nextServers }, null, 2)}\n`;
  if (dryRun) {
    const current = existsSync(configPath) ? await readFile(configPath, 'utf8') : '';
    return { changed: current !== serialized, backupPath: null };
  }
  const backupPath = await atomicWriteFileWithBackup(configPath, serialized, 0o600);
  return { changed: true, backupPath };
}

export function removeCodexFolioweaveSections(rawToml) {
  const kept = [];
  let skipping = false;
  for (const line of rawToml.split(/\r?\n/)) {
    const headerMatch = line.trim().match(/^\[([^\]]+)\]$/);
    if (headerMatch) {
      const name = headerMatch[1].trim();
      skipping = name === 'mcp_servers.folioweave' || name === 'mcp_servers.folioweave.env';
      if (skipping) continue;
    }
    if (!skipping) kept.push(line);
  }
  return kept.join('\n').replace(/\n+$/u, '');
}

export async function mergeCodexTomlConfig(options) {
  const { configPath, launch, env, dryRun = false } = options;
  const existing = existsSync(configPath) ? await readFile(configPath, 'utf8') : '';
  const cleaned = removeCodexFolioweaveSections(existing);
  const block = formatCodexTomlBlock(launch, env);
  const next = cleaned ? `${cleaned}\n\n${block}` : block;
  if (dryRun) return { changed: existing !== next, backupPath: null };
  const backupPath = await atomicWriteFileWithBackup(configPath, next, 0o600);
  return { changed: true, backupPath };
}

function parseJsonValueSafe(raw) {
  try { return JSON.parse(raw); } catch { return undefined; }
}

function parseTomlHeaderState(trimmedLine) {
  const match = trimmedLine.match(/^\[([^\]]+)\]$/);
  if (!match) return null;
  const name = match[1].trim();
  if (name === 'mcp_servers.folioweave') return 'root';
  if (name === 'mcp_servers.folioweave.env') return 'env';
  return 'none';
}

function applyTomlKeyValue(state, trimmedLine) {
  const kv = trimmedLine.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/);
  if (!kv) return;
  const val = parseJsonValueSafe(kv[2]);
  if (val === undefined) return;
  if (state.section === 'env') {
    state.env[kv[1]] = String(val);
    return;
  }
  if (kv[1] === 'command' && typeof val === 'string') state.command = val;
  if (kv[1] === 'args' && Array.isArray(val)) state.args = val;
}

function processCodexTomlLine(state, rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.startsWith('#')) return;
  const nextSection = parseTomlHeaderState(trimmed);
  if (nextSection !== null) {
    state.section = nextSection;
    if (nextSection === 'root') state.configured = true;
    return;
  }
  if (state.section !== 'none') applyTomlKeyValue(state, trimmed);
}

/**
 * @param {string} rawToml
 * @returns {{ configured: boolean; command?: string; args: string[]; env: Record<string, string> }}
 */
export function extractCodexFolioweaveSection(rawToml) {
  const state = { section: 'none', configured: false, command: undefined, args: [], env: {} };
  for (const line of rawToml.split(/\r?\n/)) processCodexTomlLine(state, line);
  return { configured: state.configured, command: state.command, args: state.args, env: state.env };
}

function validateMcpLaunchCommand(command, args) {
  if (!command) return false;
  if (command === '/bin/sh') {
    const [, , , nodeTarget, entryTarget] = args;
    return Boolean(nodeTarget && entryTarget && existsSync(nodeTarget) && existsSync(entryTarget));
  }
  if (!existsSync(command)) return false;
  if (args.length > 0 && args[0]) return existsSync(args[0]);
  return true;
}

function parseClientMcpRecord(client, raw) {
  if (client === 'codex') return extractCodexFolioweaveSection(raw);
  const parsed = JSON.parse(raw)?.mcpServers?.folioweave;
  if (!parsed) return { configured: false, command: undefined, args: [], env: {} };
  return { configured: true, command: parsed.command, args: parsed.args ?? [], env: parsed.env ?? {} };
}

function resolveConfiguredMode(env) {
  if (env.FOLIOWEAVE_LOCAL_MODE) return env.FOLIOWEAVE_LOCAL_MODE;
  return env.FOLIOWEAVE_AGENT_PROPOSALS === '1' ? 'proposals' : 'read-only';
}

export async function inspectMcpClientStatus(client, configPath, expectedDataDir) {
  const base = {
    client,
    configPath,
    configExists: existsSync(configPath),
    configured: false,
    dataDirMatches: false,
    commandValid: false,
    spaceSafe: true,
    mode: null,
    error: null,
  };
  if (!base.configExists) return base;

  try {
    const st = await lstat(configPath);
    if (st.isSymbolicLink() || !st.isFile()) return { ...base, error: 'Config path is a symlink or non-regular file.' };
    const record = parseClientMcpRecord(client, await readFile(configPath, 'utf8'));
    if (!record.configured) return base;
    const args = Array.isArray(record.args) ? record.args : [];
    const env = record.env ?? {};
    return {
      ...base,
      configured: true,
      dataDirMatches: env.FOLIOWEAVE_DATA_DIR === expectedDataDir,
      commandValid: validateMcpLaunchCommand(record.command, args),
      spaceSafe: !/\s/.test(record.command ?? ''),
      mode: resolveConfiguredMode(env),
    };
  } catch (error) {
    return { ...base, error: error instanceof Error ? error.message : String(error) };
  }
}

export function inspectInstalledSkills(repoRoot, homeDir, skillsTargets) {
  const available = MANAGED_SKILL_NAMES.filter((name) => existsSync(join(repoRoot, 'skills', name, 'SKILL.md')));
  const claudeRoot = skillsTargets?.[0] ?? join(homeDir, '.claude', 'skills');
  const codexRoot = skillsTargets?.[1] ?? join(homeDir, '.codex', 'skills');
  return {
    available: [...available],
    installedClaude: available.filter((name) => existsSync(join(claudeRoot, name, 'SKILL.md'))),
    installedCodex: available.filter((name) => existsSync(join(codexRoot, name, 'SKILL.md'))),
  };
}

export async function installSkillsToClientDirs(options) {
  const { repoRoot, homeDir, skillsTargets, dryRun = false } = options;
  const targets = skillsTargets ?? [join(homeDir, '.claude', 'skills'), join(homeDir, '.codex', 'skills')];
  const installed = [];
  for (const targetRoot of targets) {
    for (const skillName of MANAGED_SKILL_NAMES) {
      const src = join(repoRoot, 'skills', skillName, 'SKILL.md');
      if (!existsSync(src)) continue;
      const destFile = join(targetRoot, skillName, 'SKILL.md');
      if (!dryRun) {
        await mkdir(dirname(destFile), { recursive: true, mode: 0o755 });
        await atomicWriteFileWithBackup(destFile, await readFile(src, 'utf8'), 0o644);
      }
      installed.push(destFile);
    }
  }
  return { installed, targets };
}

async function removeCodexMcpEntry(cfgPath, raw, dryRun) {
  const cleaned = removeCodexFolioweaveSections(raw);
  const next = cleaned ? `${cleaned}\n` : '';
  if (next === raw) return false;
  if (!dryRun) await atomicWriteFileWithBackup(cfgPath, next, 0o600);
  return true;
}

async function removeJsonMcpEntry(cfgPath, raw, dryRun) {
  const parsed = JSON.parse(raw);
  if (!parsed?.mcpServers || !Object.hasOwn(parsed.mcpServers, 'folioweave')) return false;
  delete parsed.mcpServers.folioweave;
  if (!dryRun) await atomicWriteFileWithBackup(cfgPath, `${JSON.stringify(parsed, null, 2)}\n`, 0o600);
  return true;
}

export async function removeFolioWeaveMcpEntry(client, cfgPath, dryRun) {
  if (!existsSync(cfgPath)) return false;
  const raw = await readFile(cfgPath, 'utf8');
  return client === 'codex'
    ? removeCodexMcpEntry(cfgPath, raw, dryRun)
    : removeJsonMcpEntry(cfgPath, raw, dryRun);
}

export async function removeManagedSkillDirs(roots, dryRun) {
  const removed = [];
  for (const skillRoot of roots) {
    for (const skillName of MANAGED_SKILL_NAMES) {
      const dir = join(skillRoot, skillName);
      if (!existsSync(dir)) continue;
      if (!dryRun) await rm(dir, { recursive: true, force: true });
      removed.push(dir);
    }
  }
  return removed;
}

function assignPositionalArg(state, arg) {
  if (!state.client) {
    state.client = arg;
    return;
  }
  if (!state.mode) {
    state.mode = arg;
    return;
  }
  throw new Error(USAGE_ERROR);
}

function consumeCliToken(state, argv, index) {
  const arg = argv[index];
  if (arg === '--node') {
    const nextVal = argv[index + 1];
    if (!nextVal) throw new Error(USAGE_ERROR);
    state.preferredNode = nextVal;
    return index + 1;
  }
  if (arg === '--wrapper') {
    state.useWrapper = true;
    return index;
  }
  if (arg.startsWith('-')) throw new Error(USAGE_ERROR);
  assignPositionalArg(state, arg);
  return index;
}

function parseCliArgs(argv) {
  const state = { client: undefined, mode: undefined, preferredNode: undefined, useWrapper: false };
  for (let i = 0; i < argv.length; i += 1) i = consumeCliToken(state, argv, i);
  const mode = state.mode ?? 'read-only';
  if (!['claude', 'codex', 'cli'].includes(state.client)) throw new Error(USAGE_ERROR);
  if (!['auto', 'read-only', 'proposals'].includes(mode)) throw new Error(USAGE_ERROR);
  return { client: state.client, mode, preferredNode: state.preferredNode, useWrapper: state.useWrapper };
}

async function resolveWrapperPathIfEnabled({ useWrapper, workspace, filename, nodePath, targetEntry }) {
  if (!useWrapper || /\s/.test(workspace)) return undefined;
  return writeSpaceSafeWrapperScript(join(workspace, 'bin', filename), nodePath, targetEntry);
}

async function writeCliSetup(opts) {
  const { nodeInfo, env, mode, workspace, useWrapper } = opts;
  const executable = join(root, 'dist-server', 'folioweave.js');
  const file = await lstat(executable).catch(() => null);
  if (!(await verifyRegularFile(executable, file, false))) throw new Error('CLI için npm run build:server komutunu kullanın.');
  const wrapperPath = await resolveWrapperPathIfEnabled({
    useWrapper, workspace, filename: 'folioweave-cli', nodePath: nodeInfo.nodePath, targetEntry: executable,
  });
  const launch = buildMcpLaunchSpec(nodeInfo.nodePath, executable, { label: 'folioweave-cli', wrapperPath });
  process.stdout.write(JSON.stringify({
    command: launch.command,
    args: launch.args,
    resolvedNode22: nodeInfo.nodePath,
    nodeVersion: nodeInfo.version,
    wrappedForSpaces: launch.wrappedForSpaces,
    env,
    unset: env.FOLIOWEAVE_INBOX_DIR ? [] : ['FOLIOWEAVE_INBOX_DIR'],
    transport: 'host-ipc',
    hostRequired: true,
    input: 'stdin-json',
    firstCommands: [['doctor'], ['guide'], ['tools']],
    editorPairingRequired: mode === 'proposals',
    nativeExecution: mode === 'auto' ? 'auto-local' : 'editor-only',
  }, null, 2) + '\n');
}

async function writeMcpSetup(opts) {
  const { client, nodeInfo, env, workspace, useWrapper } = opts;
  const wrapperPath = await resolveWrapperPathIfEnabled({
    useWrapper, workspace, filename: 'folioweave-mcp', nodePath: nodeInfo.nodePath, targetEntry: entry,
  });
  const launch = buildMcpLaunchSpec(nodeInfo.nodePath, entry, { label: 'folioweave-mcp', wrapperPath });
  if (client === 'claude') {
    process.stdout.write(JSON.stringify({ mcpServers: { folioweave: { command: launch.command, args: launch.args, env } } }, null, 2) + '\n');
    return;
  }
  process.stdout.write(formatCodexTomlBlock(launch, env));
}

async function main() {
  const { client, mode, preferredNode, useWrapper } = parseCliArgs(process.argv.slice(2));
  const nodeInfo = await resolveSupportedNode22Binary({ preferredPath: preferredNode });
  await assertPresentRegularFile(entry, false, 'MCP sunucusu bulunamadı. Önce npm run build:server komutunu kullanın.');
  const workspace = await verifySafeDirectory(process.env.FOLIOWEAVE_DATA_DIR ?? join(homedir(), '.local', 'share', 'folioweave'), true);
  await assertPresentRegularFile(
    join(workspace, 'projects-v1', 'workspace-v1.json'),
    true,
    'Yerel çalışma alanını önce FolioWeave ile açın (veya bun run folioweave-setup -- setup çalıştırın).',
  );
  const env = await buildClientEnv(workspace, mode);
  if (mode === 'proposals') {
    process.stderr.write('Yerel sunucuda öneri modunu ve tarayıcı eşleştirmesini ayrıca etkinleştirin. Anahtarları istemci ayarlarına eklemeyin.\n');
  }
  if (client === 'cli') await writeCliSetup({ nodeInfo, env, mode, workspace, useWrapper });
  else await writeMcpSetup({ client, nodeInfo, env, workspace, useWrapper });
}

function isDirectRun() {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const resolvedArgv = realpathSync(resolve(argv1));
    const resolvedSelf = realpathSync(fileURLToPath(import.meta.url));
    return resolvedArgv === resolvedSelf && basename(resolvedSelf) === 'client-setup.mjs';
  } catch {
    return resolve(argv1) === fileURLToPath(import.meta.url) && basename(fileURLToPath(import.meta.url)) === 'client-setup.mjs';
  }
}

if (isDirectRun()) {
  main().catch((error) => {
    process.stderr.write((error?.code ? 'Çalışma alanını ve dosya izinlerini kontrol edin.' : error?.message ?? 'Setup failed') + '\n');
    process.exitCode = 1;
  });
}
