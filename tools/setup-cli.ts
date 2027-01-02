#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { createMacOSHostInventorySource } from '../packages/native-bridge/src/pilot-preflight.ts';
import { preflightMcpDataDir } from '../src/server/mcp/stdio-preflight.ts';
import { parsePersistedWorkspace } from '../src/server/project-store-contract.ts';
import { resolveLocalExecutionMode } from '../src/server/local-pairing.ts';
import { inspectAuthorityStorage } from '../src/server/execution-authority-files.ts';
import {
  getDefaultDataRoot,
  initializeAutoModeAuthority,
  initializeBoundServerStores,
  resolveDefaultExecutionAuthorityRoot,
  resolveStartupRestoreQuarantine,
} from '../r01/server-startup-helpers.ts';
import { ProjectRepository } from '../src/server/repository.ts';
import {
  acquireProjectWriterLease,
  bindProjectRepository,
  getProjectWriterFenceToken,
  withProjectWriterOperation,
} from '../src/server/writer-authority.ts';
import {
  POPPLER_BINARIES,
  buildClientEnv,
  buildMcpLaunchSpec,
  checkBunInstallation,
  checkPopplerTools,
  inspectInstalledSkills,
  inspectMcpClientStatus,
  installSkillsToClientDirs,
  isOverlappingDirectory,
  isSafeDirectoryStat,
  isSupportedNode22Version,
  mergeCodexTomlConfig,
  mergeJsonMcpConfig,
  removeFolioWeaveMcpEntry,
  removeManagedSkillDirs,
  resolveSupportedNode22Binary,
  verifySafeDirectory,
  writeSpaceSafeWrapperScript,
} from './client-setup.mjs';

export type SetupCommand = 'setup' | 'doctor' | 'uninstall' | 'help';
export type ClientTarget = 'claude-desktop' | 'claude-code' | 'codex';
export type ClientSelection = ClientTarget | 'all' | 'detected' | 'none';
export type SetupLocalMode = 'auto' | 'manual' | 'read-only';

export interface SetupCliOptions {
  command: SetupCommand;
  json: boolean;
  dryRun: boolean;
  fix: boolean;
  withSample: boolean;
  skipBuild: boolean;
  installSkills: boolean;
  removeMcp: boolean;
  removeSkills: boolean;
  purgeWorkspace: boolean;
  confirmDeleteWorkspace: boolean;
  mode: SetupLocalMode;
  modeExplicit?: boolean;
  clients: ClientSelection[];
  dataDir?: string;
  inboxDir?: string;
  preferredNode?: string;
  homeDir?: string;
  repoRoot?: string;
  claudeDesktopConfigPath?: string;
  claudeCodeConfigPath?: string;
  codexConfigPath?: string;
  skillsTargets?: string[];
  applicationRoots?: string[];
  popplerSearchDirs?: string[];
}

export interface InDesignInstallationInfo {
  name: string;
  bundlePath: string;
  version: string | null;
  meetsMinimum: boolean;
}

export interface DoctorIssue {
  id: string;
  severity: 'error' | 'warn';
  message: string;
  fixable: boolean;
  remediation: string;
}

export interface McpClientStatus {
  client: ClientTarget;
  configPath: string;
  configExists: boolean;
  configured: boolean;
  dataDirMatches: boolean;
  commandValid: boolean;
  spaceSafe: boolean;
  mode: SetupLocalMode | null;
  inboxDir: string | null;
  inboxValid: boolean;
  error: string | null;
}

export interface DoctorReport {
  ok: boolean;
  repoRoot: string;
  platform: string;
  architecture: string;
  dataDir: string;
  inboxDir: string | null;
  node: {
    ok: boolean;
    requiredRange: string;
    currentExecPath: string;
    currentVersion: string;
    currentSupported: boolean;
    currentContainsSpaces: boolean;
    resolvedNode22Path: string | null;
    resolvedNode22Version: string | null;
    resolvedContainsSpaces: boolean;
    installHint: string;
  };
  bun: {
    ok: boolean;
    requiredVersion: string;
    path: string | null;
    version: string | null;
    matchesPin: boolean;
    installHint: string;
  };
  poppler: {
    ok: boolean;
    tools: Record<string, { present: boolean; path: string | null }>;
    missing: string[];
    installHint: string;
  };
  indesign: {
    platformSupported: boolean;
    ok: boolean;
    count: number;
    selectedDefault: InDesignInstallationInfo | null;
    installations: InDesignInstallationInfo[];
    note: string;
  };
  runtimeBuild: {
    ok: boolean;
    missingArtifacts: string[];
    buildCommand: string;
  };
  workspace: {
    ok: boolean;
    exists: boolean;
    permissionsOk: boolean;
    manifestExists: boolean;
    authorityExists: boolean;
    approvalKeyExists: boolean;
    sampleProjectCount: number;
    realProjectCount: number;
    inboxValid: boolean;
    error: string | null;
  };
  mcpClients: McpClientStatus[];
  skills: {
    available: string[];
    installedClaude: string[];
    installedCodex: string[];
  };
  issues: DoctorIssue[];
  secondMacBoundary: string[];
}

const DEFAULT_REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REQUIRED_BUILD_ARTIFACTS = [
  'dist/index.html',
  'dist-server/folioweave.js',
  'dist-server/server.js',
  'dist-server/setup-cli.js',
  'dist-server/mcp-stdio.js',
  'dist-server/local-backup.js',
  'dist-server/provision-execution-authority.js',
  'dist-server/run-coordinated-recovery.js',
  'dist-server/init-native-approval-key.js',
] as const;

