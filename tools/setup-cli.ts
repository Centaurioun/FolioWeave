#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { createMacOSHostInventorySource } from '../packages/native-bridge/src/pilot-preflight.ts';
import { inspectAuthorityStorage } from '../src/server/execution-authority-files.ts';
import {
  getDefaultDataRoot,
  initializeAutoModeAuthority,
  initializeBoundServerStores,
  resolveDefaultExecutionAuthorityRoot,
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
  mode: string | null;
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
  const st = lstatSync(resolved, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) return resolved;
  let cursor = resolved;
  const trailing: string[] = [];
  while (true) {
    try {
      return path.join(realpathSync(cursor), ...trailing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return resolved;
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      trailing.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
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
  const selectedDefault = installations.find((i) => i.meetsMinimum) ?? installations[0] ?? null;
  const note = installations.length === 0
    ? 'No Adobe InDesign installation detected under /Applications. Install Adobe InDesign 2026+ for native composition.'
    : `${installations.length} Adobe InDesign installation(s) detected; newest eligible version selected by default.`;
  return { platformSupported: true, ok: installations.some((i) => i.meetsMinimum), count: installations.length, selectedDefault, installations, note };
}

function checkRuntimeBuild(repoRoot: string): DoctorReport['runtimeBuild'] {
  const missingArtifacts = REQUIRED_BUILD_ARTIFACTS.filter((rel) => !existsSync(path.join(repoRoot, rel)));
  return { ok: missingArtifacts.length === 0, missingArtifacts, buildCommand: 'npm run build' };
}

function countSqliteWorkspaceProjects(dbPath: string): { sampleProjectCount: number; realProjectCount: number } {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT record_json FROM projects').all() as Array<{ record_json?: unknown }>;
    let sampleProjectCount = 0;
    for (const row of rows) {
      const parsed = JSON.parse(String(row.record_json ?? '{}')) as { isSampleData?: boolean };
      if (parsed.isSampleData === true) sampleProjectCount += 1;
    }
    return { sampleProjectCount, realProjectCount: rows.length - sampleProjectCount };
  } catch {
    return { sampleProjectCount: 0, realProjectCount: 0 };
  } finally {
    db?.close();
  }
}

function countWorkspaceProjects(manifestPath: string): { sampleProjectCount: number; realProjectCount: number } {
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { projects?: Array<{ isSampleData?: boolean }> };
    const list = Array.isArray(parsed.projects) ? parsed.projects : [];
    const sampleProjectCount = list.filter((p) => p?.isSampleData === true).length;
    return { sampleProjectCount, realProjectCount: list.length - sampleProjectCount };
  } catch {
    return { sampleProjectCount: 0, realProjectCount: 0 };
  }
}

async function checkDirectoryOwnership(dirPath: string): Promise<{ exists: boolean; permissionsOk: boolean; error: string | null }> {
  try {
    const st = await lstat(dirPath);
    const canonical = await realpath(dirPath);
    const ok = canonical === path.resolve(dirPath) && isSafeDirectoryStat(st, true);
    return { exists: true, permissionsOk: ok, error: ok ? null : 'Workspace directory must be an owned non-symlink directory with 0700 permissions.' };
  } catch (error) {
    const notFound = (error as NodeJS.ErrnoException).code === 'ENOENT';
    return { exists: false, permissionsOk: false, error: notFound ? 'Workspace directory does not exist yet.' : (error as Error).message };
  }
}

function isInboxValidForDataDir(dataDir: string, inboxDir?: string): boolean {
  if (!inboxDir) return true;
  const resolved = path.resolve(inboxDir);
  return existsSync(resolved) && !isOverlappingDirectory(resolved, dataDir);
}

function resolveWorkspaceError(dirError: string | null, manifestExists: boolean, inboxValid: boolean): string | null {
  if (dirError) return dirError;
  if (!manifestExists) return 'Workspace store (projects-v1/workspace-v1.sqlite) is not initialized.';
  if (!inboxValid) return 'FOLIOWEAVE_INBOX_DIR must exist and must not overlap FOLIOWEAVE_DATA_DIR.';
  return null;
}

function inspectPersistedWorkspaceStore(dataDir: string): {
  manifestExists: boolean;
  sampleProjectCount: number;
  realProjectCount: number;
} {
  const sqlitePath = path.join(dataDir, 'projects-v1', 'workspace-v1.sqlite');
  if (existsSync(sqlitePath)) {
    return { manifestExists: true, ...countSqliteWorkspaceProjects(sqlitePath) };
  }
  const manifestPath = path.join(dataDir, 'projects-v1', 'workspace-v1.json');
  if (existsSync(manifestPath)) {
    return { manifestExists: true, ...countWorkspaceProjects(manifestPath) };
  }
  return { manifestExists: false, sampleProjectCount: 0, realProjectCount: 0 };
}

async function inspectWorkspaceHealth(dataDir: string, inboxDir?: string): Promise<DoctorReport['workspace']> {
  const dirState = await checkDirectoryOwnership(dataDir);
  if (!dirState.exists) {
    return {
      ok: false, exists: false, permissionsOk: false, manifestExists: false,
      authorityExists: false, approvalKeyExists: false, sampleProjectCount: 0, realProjectCount: 0,
      inboxValid: true, error: dirState.error,
    };
  }
  const { manifestExists, sampleProjectCount, realProjectCount } = inspectPersistedWorkspaceStore(dataDir);
  const inboxValid = isInboxValidForDataDir(dataDir, inboxDir);

  return {
    ok: dirState.permissionsOk && manifestExists && inboxValid,
    exists: true,
    permissionsOk: dirState.permissionsOk,
    manifestExists,
    authorityExists: inspectAuthorityStorage(path.join(dataDir, 'execution-authority-v1')) === 'present',
    approvalKeyExists: existsSync(path.join(dataDir, 'native-approval-hmac.key')),
    sampleProjectCount,
    realProjectCount,
    inboxValid,
    error: resolveWorkspaceError(dirState.error, manifestExists, inboxValid),
  };
}

export function resolveClientConfigPaths(opts: SetupCliOptions, homeDir: string): Record<ClientTarget, string> {
  return {
    'claude-desktop': path.resolve(opts.claudeDesktopConfigPath ?? path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')),
    'claude-code': path.resolve(opts.claudeCodeConfigPath ?? path.join(homeDir, '.claude.json')),
    codex: path.resolve(opts.codexConfigPath ?? path.join(homeDir, '.codex', 'config.toml')),
  };
}

function collectMcpIssues(clients: McpClientStatus[]): DoctorIssue[] {
  return clients
    .filter((c) => c.configured && (!c.commandValid || !c.dataDirMatches || !c.spaceSafe))
    .map((c) => ({
      id: `mcp-${c.client}-stale`,
      severity: 'warn' as const,
      message: `MCP config for ${c.client} needs update.`,
      fixable: true,
      remediation: `Run \`bun run folioweave-setup -- setup --client ${c.client}\`.`,
    }));
}

function collectDoctorIssues(report: Omit<DoctorReport, 'ok' | 'issues' | 'secondMacBoundary'>): DoctorIssue[] {
  const checks: Array<[boolean, DoctorIssue]> = [
    [!report.node.ok, { id: 'node-22-missing', severity: 'error', message: `Compatible Node 22 (${report.node.requiredRange}) not found.`, fixable: false, remediation: report.node.installHint }],
    [!report.bun.ok, { id: 'bun-version-mismatch', severity: 'error', message: `Bun ${report.bun.requiredVersion} is required.`, fixable: false, remediation: report.bun.installHint }],
    [!report.poppler.ok, { id: 'poppler-missing', severity: 'error', message: `Missing Poppler PDF CLI tools: ${report.poppler.missing.join(', ')}.`, fixable: false, remediation: report.poppler.installHint }],
    [report.indesign.platformSupported && !report.indesign.ok, { id: 'indesign-not-detected', severity: 'warn', message: report.indesign.note, fixable: false, remediation: 'Install Adobe InDesign 2026+ in /Applications.' }],
    [!report.runtimeBuild.ok, { id: 'runtime-build-missing', severity: 'error', message: `Missing build artifacts: ${report.runtimeBuild.missingArtifacts.join(', ')}.`, fixable: true, remediation: 'Run `bun run folioweave-setup -- doctor --fix`.' }],
    [!report.workspace.ok, { id: 'workspace-uninitialized', severity: 'error', message: report.workspace.error ?? 'Workspace is not initialized.', fixable: true, remediation: 'Run `bun run folioweave-setup -- doctor --fix`.' }],
  ];
  return [...checks.filter(([failed]) => failed).map(([, issue]) => issue), ...collectMcpIssues(report.mcpClients)];
}

export async function runDoctor(opts: SetupCliOptions): Promise<DoctorReport> {
  const repoRoot = path.resolve(opts.repoRoot ?? DEFAULT_REPO_ROOT);
  const homeDir = resolveCanonicalTargetPath(opts.homeDir ?? os.homedir());
  const dataDir = resolveCanonicalTargetPath(opts.dataDir ?? getDefaultDataRoot());
  const rawInbox = opts.inboxDir ?? process.env.FOLIOWEAVE_INBOX_DIR;
  const inboxDir = rawInbox ? resolveCanonicalTargetPath(rawInbox) : null;
  const requiredNodePin = readPinFile(repoRoot, '.node-version', '22.23.3');
  const requiredBunPin = readPinFile(repoRoot, '.bun-version', '1.4.0');

  const resolvedNode = await resolveSupportedNode22Binary({ preferredPath: opts.preferredNode, homeDir }).catch(() => null);
  const [bun, poppler, indesign, workspace] = await Promise.all([
    checkBunInstallation(requiredBunPin, homeDir),
    checkPopplerTools(opts.popplerSearchDirs),
    discoverInDesignInstallations(homeDir, opts.applicationRoots),
    inspectWorkspaceHealth(dataDir, inboxDir ?? undefined),
  ]);

  const clientPaths = resolveClientConfigPaths(opts, homeDir);
  const mcpClients = await Promise.all(
    (['claude-desktop', 'claude-code', 'codex'] as const).map((c) => inspectMcpClientStatus(c, clientPaths[c], dataDir)),
  );
  const partial = {
    repoRoot,
    platform: process.platform,
    architecture: process.arch,
    dataDir,
    inboxDir,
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

  const issues = collectDoctorIssues(partial);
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
  if ((st.mode & 0o077) !== 0) await chmod(dirPath, 0o700);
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
  await mkdir(inboxDir, { recursive: true, mode: 0o755 });
  const idmlTarget = path.join(inboxDir, 'sample_reference_layout.idml');
  const docxTarget = path.join(inboxDir, 'sample_editorial_article.docx');
  if (!existsSync(idmlTarget)) {
    await writeFile(idmlTarget, await buildSyntheticIdmlBuffer('threaded-story'));
    seeded.push(idmlTarget);
  }
  if (!existsSync(docxTarget)) {
    await writeFile(docxTarget, await buildSyntheticDocxBuffer('complex-article'));
    seeded.push(docxTarget);
  }
  return seeded;
}

async function initializeWorkspaceOnDisk(params: { dataDir: string; mode: SetupLocalMode; withSample: boolean; inboxDir?: string }) {
  await ensurePrivateDirectory(params.dataDir);
  const lease = await acquireProjectWriterLease(params.dataDir, { createRoot: true, adjustRootPermissions: true });
  try {
    const repository = new ProjectRepository(path.join(params.dataDir, 'projects-v1'));
    bindProjectRepository(lease, repository);
    const executionAuthorityRoot = resolveDefaultExecutionAuthorityRoot(params.dataDir);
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

function isDetectedClientPath(configPath: string): boolean {
  return existsSync(path.dirname(configPath)) || existsSync(configPath);
}

function resolveTargetClients(selections: ClientSelection[], configPaths: Record<ClientTarget, string>): ClientTarget[] {
  if (selections.length === 0 || selections.includes('none')) return [];
  if (selections.includes('all')) return ['claude-desktop', 'claude-code', 'codex'];
  const allClients: ClientTarget[] = ['claude-desktop', 'claude-code', 'codex'];
  const targets = new Set<ClientTarget>();
  for (const item of selections) {
    if (item === 'detected') {
      allClients.filter((c) => isDetectedClientPath(configPaths[c])).forEach((c) => targets.add(c));
    } else if (item === 'claude-desktop' || item === 'claude-code' || item === 'codex') {
      targets.add(item);
    }
  }
  return [...targets];
}

async function configureSelectedClients(params: {
  targets: ClientTarget[];
  configPaths: Record<ClientTarget, string>;
  node22Path: string;
  mcpEntryPath: string;
  dataDir: string;
  env: Record<string, string>;
  dryRun: boolean;
}) {
  if (!params.targets.length) return [];
  const needsWrapper = /\s/.test(params.node22Path) || /\s/.test(params.mcpEntryPath);
  const canWriteFileWrapper = needsWrapper && !/\s/.test(params.dataDir) && !params.dryRun;
  const wrapperPath = canWriteFileWrapper
    ? await writeSpaceSafeWrapperScript(path.join(params.dataDir, 'bin', 'folioweave-mcp'), params.node22Path, params.mcpEntryPath)
    : undefined;
  const launch = buildMcpLaunchSpec(params.node22Path, params.mcpEntryPath, { label: 'folioweave-mcp', wrapperPath });

  return Promise.all(params.targets.map(async (client) => {
    const configPath = params.configPaths[client];
    const outcome = client === 'codex'
      ? await mergeCodexTomlConfig({ configPath, launch, env: params.env, dryRun: params.dryRun })
      : await mergeJsonMcpConfig({ configPath, launch, env: params.env, dryRun: params.dryRun });
    return { client, configPath, changed: outcome.changed, backupPath: outcome.backupPath, command: launch.command };
  }));
}

export async function runSetup(opts: SetupCliOptions): Promise<Record<string, unknown>> {
  const repoRoot = path.resolve(opts.repoRoot ?? DEFAULT_REPO_ROOT);
  const homeDir = resolveCanonicalTargetPath(opts.homeDir ?? os.homedir());
  const dataDir = resolveCanonicalTargetPath(opts.dataDir ?? getDefaultDataRoot());
  const inboxDir = opts.inboxDir ? resolveCanonicalTargetPath(opts.inboxDir) : undefined;
  const nodeInfo = await resolveSupportedNode22Binary({ preferredPath: opts.preferredNode, homeDir });
  const build = opts.skipBuild ? { built: false, reason: 'skipped' } : buildRuntimeBuildIfNeeded(repoRoot, nodeInfo.nodePath, opts.dryRun);
  const workspace = opts.dryRun
    ? { dataDir, executionAuthorityRoot: resolveDefaultExecutionAuthorityRoot(dataDir), approvalKeyConfigured: false, sampleProjectId: null, seededInboxFiles: [] }
    : await initializeWorkspaceOnDisk({ dataDir, mode: opts.mode, withSample: opts.withSample, inboxDir });

  const configPaths = resolveClientConfigPaths(opts, homeDir);
  const targets = resolveTargetClients(opts.clients, configPaths);
  const env = await buildClientEnv(dataDir, opts.mode, inboxDir);
  const configuredClients = await configureSelectedClients({
    targets, configPaths, node22Path: nodeInfo.nodePath,
    mcpEntryPath: path.join(repoRoot, 'dist-server', 'mcp-stdio.js'), dataDir, env, dryRun: opts.dryRun,
  });
  const skills = opts.installSkills
    ? await installSkillsToClientDirs({ repoRoot, homeDir, skillsTargets: opts.skillsTargets, dryRun: opts.dryRun })
    : { installed: [], targets: [] };
  const doctor = await runDoctor(opts);
  return { ok: doctor.ok, command: 'setup', dryRun: opts.dryRun, mode: opts.mode, node22: nodeInfo, build, workspace, configuredClients, skills, doctor };
}

function listStaleMcpClients(clients: McpClientStatus[]): ClientTarget[] {
  return clients
    .filter((c) => c.configured && (!c.commandValid || !c.dataDirMatches || !c.spaceSafe))
    .map((c) => c.client);
}

export async function runDoctorFix(opts: SetupCliOptions): Promise<Record<string, unknown>> {
  const before = await runDoctor(opts);
  const node22Path = before.node.resolvedNode22Path;
  if (!before.node.ok || !node22Path) throw new Error(`Node >=22.23.3 <23 is required before doctor --fix. ${before.node.installHint}`);

  const repoRoot = path.resolve(opts.repoRoot ?? DEFAULT_REPO_ROOT);
  const homeDir = resolveCanonicalTargetPath(opts.homeDir ?? os.homedir());
  const dataDir = resolveCanonicalTargetPath(opts.dataDir ?? getDefaultDataRoot());
  const inboxDir = opts.inboxDir ? resolveCanonicalTargetPath(opts.inboxDir) : undefined;
  const actions: string[] = [];

  if (!before.runtimeBuild.ok && !opts.skipBuild && !opts.dryRun) {
    buildRuntimeBuildIfNeeded(repoRoot, node22Path, false);
    actions.push('built-runtime-artifacts');
  }
  if (!before.workspace.ok && !opts.dryRun) {
    await initializeWorkspaceOnDisk({ dataDir, mode: opts.mode, withSample: opts.withSample, inboxDir });
    actions.push('repaired-workspace');
  }
  const staleClients = listStaleMcpClients(before.mcpClients);
  if (staleClients.length > 0 && !opts.dryRun) {
    await configureSelectedClients({
      targets: staleClients, configPaths: resolveClientConfigPaths(opts, homeDir), node22Path,
      mcpEntryPath: path.join(repoRoot, 'dist-server', 'mcp-stdio.js'),
      dataDir, env: await buildClientEnv(dataDir, opts.mode, inboxDir), dryRun: false,
    });
    actions.push(`repaired-mcp:${staleClients.join(',')}`);
  }
  if (opts.installSkills && !opts.dryRun) {
    await installSkillsToClientDirs({ repoRoot, homeDir, skillsTargets: opts.skillsTargets, dryRun: false });
    actions.push('installed-skills');
  }
  const after = await runDoctor(opts);
  return { ok: after.ok, command: 'doctor --fix', actions, beforeOk: before.ok, doctor: after };
}

async function removeAllMcpEntries(configPaths: Record<ClientTarget, string>, dryRun: boolean): Promise<string[]> {
  const removed: string[] = [];
  for (const client of ['claude-desktop', 'claude-code', 'codex'] as const) {
    if (await removeFolioWeaveMcpEntry(client, configPaths[client], dryRun)) {
      removed.push(configPaths[client]);
    }
  }
  return removed;
}

async function purgeWorkspaceIfConfirmed(opts: SetupCliOptions, dataDir: string): Promise<boolean> {
  if (!opts.purgeWorkspace) return false;
  if (!opts.confirmDeleteWorkspace) throw new Error('Refusing to purge workspace without --confirm-delete-workspace.');
  if (!existsSync(dataDir) || opts.dryRun) return false;
  await rm(dataDir, { recursive: true, force: true });
  return true;
}

export async function runUninstall(opts: SetupCliOptions): Promise<Record<string, unknown>> {
  const homeDir = resolveCanonicalTargetPath(opts.homeDir ?? os.homedir());
  const dataDir = resolveCanonicalTargetPath(opts.dataDir ?? getDefaultDataRoot());
  const defaultRemove = !opts.removeMcp && !opts.removeSkills && !opts.purgeWorkspace;
  const removedMcp = (opts.removeMcp || defaultRemove)
    ? await removeAllMcpEntries(resolveClientConfigPaths(opts, homeDir), opts.dryRun)
    : [];
  const skillRoots = opts.skillsTargets ?? [path.join(homeDir, '.claude', 'skills'), path.join(homeDir, '.codex', 'skills')];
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
    ...report.issues.map((i) => `  [${i.severity.toUpperCase()}] ${i.message} -> ${i.remediation}`),
  ].join('\n') + '\n';
}

function printHelp(): void {
  process.stdout.write([
    'Usage: bun run folioweave-setup -- <setup|doctor|uninstall|help> [options]',
    'Options: --data-dir <path> --inbox <path> --mode <auto|manual|read-only>',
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
