import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { appendCodexSection, extractCodexFolioweaveSection, removeCodexFolioweaveSections } from './setup-codex-toml.mjs';
export { extractCodexFolioweaveSection, removeCodexFolioweaveSections };
import { constants, existsSync, realpathSync } from 'node:fs';
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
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
  if (!/^\d+\.\d+\.\d+$/.test(cleaned)) return false;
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
  return (dirPath.startsWith('/tmp/') || dirPath.startsWith('/var/')) && canonical === '/private' + dirPath;
}

function assertDirectoryStat(stat, dirPath, privateOnly) {
  if (dirPath === sep || CONTROL_CHAR_PATTERN.test(dirPath)) throw new Error(DIR_PERMISSION_ERROR);
  if (!isSafeDirectoryStat(stat, privateOnly)) throw new Error(DIR_PERMISSION_ERROR);
}

export async function verifySafeDirectory(input, privateOnly) {
  const dirPath = resolve(input);
  const stat = await lstat(dirPath);
  assertDirectoryStat(stat, dirPath, privateOnly);
  const canonical = await realpath(dirPath);
  if (!isPermittedDirectoryAlias(dirPath, canonical)) throw new Error(DIR_PERMISSION_ERROR);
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
  if ([first, second].includes(sep)) return true;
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

function wrapperContents(nodePath, entryPath) {
  return ['#!/bin/sh', `exec ${shellQuote(nodePath)} ${shellQuote(entryPath)} "$@"`, ''].join('\n');
}

async function wrapperMatches(wrapperPath, content) {
  const existing = await lstat(wrapperPath).catch(() => null);
  if (!existing) return false;
  if (!(await verifyRegularFile(wrapperPath, existing, true))) throw new Error('Unsafe MCP wrapper file.');
  if ((existing.mode & 0o777) !== 0o700) return false;
  return (await readFile(wrapperPath, 'utf8')) === content;
}

export async function writeSpaceSafeWrapperScript(wrapperPath, nodePath, entryPath) {
  const resolved = resolve(wrapperPath);
  const parent = dirname(resolved);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const parentStat = await lstat(parent);
  if (!isSafeDirectoryStat(parentStat, true)) throw new Error(DIR_PERMISSION_ERROR);
  const content = wrapperContents(nodePath, entryPath);
  if (await wrapperMatches(resolved, content)) return resolved;
  const tmpPath = `${resolved}.tmp-${randomUUID()}`;
  await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o700, flag: 'wx' });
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
  if (isOverlappingDirectory(inbox, workspace) || isOverlappingDirectory(inbox, root)) throw new Error('Gelen dosya klasörünü veri dizininden ayrı tutun.');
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