const SECOND_MAC_BOUNDARY = [
  'First-time macOS Privacy & Security / Automation permission prompt for Adobe InDesign on a fresh Mac',
  'Active Adobe Creative Cloud sign-in and license verification on the target Mac',
  'Target Mac local font library and Homebrew/Xcode Command Line Tools bootstrap',
];

const CLIENT_SET = new Set(['claude-desktop', 'claude-code', 'codex', 'all', 'detected', 'none']);
const COMMAND_SET = new Set(['setup', 'doctor', 'uninstall', 'help']);
const MODE_SET = new Set(['auto', 'manual', 'read-only']);

const BOOLEAN_FLAG_HANDLERS: Record<string, (opts: SetupCliOptions) => void> = {
  '-h': (o) => { o.command = 'help'; },
  '--help': (o) => { o.command = 'help'; },
  '--json': (o) => { o.json = true; },
  '--dry-run': (o) => { o.dryRun = true; },
  '--fix': (o) => { o.fix = true; },
  '--with-sample': (o) => { o.withSample = true; },
  '--skip-build': (o) => { o.skipBuild = true; },
  '--install-skills': (o) => { o.installSkills = true; },
  '--remove-mcp': (o) => { o.removeMcp = true; },
  '--remove-skills': (o) => { o.removeSkills = true; },
  '--purge-workspace': (o) => { o.purgeWorkspace = true; },
  '--confirm-delete-workspace': (o) => { o.confirmDeleteWorkspace = true; },
};

const VALUE_FLAG_HANDLERS: Record<string, (opts: SetupCliOptions, val: string) => void> = {
  '--data-dir': (o, v) => { o.dataDir = v; },
  '--inbox': (o, v) => { o.inboxDir = v; },
  '--node': (o, v) => { o.preferredNode = v; },
  '--home': (o, v) => { o.homeDir = v; },
  '--claude-desktop-config': (o, v) => { o.claudeDesktopConfigPath = v; },
  '--claude-code-config': (o, v) => { o.claudeCodeConfigPath = v; },
  '--codex-config': (o, v) => { o.codexConfigPath = v; },
  '--mode': (o, v) => {
    if (!MODE_SET.has(v)) throw new Error(`Unsupported --mode "${v}". Use auto, manual, or read-only.`);
    o.mode = v as SetupLocalMode;
    o.modeExplicit = true;
  },
  '--client': (o, v) => {
    const items = v.split(',').map((item) => item.trim()).filter(Boolean);
    if (!items.length || items.some((item) => !CLIENT_SET.has(item))) {
      throw new Error(`Unsupported --client value: ${v}`);
    }
    o.clients.push(...(items as ClientSelection[]));
  },
};

function createDefaultOptions(): SetupCliOptions {
  return {
    command: 'setup',
    json: false,
    dryRun: false,
    fix: false,
    withSample: false,
    skipBuild: false,
    installSkills: false,
    removeMcp: false,
    removeSkills: false,
    purgeWorkspace: false,
    confirmDeleteWorkspace: false,
    mode: 'auto',
    clients: [],
  };
}

function consumeFlagToken(opts: SetupCliOptions, argv: string[], index: number): number {
  const arg = argv[index]!;
  const boolHandler = BOOLEAN_FLAG_HANDLERS[arg];
  if (boolHandler) {
    boolHandler(opts);
    return index;
  }
  const valHandler = VALUE_FLAG_HANDLERS[arg];
  if (!valHandler) throw new Error(`Unknown option: ${arg}`);
  const val = argv[index + 1];
  if (!val || val.startsWith('--')) throw new Error(`Missing value for ${arg}`);
  valHandler(opts, val);
  return index + 1;
}

export function parseSetupArgs(argv: string[]): SetupCliOptions {
  const opts = createDefaultOptions();
  let positionalDone = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith('-') && !positionalDone) {
      positionalDone = true;
      if (!COMMAND_SET.has(arg)) throw new Error(`Unknown command "${arg}".`);
      opts.command = arg as SetupCommand;
      continue;
    }
    i = consumeFlagToken(opts, argv, i);
  }
  return opts;
}

