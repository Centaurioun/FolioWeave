import type { Stats } from 'node:fs';

export type ClientSetupMode = 'auto' | 'manual' | 'read-only' | 'proposals';
export type ClientSetupTarget = 'claude-desktop' | 'claude-code' | 'codex';

export interface Node22CandidateOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  preferredPath?: string;
  currentExecPath?: string;
  currentVersion?: string;
  extraCandidates?: string[];
}

export interface ResolvedNode22Binary {
  nodePath: string;
  version: string;
  containsSpaces: boolean;
}

export interface BunInstallationInfo {
  ok: boolean;
  requiredVersion: string;
  path: string | null;
  version: string | null;
  matchesPin: boolean;
  installHint: string;
}

export interface PopplerToolStatus {
  present: boolean;
  path: string | null;
}

export interface PopplerToolsReport {
  ok: boolean;
  tools: Record<string, PopplerToolStatus>;
  missing: string[];
  installHint: string;
}

export interface McpLaunchSpecOptions {
  label?: string;
  wrapperPath?: string;
}

export interface McpLaunchSpec {
  command: string;
  args: string[];
  wrappedForSpaces: boolean;
  mode: 'wrapper-script' | 'sh-exec' | 'direct';
  nodePath: string;
  entryPath: string;
}

export interface MergeMcpConfigOptions {
  configPath: string;
  launch: Pick<McpLaunchSpec, 'command' | 'args'>;
  env: Record<string, string>;
  dryRun?: boolean;
}

export interface MergeMcpConfigResult {
  changed: boolean;
  backupPath: string | null;
}

export interface ExtractedCodexFolioweaveSection {
  configured: boolean;
  command: string | undefined;
  args: string[];
  env: Record<string, string>;
}

export interface InspectedMcpClientStatus {
  client: ClientSetupTarget;
  configPath: string;
  configExists: boolean;
  configured: boolean;
  dataDirMatches: boolean;
  commandValid: boolean;
  spaceSafe: boolean;
  mode: string | null;
  error: string | null;
}

export interface InstalledSkillsStatus {
  available: string[];
  installedClaude: string[];
  installedCodex: string[];
}

export interface InstallSkillsOptions {
  repoRoot: string;
  homeDir: string;
  skillsTargets?: string[];
  dryRun?: boolean;
}

export interface InstallSkillsResult {
  installed: string[];
  targets: string[];
}

export declare const POPPLER_BINARIES: readonly string[];
export declare const MANAGED_SKILL_NAMES: readonly string[];

export declare function isSupportedNode22Version(rawVersion: unknown): boolean;
export declare function shellQuote(value: unknown): string;
export declare function isSafeDirectoryStat(stat: Stats, privateOnly: boolean): boolean;
export declare function verifySafeDirectory(input: string, privateOnly: boolean): Promise<string>;
export declare function verifyRegularFile(filePath: string, stat: Stats | null, requireUidMatch: boolean): Promise<boolean>;
export declare function assertPresentRegularFile(filePath: string, requireUidMatch: boolean, message: string): Promise<void>;
export declare function isOverlappingDirectory(first: string, second: string): boolean;
export declare function collectNode22CandidatePaths(options?: Node22CandidateOptions): Promise<string[]>;
export declare function probeNodeBinary(
  candidatePath: string,
  currentExecPath?: string,
  currentVersion?: string,
): Promise<ResolvedNode22Binary | null>;
export declare function resolveSupportedNode22Binary(options?: Node22CandidateOptions): Promise<ResolvedNode22Binary>;
export declare function checkBunInstallation(requiredVersion: string, homeDir?: string): Promise<BunInstallationInfo>;
export declare function checkPopplerTools(searchDirsOverride?: string[]): Promise<PopplerToolsReport>;
export declare function buildMcpLaunchSpec(
  nodePath: string,
  entryPath: string,
  options?: McpLaunchSpecOptions,
): McpLaunchSpec;
export declare function writeSpaceSafeWrapperScript(
  wrapperPath: string,
  nodePath: string,
  entryPath: string,
): Promise<string>;
export declare function buildClientEnv(
  workspace: string,
  mode: ClientSetupMode,
  explicitInbox?: string,
): Promise<Record<string, string>>;
export declare function formatCodexTomlBlock(
  launch: Pick<McpLaunchSpec, 'command' | 'args'>,
  env: Record<string, string>,
): string;
export declare function atomicWriteFileWithBackup(
  targetPath: string,
  nextContent: string,
  mode?: number,
): Promise<string | null>;
export declare function mergeJsonMcpConfig(options: MergeMcpConfigOptions): Promise<MergeMcpConfigResult>;
export declare function removeCodexFolioweaveSections(rawToml: string): string;
export declare function mergeCodexTomlConfig(options: MergeMcpConfigOptions): Promise<MergeMcpConfigResult>;
export declare function extractCodexFolioweaveSection(rawToml: string): ExtractedCodexFolioweaveSection;
export declare function inspectMcpClientStatus(
  client: ClientSetupTarget,
  configPath: string,
  expectedDataDir: string,
): Promise<InspectedMcpClientStatus>;
export declare function inspectInstalledSkills(
  repoRoot: string,
  homeDir: string,
  skillsTargets?: string[],
): InstalledSkillsStatus;
export declare function installSkillsToClientDirs(options: InstallSkillsOptions): Promise<InstallSkillsResult>;
export declare function removeFolioWeaveMcpEntry(
  client: ClientSetupTarget,
  cfgPath: string,
  dryRun: boolean,
): Promise<boolean>;
export declare function removeManagedSkillDirs(roots: string[], dryRun: boolean): Promise<string[]>;