async function optionalStat(filePath) {
  return lstat(filePath).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function checkConfigParent(targetPath) {
  let cursor = dirname(targetPath);
  let stat = await optionalStat(cursor);
  while (!stat && cursor !== dirname(cursor)) {
    cursor = dirname(cursor);
    stat = await optionalStat(cursor);
  }
  if (!stat?.isDirectory() || await realpath(cursor) !== cursor) throw new Error('Refusing symlinked config directory.');
}

async function readConfig(targetPath) {
  await checkConfigParent(targetPath);
  const stat = await optionalStat(targetPath);
  if (!stat) return null;
  if (stat.isSymbolicLink()) throw new Error('Refusing symlinked config file.');
  if (!(await verifyRegularFile(targetPath, stat, true))) throw new Error('Expected an owned regular client config.');
  return readFile(targetPath, 'utf8');
}

export async function atomicWriteFileWithBackup(targetPath, nextContent, mode = 0o600, expected = undefined) {
  const current = await readConfig(targetPath);
  if (expected !== undefined && current !== expected) throw new Error('Client config changed. Retry setup.');
  if (current === nextContent) return null;
  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  await checkConfigParent(targetPath);
  const backupPath = current === null ? null : `${targetPath}.bak.${Date.now()}-${randomUUID()}`;
  if (backupPath) await writeFile(backupPath, current, { mode: 0o600, flag: 'wx' });
  await replaceConfig(targetPath, nextContent, mode, current);
  return backupPath;
}

async function replaceConfig(targetPath, nextContent, mode, current) {
  const tmpPath = `${targetPath}.tmp-${randomUUID()}`;
  await writeFile(tmpPath, nextContent, { encoding: 'utf8', mode, flag: 'wx' });
  try {
    if ((await readConfig(targetPath)) !== current) throw new Error('Client config changed. Retry setup.');
    await rename(tmpPath, targetPath);
  } finally {
    await rm(tmpPath, { force: true });
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseClaudeConfig(raw) {
  let root;
  try { root = raw?.trim() ? JSON.parse(raw) : {}; }
  catch { throw new Error('Invalid JSON client configuration.'); }
  if (!isObject(root)) throw new Error('Expected a JSON object.');
  const servers = root.mcpServers;
  if (servers !== undefined && !isObject(servers)) {
    throw new Error('Expected a JSON object for mcpServers.');
  }
  return root;
}

async function saveMerge(configPath, current, next, dryRun) {
  const changed = current !== next;
  const backupPath = !changed || dryRun ? null : await atomicWriteFileWithBackup(configPath, next, 0o600, current);
  return { changed, backupPath };
}

export async function mergeJsonMcpConfig({ configPath, launch, env, dryRun = false }) {
  const existing = await readConfig(configPath);
  const root = parseClaudeConfig(existing);
  const record = { command: launch.command, args: launch.args, env };
  if (isDeepStrictEqual(root.mcpServers?.folioweave, record)) return { changed: false, backupPath: null };
  const mcpServers = { ...root.mcpServers, folioweave: record };
  return saveMerge(configPath, existing, JSON.stringify({ ...root, mcpServers }, null, 2) + '\n', dryRun);
}

export async function mergeCodexTomlConfig({ configPath, launch, env, dryRun = false }) {
  const existing = await readConfig(configPath);
  const cleaned = removeCodexFolioweaveSections(existing ?? '');
  const next = appendCodexSection(cleaned, formatCodexTomlBlock(launch, env), launch, env);
  return saveMerge(configPath, existing, next, dryRun);
}

async function validateMcpLaunchCommand(record, dataDir, expected) {
  const { nodePath, entryPath } = expected;
  if (!nodePath || !entryPath) return false;
  if (!Array.isArray(record.args)) return false;
  if (!await verifyRegularFile(entryPath, await optionalStat(entryPath), false)) return false;
  const wrapper = join(dataDir, 'bin', 'folioweave-mcp');
  if (record.command === wrapper) {
    if (record.args.length) return false;
    return wrapperMatches(wrapper, wrapperContents(nodePath, entryPath));
  }
  const launch = buildMcpLaunchSpec(nodePath, entryPath);
  return record.command === launch.command && isDeepStrictEqual(record.args, launch.args);
}

function parseClientMcpRecord(client, raw) {
  if (client === 'codex') return extractCodexFolioweaveSection(raw);
  const parsed = parseClaudeConfig(raw).mcpServers?.folioweave;
  if (parsed === undefined) return { configured: false };
  if (!isObject(parsed)) throw new Error('Invalid Claude MCP record.');
  return { configured: true, command: parsed.command, args: parsed.args ?? [], env: parsed.env ?? {}, disabled: parsed.disabled };
}

function resolveConfiguredMode(env) {
  if (env.FOLIOWEAVE_AGENT_PROPOSALS === '0') return 'read-only';
  if (['manual', 'auto'].includes(env.FOLIOWEAVE_LOCAL_MODE)) return env.FOLIOWEAVE_LOCAL_MODE;
  if (env.FOLIOWEAVE_LOCAL_MODE !== undefined) throw new Error('Unknown FolioWeave client mode.');
  return env.FOLIOWEAVE_AGENT_PROPOSALS === '1' ? 'manual' : 'read-only';
}

async function validClientInbox(inboxDir, expected, dataDir) {
  if (expected && inboxDir !== expected) return false;
  if (!inboxDir) return true;
  const inbox = await verifySafeDirectory(inboxDir, false).catch(() => null);
  if (!inbox || isOverlappingDirectory(inbox, dataDir)) return false;
  return !isOverlappingDirectory(inbox, root);
}

function clientEnvironment(record) {
  if (record.disabled) throw new Error('FolioWeave is disabled in this client.');
  if (!isObject(record.env)) throw new Error('Invalid client environment.');
  const inbox = record.env.FOLIOWEAVE_INBOX_DIR;
  if (inbox !== undefined && typeof inbox !== 'string') throw new Error('Invalid client inbox setting.');
  return record.env;
}

export async function inspectMcpClientStatus(client, configPath, expectedDataDir, expected = {}) {
  const base = {
    client, configPath, configExists: existsSync(configPath), configured: false,
    dataDirMatches: false, commandValid: false, spaceSafe: true, mode: null,
    inboxDir: null, inboxValid: true, error: null,
  };
  try {
    const raw = await readConfig(configPath);
    if (raw === null) return base;
    const record = parseClientMcpRecord(client, raw);
    if (!record.configured) return base;
    const env = clientEnvironment(record);
    const inboxDir = env.FOLIOWEAVE_INBOX_DIR ?? null;
    const inboxValid = await validClientInbox(inboxDir, expected.inboxDir, expectedDataDir);
    return {
      ...base,
      configured: true,
      dataDirMatches: env.FOLIOWEAVE_DATA_DIR === expectedDataDir,
      commandValid: await validateMcpLaunchCommand(record, expectedDataDir, expected),
      spaceSafe: !/\s/.test(record.command ?? ''),
      mode: resolveConfiguredMode(env),
      inboxDir, inboxValid,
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
        await atomicWriteFileWithBackup(destFile, await readFile(src, 'utf8'), 0o644);
      }
      installed.push(destFile);
    }
  }
  return { installed, targets };
}

async function removeCodexMcpEntry(cfgPath, raw, dryRun) {
  const cleaned = removeCodexFolioweaveSections(raw);
  if (cleaned === raw) return false;
  if (!dryRun) await atomicWriteFileWithBackup(cfgPath, cleaned, 0o600, raw);
  return true;
}

async function removeJsonMcpEntry(cfgPath, raw, dryRun) {
  const parsed = parseClaudeConfig(raw);
  if (!parsed?.mcpServers || !Object.hasOwn(parsed.mcpServers, 'folioweave')) return false;
  delete parsed.mcpServers.folioweave;
  if (!dryRun) await atomicWriteFileWithBackup(cfgPath, `${JSON.stringify(parsed, null, 2)}\n`, 0o600, raw);
  return true;
}

export async function removeFolioWeaveMcpEntry(client, cfgPath, dryRun) {
  const raw = await readConfig(cfgPath);
  if (raw === null) return false;
  return client === 'codex'
    ? removeCodexMcpEntry(cfgPath, raw, dryRun)
    : removeJsonMcpEntry(cfgPath, raw, dryRun);
}

async function removeManagedSkill(dir, skillName, dryRun) {
  const installed = join(dir, 'SKILL.md');
  const content = await readConfig(installed);
  if (content === null) return false;
  const source = join(root, 'skills', skillName, 'SKILL.md');
  if (!existsSync(source) || content !== await readFile(source, 'utf8')) return false;
  if (dryRun) return true;
  await rm(installed);
  await rmdir(dir).catch((error) => {
    if (error.code !== 'ENOTEMPTY') throw error;
  });
  return true;
}

export async function removeManagedSkillDirs(roots, dryRun) {
  const removed = [];
  for (const skillRoot of roots) {
    for (const skillName of MANAGED_SKILL_NAMES) {
      const dir = join(skillRoot, skillName);
      if (await removeManagedSkill(dir, skillName, dryRun)) removed.push(dir);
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