function resolveCanonicalTargetPath(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  if (process.platform === 'darwin' && /^\/(?:tmp|var)\//.test(resolved)) return '/private' + resolved;
  return resolved;
}

function setupPaths(opts: SetupCliOptions) {
  const repoRoot = resolveCanonicalTargetPath(opts.repoRoot ?? DEFAULT_REPO_ROOT);
  const homeDir = resolveCanonicalTargetPath(opts.homeDir ?? os.homedir());
  // --home is an isolated installation, including when the calling shell has a live workspace.
  const defaultData = opts.homeDir ? path.join(homeDir, '.local', 'share', 'folioweave') : getDefaultDataRoot();
  const dataDir = resolveCanonicalTargetPath(opts.dataDir ?? defaultData);
  const rawInbox = opts.inboxDir ?? (opts.homeDir ? undefined : process.env.FOLIOWEAVE_INBOX_DIR);
  const inboxDir = rawInbox ? resolveCanonicalTargetPath(rawInbox) : undefined;
  return { repoRoot, homeDir, dataDir, inboxDir };
}

function overlapsRepository(dir: string, repoRoot: string): boolean {
  return isOverlappingDirectory(dir, repoRoot) || isOverlappingDirectory(dir, DEFAULT_REPO_ROOT);
}

function assertNoSymlinks(directory: string): void {
  let cursor = directory;
  while (cursor !== path.dirname(cursor)) {
    if (lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Unsafe directory symlink.');
    cursor = path.dirname(cursor);
  }
}

function assertWorkspaceLocation(dataDir: string, homeDir: string, repoRoot: string): void {
  const coversHome = dataDir === homeDir || homeDir.startsWith(dataDir + path.sep);
  if (dataDir === path.parse(dataDir).root) throw new Error('Select a dedicated workspace directory.');
  if (coversHome || overlapsRepository(dataDir, repoRoot)) {
    throw new Error('Use a dedicated workspace outside the repository and separate from your home directory.');
  }
  assertNoSymlinks(dataDir);
}

async function checkInbox(dataDir: string, repoRoot: string, inboxDir?: string, mayCreate = false): Promise<void> {
  if (!inboxDir) return;
  if (isOverlappingDirectory(inboxDir, dataDir) || overlapsRepository(inboxDir, repoRoot)) {
    throw new Error('Keep the inbox outside the workspace and repository.');
  }
  assertNoSymlinks(inboxDir);
  if (mayCreate && !existsSync(inboxDir)) return;
  await verifySafeDirectory(inboxDir, false);
}

function readPinFile(repoRoot: string, filename: string, fallback: string): string {
  try {
    return readFileSync(path.join(repoRoot, filename), 'utf8').trim() || fallback;
  } catch {
    return fallback;
  }
}

function compareVersionDesc(left: string | null, right: string | null): number {
  if (!left || !right) return left ? -1 : right ? 1 : 0;
  const a = left.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const b = right.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function meetsInDesignMinimum(version: string | null): boolean {
  if (!version) return false;
  const [major = 0, minor = 0] = version.split('.').map((n) => Number.parseInt(n, 10) || 0);
  if (major > 18) return true;
  return major === 18 && minor >= 5;
}

async function readInDesignBundleInfo(
  source: ReturnType<typeof createMacOSHostInventorySource>,
  bundlePath: string,
): Promise<InDesignInstallationInfo> {
  const meta = await source.readBundleMetadata(bundlePath).catch(() => undefined);
  const version = meta?.version ?? null;
  return {
    name: path.basename(bundlePath, '.app'),
    bundlePath,
    version,
    meetsMinimum: meetsInDesignMinimum(version),
  };
}

async function discoverInDesignInstallations(
  homeDir: string,
  applicationRoots?: string[],
): Promise<DoctorReport['indesign']> {
  if (process.platform !== 'darwin') {
    return { platformSupported: false, ok: false, count: 0, selectedDefault: null, installations: [], note: 'Adobe InDesign native AppleScript/UXP bridge requires macOS.' };
  }
  const roots = applicationRoots ?? ['/Applications', path.join(homeDir, 'Applications')];
  const source = createMacOSHostInventorySource({ applicationRoots: roots });
  const candidates = await source.candidates().catch(() => null);
  if (!candidates) {
    return { platformSupported: true, ok: false, count: 0, selectedDefault: null, installations: [], note: 'Could not read /Applications inventory completely.' };
  }
  const installations = await Promise.all(candidates.map((bundlePath) => readInDesignBundleInfo(source, bundlePath)));
  installations.sort((a, b) => compareVersionDesc(a.version, b.version));
  const selectedDefault = installations.find((i) => i.meetsMinimum) ?? null;
  const note = installations.length === 0
    ? 'No Adobe InDesign installation detected under /Applications. Install Adobe InDesign 2026+ for native composition.'
    : selectedDefault ? `${installations.length} Adobe InDesign installation(s) detected; newest eligible version selected by default.`
      : 'No detected Adobe InDesign installation meets the minimum version (18.5.0).';
  return { platformSupported: true, ok: installations.some((i) => i.meetsMinimum), count: installations.length, selectedDefault, installations, note };
}

function checkRuntimeBuild(repoRoot: string): DoctorReport['runtimeBuild'] {
  const missingArtifacts = REQUIRED_BUILD_ARTIFACTS.filter((rel) => !lstatSync(path.join(repoRoot, rel), { throwIfNoEntry: false })?.isFile());
  return { ok: missingArtifacts.length === 0, missingArtifacts, buildCommand: 'npm run build' };
}

function readWorkspaceProjects(dataDir: string) {
  const { projectsRoot } = preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: dataDir } });
  return parsePersistedWorkspace(readFileSync(path.join(projectsRoot, 'workspace-v1.json'))).projects;
}

function inspectWorkspaceLocation(paths: ReturnType<typeof setupPaths>, state: DoctorReport['workspace']) {
  const { dataDir, repoRoot, homeDir } = paths;
  assertWorkspaceLocation(dataDir, homeDir, repoRoot);
  const stat = lstatSync(dataDir, { throwIfNoEntry: false });
  state.exists = Boolean(stat);
  if (!stat) throw new Error('Workspace directory does not exist yet.');
  state.permissionsOk = isSafeDirectoryStat(stat, true) && (stat.mode & 0o700) === 0o700;
  if (!state.permissionsOk) throw new Error('Workspace requires an owned non-symlink directory with 0700 permissions.');
  state.manifestExists = existsSync(path.join(dataDir, 'projects-v1', 'workspace-v1.json'));
  if (!state.manifestExists) throw new Error('Workspace manifest (projects-v1/workspace-v1.json) is not initialized.');
}

async function inspectWorkspaceHealth(paths: ReturnType<typeof setupPaths>): Promise<DoctorReport['workspace']> {
  const { dataDir, inboxDir, repoRoot } = paths;
  const inboxValid = await checkInbox(dataDir, repoRoot, inboxDir).then(() => true, () => false);
  const state: DoctorReport['workspace'] = {
    ok: false, exists: false, permissionsOk: false, manifestExists: false, authorityExists: false,
    approvalKeyExists: false, sampleProjectCount: 0, realProjectCount: 0, inboxValid, error: null,
  };
  try {
    inspectWorkspaceLocation(paths, state);
    const projects = readWorkspaceProjects(dataDir);
    state.sampleProjectCount = projects.filter((p) => p.isSampleData).length;
    state.realProjectCount = projects.length - state.sampleProjectCount;
    state.authorityExists = inspectAuthorityStorage(path.join(dataDir, 'execution-authority-v1')) === 'present';
    state.approvalKeyExists = existsSync(path.join(dataDir, 'native-approval-hmac.key'));
    if (!inboxValid) throw new Error('Use an owned inbox outside the workspace and repository.');
    state.ok = true;
  } catch (error) {
    state.error = error instanceof Error ? error.message : 'Could not inspect workspace.';
  }
  return state;
}

export function resolveClientConfigPaths(opts: SetupCliOptions, homeDir: string): Record<ClientTarget, string> {
  return {
    'claude-desktop': path.resolve(opts.claudeDesktopConfigPath ?? path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')),
    'claude-code': path.resolve(opts.claudeCodeConfigPath ?? path.join(homeDir, '.claude.json')),
    codex: path.resolve(opts.codexConfigPath ?? path.join(homeDir, '.codex', 'config.toml')),
  };
}

function mcpIssueKind(client: McpClientStatus, requested: boolean) {
  if (client.error) return 'invalid';
  if (!client.configured) return requested ? 'missing' : null;
  const checks = [client.commandValid, client.dataDirMatches, client.spaceSafe, client.inboxValid];
  return checks.every(Boolean) ? null : 'stale';
}

function collectMcpIssues(clients: McpClientStatus[], targets: ClientTarget[]): DoctorIssue[] {
  const issues: DoctorIssue[] = [];
  for (const client of clients) {
    const status = mcpIssueKind(client, targets.includes(client.client));
    if (!status) continue;
    issues.push({
      id: `mcp-${client.client}-${status}`, severity: 'error',
      message: `MCP config for ${client.client} is ${status}. ${client.error ?? ''}`.trim(),
      fixable: !client.error,
      remediation: client.error ? 'Review client settings before retrying.'
        : `Run \`bun run folioweave-setup -- setup --client ${client.client}\`.`,
    });
  }
  return issues;
}

function workspaceIssue(workspace: DoctorReport['workspace']): DoctorIssue {
  const damaged = workspace.permissionsOk && workspace.manifestExists;
  const fixable = workspace.inboxValid && !damaged;
  return {
    id: fixable ? 'workspace-uninitialized' : 'workspace-invalid',
    severity: 'error', message: workspace.error ?? 'Workspace is not initialized.', fixable,
    remediation: fixable ? 'Run `bun run folioweave-setup -- doctor --fix`.'
      : 'Check the workspace and inbox paths. Restore damaged data to a fresh directory from a verified backup.',
  };
}

function collectDoctorIssues(report: Omit<DoctorReport, 'ok' | 'issues' | 'secondMacBoundary'>, targets: ClientTarget[]): DoctorIssue[] {
  const checks: Array<[boolean, DoctorIssue]> = [
    [!report.node.ok, { id: 'node-22-missing', severity: 'error', message: `Compatible Node 22 (${report.node.requiredRange}) not found.`, fixable: false, remediation: report.node.installHint }],
    [!report.bun.ok, { id: 'bun-version-mismatch', severity: 'error', message: `Bun ${report.bun.requiredVersion} is required.`, fixable: false, remediation: report.bun.installHint }],
    [!report.poppler.ok, { id: 'poppler-missing', severity: 'error', message: `Missing Poppler PDF CLI tools: ${report.poppler.missing.join(', ')}.`, fixable: false, remediation: report.poppler.installHint }],
    [report.indesign.platformSupported && !report.indesign.ok, { id: 'indesign-not-detected', severity: 'warn', message: report.indesign.note, fixable: false, remediation: 'Install Adobe InDesign 2026+ in /Applications.' }],
    [!report.runtimeBuild.ok, { id: 'runtime-build-missing', severity: 'error', message: `Missing build artifacts: ${report.runtimeBuild.missingArtifacts.join(', ')}.`, fixable: true, remediation: 'Run `bun run folioweave-setup -- doctor --fix`.' }],
    [!report.workspace.ok, workspaceIssue(report.workspace)],
  ];
  return [...checks.filter(([failed]) => failed).map(([, issue]) => issue), ...collectMcpIssues(report.mcpClients, targets)];
}

export async function runDoctor(opts: SetupCliOptions): Promise<DoctorReport> {
  const paths = setupPaths(opts);
  const { repoRoot, homeDir, dataDir, inboxDir } = paths;
  const requiredNodePin = readPinFile(repoRoot, '.node-version', '22.23.3');
  const requiredBunPin = readPinFile(repoRoot, '.bun-version', '1.4.0');

  const resolvedNode = await resolveSupportedNode22Binary({ preferredPath: opts.preferredNode, homeDir }).catch(() => null);
  const [bun, poppler, indesign, workspace] = await Promise.all([
    checkBunInstallation(requiredBunPin, homeDir),
    checkPopplerTools(opts.popplerSearchDirs),
    discoverInDesignInstallations(homeDir, opts.applicationRoots),
    inspectWorkspaceHealth(paths),
  ]);

  const clientPaths = resolveClientConfigPaths(opts, homeDir);
  const mcpClients = await Promise.all(
    (['claude-desktop', 'claude-code', 'codex'] as const).map((c) => inspectMcpClientStatus(c, clientPaths[c], dataDir, {
      nodePath: resolvedNode?.nodePath, entryPath: path.join(repoRoot, 'dist-server', 'mcp-stdio.js'), inboxDir,
    })),
  );
  const partial = {
    repoRoot,
    platform: process.platform,
    architecture: process.arch,
    dataDir,
    inboxDir: inboxDir ?? null,
    node: {
      ok: Boolean(resolvedNode),
      requiredRange: `>=${requiredNodePin} <23`,
      currentExecPath: process.execPath,
      currentVersion: process.versions.node,
      currentSupported: isSupportedNode22Version(process.versions.node),
      currentContainsSpaces: /\s/.test(process.execPath),
      resolvedNode22Path: resolvedNode?.nodePath ?? null,
      resolvedNode22Version: resolvedNode?.version ?? null,
      resolvedContainsSpaces: resolvedNode?.containsSpaces ?? false,
      installHint: `brew install node@22  # or nvm install ${requiredNodePin}`,
    },
    bun,
    poppler,
    indesign,
    runtimeBuild: checkRuntimeBuild(repoRoot),
    workspace,
    mcpClients: mcpClients as McpClientStatus[],
    skills: inspectInstalledSkills(repoRoot, homeDir, opts.skillsTargets),
  };

  const issues = collectDoctorIssues(partial, resolveTargetClients(opts.clients, clientPaths));
  return { ...partial, ok: !issues.some((i) => i.severity === 'error'), issues, secondMacBoundary: SECOND_MAC_BOUNDARY };
}

function buildRuntimeBuildIfNeeded(repoRoot: string, node22Path: string, dryRun: boolean) {
  if (checkRuntimeBuild(repoRoot).missingArtifacts.length === 0) return { built: false, reason: 'already-built' };
  if (dryRun) return { built: false, reason: 'dry-run' };
  const nodeBinDir = path.dirname(node22Path);
  const npmBin = path.join(nodeBinDir, 'npm');
  execFileSync(existsSync(npmBin) ? npmBin : 'npm', ['run', 'build'], {
    cwd: repoRoot,
    env: { ...process.env, PATH: `${nodeBinDir}:${process.env.PATH ?? '/usr/bin:/bin'}` },
    stdio: 'pipe',
    shell: false,
    timeout: 180_000,
  });
  return { built: true, reason: 'built-missing-artifacts' };
}

async function ensurePrivateDirectory(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  const st = await lstat(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`Unsafe workspace directory: ${dirPath}`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`Unowned workspace directory: ${dirPath}`);
  if ((st.mode & 0o777) !== 0o700) await chmod(dirPath, 0o700);
}

async function seedSampleProjectIfMissing(repository: ProjectRepository): Promise<string> {
  const existing = repository.listProjects().find((p) => p.isSampleData);
  if (existing) return existing.projectId;
  const created = repository.createProject({ name: 'Mizan & Bellek — Örnek Başlangıç Projesi', publicationTitle: 'Mizan & Bellek (Synthetic Sample)', issnOrCode: 'SAMPLE-001' });
  await repository.ingestBuffer(created.projectId, 'sample_issue_template.idml', await buildSyntheticIdmlBuffer('two-stories-with-orphan'), true);
  await repository.ingestBuffer(created.projectId, 'sample_article_01.docx', await buildSyntheticDocxBuffer('simple-article'), true);
  return created.projectId;
}

async function seedSampleInboxIfPresent(inboxDir: string): Promise<string[]> {
  const seeded: string[] = [];
  await mkdir(inboxDir, { recursive: true, mode: 0o700 });
  await verifySafeDirectory(inboxDir, false);
  const samples = [
    { name: 'sample_reference_layout.idml', bytes: () => buildSyntheticIdmlBuffer('threaded-story') },
    { name: 'sample_editorial_article.docx', bytes: () => buildSyntheticDocxBuffer('complex-article') },
  ];
  for (const sample of samples) {
    const target = path.join(inboxDir, sample.name);
    try {
      await writeFile(target, await sample.bytes(), { mode: 0o600, flag: 'wx' });
      seeded.push(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  return seeded;
}

// Any new non-HTTP writer entrypoint must invoke resolveStartupRestoreQuarantine({ dataRoot, readOnly: false })
// before changing directory permissions, acquiring a writer lease, or mutating stores.
export async function initializeWorkspaceOnDisk(params: { dataDir: string; mode: SetupLocalMode; withSample: boolean; inboxDir?: string }) {
  const { restoreQuarantine, executionAuthorityRoot } = resolveStartupRestoreQuarantine({
    dataRoot: params.dataDir,
    readOnly: false,
  });
  await ensurePrivateDirectory(params.dataDir);
  preflightMcpDataDir({ env: { FOLIOWEAVE_DATA_DIR: params.dataDir } });
  const lease = await acquireProjectWriterLease(params.dataDir, { createRoot: true, adjustRootPermissions: true });
  try {
    const repository = new ProjectRepository(path.join(params.dataDir, 'projects-v1'));
    bindProjectRepository(lease, repository);
    let approvalKeyConfigured = false;
    let sampleProjectId: string | null = null;

    await withProjectWriterOperation(repository, async () => {
      await repository.ensureInitialized();
      const writerFenceToken = getProjectWriterFenceToken(repository);
      approvalKeyConfigured = Boolean(await initializeAutoModeAuthority({
        dataRoot: params.dataDir,
        executionAuthorityRoot,
        explicitAuthorityRoot: false,
        automaticLocal: params.mode === 'auto',
        readOnly: false,
        restoreQuarantine,
        repository,
        writerFenceToken,
      }));
      await initializeBoundServerStores({ dataRoot: params.dataDir, readOnly: false, writerFenceToken, repository });
      sampleProjectId = params.withSample
        ? await seedSampleProjectIfMissing(repository)
        : (repository.listProjects().find((p) => p.isSampleData)?.projectId ?? null);
    });

    const canSeedInbox = params.withSample && Boolean(params.inboxDir)
      && !isOverlappingDirectory(path.resolve(params.inboxDir!), params.dataDir);
    const seededInboxFiles = canSeedInbox ? await seedSampleInboxIfPresent(path.resolve(params.inboxDir!)) : [];
    return { dataDir: params.dataDir, executionAuthorityRoot, approvalKeyConfigured, sampleProjectId, seededInboxFiles };
  } finally {
    await lease.release();
  }
}

function isDetectedClientPath(client: ClientTarget, configPath: string): boolean {
  if (existsSync(configPath)) return true;
  const parent = path.dirname(configPath);
  return existsSync(client === 'claude-code' ? path.join(parent, '.claude') : parent);
}

function resolveTargetClients(selections: ClientSelection[], configPaths: Record<ClientTarget, string>): ClientTarget[] {
  if (selections.length === 0 || selections.includes('none')) return [];
  if (selections.includes('all')) return ['claude-desktop', 'claude-code', 'codex'];
  const allClients: ClientTarget[] = ['claude-desktop', 'claude-code', 'codex'];
  const targets = new Set<ClientTarget>();
  for (const item of selections) {
    if (item === 'detected') {
      allClients.filter((c) => isDetectedClientPath(c, configPaths[c])).forEach((c) => targets.add(c));
    } else if (item !== 'none' && item !== 'all') {
      targets.add(item);
    }
  }
  return [...targets];
}

function requestedMode(opts: SetupCliOptions): boolean {
  return Boolean(opts.modeExplicit) || opts.mode !== 'auto';
}

function installationMode(opts: SetupCliOptions, clients: McpClientStatus[], repair: boolean): SetupLocalMode {
  if (!repair && requestedMode(opts)) return opts.mode;
  const previous = clients.filter((client) => client.dataDirMatches).map((client) => client.mode);
  if (previous.length && !previous.includes('auto')) {
    return previous.includes('manual') ? 'manual' : 'read-only';
  }
  if (requestedMode(opts) || opts.homeDir) return opts.mode;
  return resolveLocalExecutionMode().mode;
}

function selectedClients(opts: SetupCliOptions, before: DoctorReport, repair: boolean) {
  const paths = resolveClientConfigPaths(opts, setupPaths(opts).homeDir);
  const requested = resolveTargetClients(opts.clients, paths);
  if (!repair) return requested;
  return before.mcpClients.filter((status) => {
    if (opts.clients.length && !requested.includes(status.client)) return false;
    const foreignWorkspace = status.configured && !status.dataDirMatches;
    if (foreignWorkspace && !opts.dataDir) return false;
    return before.issues.some((issue) => issue.fixable && issue.id.startsWith(`mcp-${status.client}-`));
  }).map((c) => c.client);
}

async function plannedClientEnv(
  before: DoctorReport, current: McpClientStatus, mode: SetupLocalMode, withSample: boolean,
) {
  const inbox = before.inboxDir ?? (current.dataDirMatches ? current.inboxDir : null);
  const sampleInbox = withSample && inbox === before.inboxDir;
  if (!inbox) return buildClientEnv(before.dataDir, mode, '');
  if (sampleInbox && !existsSync(inbox)) {
    const env = await buildClientEnv(before.dataDir, mode, '');
    env.FOLIOWEAVE_INBOX_DIR = inbox;
    return env;
  }
  return buildClientEnv(before.dataDir, mode, inbox);
}

interface ClientPlan {
  client: ClientTarget;
  configPath: string;
  mode: SetupLocalMode;
  env: Record<string, string>;
}

async function prepareClientPlans(opts: SetupCliOptions, before: DoctorReport, mode: SetupLocalMode, repair: boolean) {
  const targets = selectedClients(opts, before, repair);
  const plans: ClientPlan[] = [];
  const preserveMode = repair || !requestedMode(opts);
  for (const client of targets) {
    const current = before.mcpClients.find((item) => item.client === client)!;
    if (current.error) throw new Error(current.error);
    if (plans.some((p) => p.configPath === current.configPath)) throw new Error('Clients require distinct config files.');
    const clientMode = preserveMode ? current.mode ?? mode : mode;
    const env = await plannedClientEnv(before, current, clientMode, opts.withSample);
    plans.push({ client, configPath: current.configPath, mode: clientMode, env });
  }
  return plans;
}

async function configureClients(
  plans: ClientPlan[], before: DoctorReport, nodePath: string, dryRun: boolean,
) {
  if (!plans.length) return [];
  const entry = path.join(before.repoRoot, 'dist-server', 'mcp-stdio.js');
  const needsWrapper = /\s/.test(nodePath + entry) && !/\s/.test(before.dataDir);
  const wrapperPath = needsWrapper ? path.join(before.dataDir, 'bin', 'folioweave-mcp') : undefined;
  if (wrapperPath && !dryRun) await writeSpaceSafeWrapperScript(wrapperPath, nodePath, entry);
  const launch = buildMcpLaunchSpec(nodePath, entry, { wrapperPath });
  const configured = [];
  for (const { client, configPath, env, mode } of plans) {
    const merge = client === 'codex' ? mergeCodexTomlConfig : mergeJsonMcpConfig;
    const outcome = await merge({ configPath, launch, env, dryRun });
    configured.push({ client, configPath, mode, ...outcome, command: launch.command });
  }
  return configured;
}

function needsWorkspaceInitialization(opts: SetupCliOptions, before: DoctorReport, repair: boolean): boolean {
  if (opts.dryRun) return false;
  if (!repair) return true;
  return before.issues.some((issue) => issue.id === 'workspace-uninitialized');
}

async function setupPreflight(opts: SetupCliOptions) {
  const { repoRoot, homeDir, dataDir, inboxDir } = setupPaths(opts);
  assertWorkspaceLocation(dataDir, homeDir, repoRoot);
  const sampleInbox = opts.withSample && Boolean(opts.inboxDir);
  await checkInbox(dataDir, repoRoot, inboxDir, sampleInbox);
  const before = await runDoctor(opts);
  const workspace = before.workspace;
  if (workspace.manifestExists && !workspace.ok) {
    if (workspace.inboxValid || !sampleInbox) throw new Error(workspace.error ?? 'Invalid workspace.');
    readWorkspaceProjects(dataDir);
  }
  return before;
}

async function applySetup(opts: SetupCliOptions, repair: boolean) {
  const { repoRoot, homeDir, dataDir, inboxDir } = setupPaths(opts);
  const before = await setupPreflight(opts);
  const nodePath = before.node.resolvedNode22Path;
  if (!nodePath) throw new Error(`Node >=22.23.3 <23 is required. ${before.node.installHint}`);
  const mode = installationMode(opts, before.mcpClients, repair);
  const plans = await prepareClientPlans(opts, before, mode, repair);
  // Verify all selected merges before the first workspace, wrapper or client write.
  const preview = await configureClients(plans, before, nodePath, true);
  const build = opts.skipBuild ? { built: false, reason: 'skipped' } : buildRuntimeBuildIfNeeded(repoRoot, nodePath, opts.dryRun);
  const initialize = needsWorkspaceInitialization(opts, before, repair);
  const workspace = initialize
    ? await initializeWorkspaceOnDisk({ dataDir, mode, withSample: opts.withSample, inboxDir: opts.inboxDir ? inboxDir : undefined })
    : { dataDir, executionAuthorityRoot: resolveDefaultExecutionAuthorityRoot(dataDir), approvalKeyConfigured: false, sampleProjectId: null, seededInboxFiles: [] };
  const configuredClients = opts.dryRun ? preview : await configureClients(plans, before, nodePath, false);
  const skills = opts.installSkills
    ? await installSkillsToClientDirs({ repoRoot, homeDir, skillsTargets: selectedSkillRoots(opts, homeDir), dryRun: opts.dryRun })
    : { installed: [], targets: [] };
  const doctor = opts.dryRun ? before : await runDoctor(opts);
  const node22 = { nodePath, version: before.node.resolvedNode22Version, containsSpaces: before.node.resolvedContainsSpaces };
  return { ok: doctor.ok, dryRun: opts.dryRun, mode, node22, build, workspace, configuredClients, skills, doctor, before, initialize };
}

export async function runSetup(opts: SetupCliOptions): Promise<Record<string, unknown>> {
  const { before, initialize, ...result } = await applySetup(opts, false);
  return { command: 'setup', ...result };
}

export async function runDoctorFix(opts: SetupCliOptions): Promise<Record<string, unknown>> {
  const result = await applySetup(opts, true);
  const actions: string[] = [];
  if (result.build.built) actions.push('built-runtime-artifacts');
  if (result.initialize) actions.push('repaired-workspace');
  if (result.configuredClients.length && !opts.dryRun) {
    actions.push(`repaired-mcp:${result.configuredClients.map((c) => c.client).join(',')}`);
  }
  if (opts.installSkills && !opts.dryRun) actions.push('installed-skills');
  return { ok: result.ok, command: 'doctor --fix', actions, beforeOk: result.before.ok, doctor: result.doctor };
}

function selectedSkillRoots(opts: SetupCliOptions, homeDir: string): string[] {
  if (opts.skillsTargets) return opts.skillsTargets;
  const clients = resolveTargetClients(opts.clients.length ? opts.clients : ['all'], resolveClientConfigPaths(opts, homeDir));
  const roots: string[] = [];
  if (clients.some((client) => client.startsWith('claude-'))) roots.push(path.join(homeDir, '.claude', 'skills'));
  if (clients.includes('codex')) roots.push(path.join(homeDir, '.codex', 'skills'));
  return roots;
}

async function removeSelectedMcpEntries(opts: SetupCliOptions, homeDir: string): Promise<string[]> {
  const configPaths = resolveClientConfigPaths(opts, homeDir);
  const clients = resolveTargetClients(opts.clients.length ? opts.clients : ['all'], configPaths);
  const dryRun = opts.dryRun;
  const removed: string[] = [];
  for (const client of clients) {
    if (await removeFolioWeaveMcpEntry(client, configPaths[client], dryRun)) {
      removed.push(configPaths[client]);
    }
  }
  return removed;
}

async function purgeWorkspaceIfConfirmed(opts: SetupCliOptions, dataDir: string): Promise<boolean> {
  if (!opts.purgeWorkspace) return false;
  if (!existsSync(dataDir) || opts.dryRun) return false;
  await rm(dataDir, { recursive: true, force: true });
  return true;
}

function checkPurge(opts: SetupCliOptions): void {
  if (!opts.purgeWorkspace) return;
  if (!opts.confirmDeleteWorkspace) throw new Error('Refusing to purge workspace without --confirm-delete-workspace.');
  const { homeDir, dataDir, repoRoot } = setupPaths(opts);
  assertWorkspaceLocation(dataDir, homeDir, repoRoot);
  if (existsSync(dataDir)) readWorkspaceProjects(dataDir);
}

export async function runUninstall(opts: SetupCliOptions): Promise<Record<string, unknown>> {
  checkPurge(opts);
  const { homeDir, dataDir } = setupPaths(opts);
  const defaultRemove = !opts.removeMcp && !opts.removeSkills && !opts.purgeWorkspace;
  const removedMcp = (opts.removeMcp || defaultRemove)
    ? await removeSelectedMcpEntries(opts, homeDir)
    : [];
  const skillRoots = selectedSkillRoots(opts, homeDir);
  const removedSkills = (opts.removeSkills || defaultRemove) ? await removeManagedSkillDirs(skillRoots, opts.dryRun) : [];
  const workspaceDeleted = await purgeWorkspaceIfConfirmed(opts, dataDir);
  return { ok: true, command: 'uninstall', dryRun: opts.dryRun, removedMcp, removedSkills, workspacePreserved: !workspaceDeleted, dataDir };
}

function formatDoctorText(report: DoctorReport): string {
  const nodeMsg = report.node.ok ? `OK (${report.node.resolvedNode22Version} at ${report.node.resolvedNode22Path})` : `MISSING (${report.node.installHint})`;
  const bunMsg = report.bun.ok ? `OK (${report.bun.version})` : `MISSING (${report.bun.installHint})`;
  const popplerMsg = report.poppler.ok ? 'OK (all 4 present)' : `MISSING: ${report.poppler.missing.join(', ')} (${report.poppler.installHint})`;
  const inDesignMsg = report.indesign.ok ? `OK (${report.indesign.count} found; default: ${report.indesign.selectedDefault?.name} v${report.indesign.selectedDefault?.version})` : report.indesign.note;
  const buildMsg = report.runtimeBuild.ok ? 'OK' : `MISSING (${report.runtimeBuild.missingArtifacts.join(', ')})`;
  const wsMsg = report.workspace.ok ? `OK (real: ${report.workspace.realProjectCount}, sample: ${report.workspace.sampleProjectCount})` : `NOT READY (${report.workspace.error})`;

  return [
    `FolioWeave Setup & Doctor (${report.platform}/${report.architecture})`,
    `- Node 22 (${report.node.requiredRange}): ${nodeMsg}`,
    `- Bun (${report.bun.requiredVersion}): ${bunMsg}`,
    `- Poppler (${POPPLER_BINARIES.join(', ')}): ${popplerMsg}`,
    `- Adobe InDesign: ${inDesignMsg}`,
    `- Runtime Build: ${buildMsg}`,
    `- Workspace (${report.dataDir}): ${wsMsg}`,
    ...report.mcpClients.filter((c) => c.configured).map((c) => `- MCP ${c.client} (${c.mode}): ${mcpIssueKind(c, false) ?? 'configured'}`),
    ...report.issues.map((i) => `  [${i.severity.toUpperCase()}] ${i.message} -> ${i.remediation}`),
  ].join('\n') + '\n';
}

function printHelp(): void {
  process.stdout.write([
    'Usage: bun run folioweave-setup -- <setup|doctor|uninstall|help> [options]',
    'Options: --home <path> --data-dir <path> --inbox <path> --node <path>',
    '         --mode <auto|manual|read-only>',
    '         --client <claude-desktop|claude-code|codex|all|detected|none>',
    '         --with-sample --install-skills --fix --skip-build --dry-run --json',
    '',
  ].join('\n'));
}

async function dispatchCliCommand(opts: SetupCliOptions): Promise<Record<string, unknown> | DoctorReport> {
  if (opts.command === 'doctor') return opts.fix ? runDoctorFix(opts) : runDoctor(opts);
  if (opts.command === 'uninstall') return runUninstall(opts);
  return runSetup(opts);
}

async function main(): Promise<void> {
  const opts = parseSetupArgs(process.argv.slice(2));
  if (opts.command === 'help') {
    printHelp();
    return;
  }
  const result = await dispatchCliCommand(opts);
  const doctorReport = ('doctor' in result ? result.doctor : result) as DoctorReport;
  const output = opts.json
    ? `${JSON.stringify(result, null, 2)}\n`
    : opts.command === 'uninstall'
      ? `Uninstall complete (workspacePreserved=${String((result as Record<string, unknown>).workspacePreserved)}).\n`
      : formatDoctorText(doctorReport);
  process.stdout.write(output);
  if (result.ok === false) process.exitCode = 1;
}

function isDirectCliRun(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try { return realpathSync(path.resolve(argv1)) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return path.resolve(argv1) === fileURLToPath(import.meta.url); }
}

if (isDirectCliRun()) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    else process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
