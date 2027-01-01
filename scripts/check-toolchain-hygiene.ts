import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface HygieneIssue {
  invariant: 'dependencies' | 'bun-lock' | 'runtime-pins' | 'scripts' | 'module-loc-budget';
  message: string;
}

export interface HygieneReport {
  ok: boolean;
  issues: HygieneIssue[];
}

export interface ToolchainHygieneOptions {
  locBaseline?: Readonly<Record<string, number>>;
}

interface PackageManifest {
  packageManager?: unknown;
  engines?: Record<string, unknown>;
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
}

interface BunLockFile {
  lockfileVersion?: unknown;
  packages?: Record<string, unknown>;
}

/**
 * Explicit, small CLI/tooling/type allowlist so type packages and CLI binaries
 * invoked outside direct JS/TS imports do not trigger false positives.
 */
export const CLI_AND_TOOLING_ALLOWLIST: ReadonlySet<string> = new Set([
  'esbuild',
  'eslint',
  '@babel/core',
  'tsx',
  'typescript',
  '@playwright/test',
  '@axe-core/playwright',
  'tailwindcss',
]);

export const RETIRED_SCRIPT_TARGET = 'tools/native-inspector/run-native-publishing-engine.ts';

export const PRODUCTION_MODULE_MAX_LOC = 1000;

/**
 * Versioned shrinking baseline ceiling for pre-existing production TS/TSX modules
 * that exceed PRODUCTION_MODULE_MAX_LOC. Entries may only shrink or be removed;
 * any growth above the recorded ceiling fails `bun run lint`.
 */
export const OVERSIZED_MODULE_LOC_BASELINE: Readonly<Record<string, number>> = Object.freeze({
  'scripts/benchmark-synthetic-issue.ts': 2365,
  'packages/fixtures/src/corpus-fixtures.ts': 1526,
  'packages/fixtures/src/index.ts': 1451,
  'src/server/repository.ts': 1240,
});

const SKIPPED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-server',
  'build',
  'coverage',
  '.local',
  '.aistudio',
  '.superpowers',
  '.trail',
  '.cache',
]);

const SOURCE_FILE_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|css)$/;
const PRODUCTION_TS_FILE_EXT = /\.(?:ts|tsx)$/;
const TEST_TS_FILE_EXT = /\.(?:test|spec)\.(?:ts|tsx)$/;
const DECLARATION_TS_FILE_EXT = /\.d\.ts$/;
const SCRIPT_PATH_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|sh)$/;

const IMPORT_PATTERNS: readonly RegExp[] = [
  /\bfrom\s+['"]([^'"]+)['"]/g,
  /(?:^|[;\n])\s*import\s+['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /@import\s+['"]([^'"]+)['"]/g,
];

export function isAllowlistedDependency(packageName: string): boolean {
  return CLI_AND_TOOLING_ALLOWLIST.has(packageName) || packageName.startsWith('@types/');
}

/**
 * Strips JSONC comments and trailing commas outside string literals so bun.lock
 * can be parsed using only built-in JSON.parse (zero external dependencies).
 */
export function parseJsonc<T = unknown>(raw: string): T {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    if (ch === ',') {
      let lookahead = i + 1;
      while (lookahead < raw.length && /\s/.test(raw[lookahead])) {
        lookahead += 1;
      }
      if (raw[lookahead] === '}' || raw[lookahead] === ']') {
        i += 1;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return JSON.parse(out) as T;
}

function normalizePackageName(specifier: string): string | null {
  if (
    !specifier ||
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    specifier.startsWith('@/') ||
    specifier.startsWith('node:') ||
    specifier.startsWith('http:') ||
    specifier.startsWith('https:') ||
    specifier.startsWith('data:')
  ) {
    return null;
  }

  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
  }

  return specifier.split('/')[0] ?? null;
}

function collectSourceFiles(repositoryRoot: string): string[] {
  const files: string[] = [];

  function walk(dir: string): void {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIPPED_DIRS.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && SOURCE_FILE_EXT.test(entry.name)) {
        files.push(fullPath);
      }
    }
  }

  walk(repositoryRoot);
  return files;
}

export function collectImportedPackages(repositoryRoot: string): Set<string> {
  const imported = new Set<string>();
  for (const filePath of collectSourceFiles(repositoryRoot)) {
    const content = readFileSync(filePath, 'utf8');
    for (const pattern of IMPORT_PATTERNS) {
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(content)) !== null) {
        const pkgName = normalizePackageName(match[1]);
        if (pkgName) imported.add(pkgName);
      }
    }
  }
  return imported;
}

function readPackageManifest(repositoryRoot: string): PackageManifest {
  const manifestPath = join(repositoryRoot, 'package.json');
  return JSON.parse(readFileSync(manifestPath, 'utf8')) as PackageManifest;
}

export function checkDeclaredDependencies(repositoryRoot: string, manifest: PackageManifest): HygieneIssue[] {
  const issues: HygieneIssue[] = [];
  const importedPackages = collectImportedPackages(repositoryRoot);

  const sections: Array<['dependencies' | 'devDependencies', Record<string, unknown> | undefined]> = [
    ['dependencies', manifest.dependencies],
    ['devDependencies', manifest.devDependencies],
  ];

  for (const [section, deps] of sections) {
    if (!deps || typeof deps !== 'object') continue;
    for (const pkgName of Object.keys(deps).sort()) {
      if (importedPackages.has(pkgName) || isAllowlistedDependency(pkgName)) {
        continue;
      }
      issues.push({
        invariant: 'dependencies',
        message: `Unused package "${pkgName}" in ${section} is neither imported by repository code nor in the CLI/tooling allowlist.`,
      });
    }
  }

  return issues;
}

function extractResolvedVersion(entry: unknown): string | null {
  if (!Array.isArray(entry) || typeof entry[0] !== 'string') return null;
  const spec = entry[0];
  const atIndex = spec.lastIndexOf('@');
  if (atIndex <= 0) return null;
  return spec.slice(atIndex + 1);
}

export function checkBunLockHygiene(repositoryRoot: string): HygieneIssue[] {
  const issues: HygieneIssue[] = [];
  const lockPath = join(repositoryRoot, 'bun.lock');
  if (!existsSync(lockPath)) {
    issues.push({ invariant: 'bun-lock', message: 'Missing bun.lock at repository root.' });
    return issues;
  }

  let lockfile: BunLockFile;
  try {
    lockfile = parseJsonc<BunLockFile>(readFileSync(lockPath, 'utf8'));
  } catch (error) {
    issues.push({
      invariant: 'bun-lock',
      message: `Failed to parse bun.lock: ${error instanceof Error ? error.message : String(error)}`,
    });
    return issues;
  }

  if (lockfile.lockfileVersion !== 2) {
    issues.push({
      invariant: 'bun-lock',
      message: `Expected bun.lock lockfileVersion to be 2, found ${JSON.stringify(lockfile.lockfileVersion)}.`,
    });
  }

  const packages = lockfile.packages;
  if (!packages || typeof packages !== 'object') {
    issues.push({ invariant: 'bun-lock', message: 'bun.lock is missing a valid "packages" object.' });
    return issues;
  }

  const esbuildVersions = new Set<string>();
  const nestedEsbuildKeys: string[] = [];

  for (const [key, entry] of Object.entries(packages)) {
    const isTopLevelEsbuild = key === 'esbuild' || key.startsWith('@esbuild/');
    const isNestedEsbuild = key.endsWith('/esbuild') || key.includes('/@esbuild/');

    if (isNestedEsbuild) {
      nestedEsbuildKeys.push(key);
    }

    if (isTopLevelEsbuild || isNestedEsbuild) {
      const version = extractResolvedVersion(entry);
      if (version) esbuildVersions.add(version);
    }
  }

  if (nestedEsbuildKeys.length > 0) {
    nestedEsbuildKeys.sort();
    issues.push({
      invariant: 'bun-lock',
      message: `bun.lock contains nested esbuild duplicate entries: ${nestedEsbuildKeys.join(', ')}.`,
    });
  }

  if (esbuildVersions.size === 0) {
    issues.push({
      invariant: 'bun-lock',
      message: 'bun.lock does not contain a resolved esbuild entry.',
    });
  } else if (esbuildVersions.size > 1) {
    const versions = [...esbuildVersions].sort().join(', ');
    issues.push({
      invariant: 'bun-lock',
      message: `bun.lock contains multiple esbuild versions (${versions}); expected a single esbuild version tree.`,
    });
  }

  return issues;
}

function readTrimmedVersionFile(repositoryRoot: string, filename: string, issues: HygieneIssue[]): string | null {
  const filePath = join(repositoryRoot, filename);
  if (!existsSync(filePath)) {
    issues.push({ invariant: 'runtime-pins', message: `Missing root version pin file ${filename}.` });
    return null;
  }
  const value = readFileSync(filePath, 'utf8').trim();
  if (!value) {
    issues.push({ invariant: 'runtime-pins', message: `Root version pin file ${filename} is empty.` });
    return null;
  }
  return value;
}

function checkWorkflowRuntimePins(
  ciContent: string,
  key: 'bun-version' | 'node-version',
  expectedPin: string | null,
  versionFile: '.bun-version' | '.node-version',
): HygieneIssue[] {
  const issues: HygieneIssue[] = [];
  const pattern = new RegExp(`^\\s*${key}:\\s*['"]?([^'"\\s#]+)['"]?`, 'gm');
  const foundVersions = [...ciContent.matchAll(pattern)].map((match) => match[1]);

  if (foundVersions.length === 0) {
    issues.push({ invariant: 'runtime-pins', message: `.github/workflows/ci.yml is missing a ${key} pin.` });
    return issues;
  }

  if (!expectedPin) return issues;

  for (const foundVersion of foundVersions) {
    if (foundVersion !== expectedPin) {
      issues.push({
        invariant: 'runtime-pins',
        message: `.github/workflows/ci.yml ${key} (${foundVersion}) does not match ${versionFile} (${expectedPin}).`,
      });
    }
  }

  return issues;
}

export function checkRuntimePins(repositoryRoot: string, manifest: PackageManifest): HygieneIssue[] {
  const issues: HygieneIssue[] = [];

  const nodeVersionPin = readTrimmedVersionFile(repositoryRoot, '.node-version', issues);
  const bunVersionPin = readTrimmedVersionFile(repositoryRoot, '.bun-version', issues);

  const packageManager = typeof manifest.packageManager === 'string' ? manifest.packageManager : null;
  if (!packageManager || !packageManager.startsWith('bun@')) {
    issues.push({
      invariant: 'runtime-pins',
      message: `package.json "packageManager" must declare "bun@<version>", found ${JSON.stringify(manifest.packageManager)}.`,
    });
  } else if (bunVersionPin && packageManager !== `bun@${bunVersionPin}`) {
    issues.push({
      invariant: 'runtime-pins',
      message: `package.json "packageManager" (${packageManager}) does not match .bun-version (${bunVersionPin}).`,
    });
  }

  const engines = manifest.engines;
  if (!engines || typeof engines !== 'object') {
    issues.push({ invariant: 'runtime-pins', message: 'package.json is missing an "engines" field.' });
  } else {
    const enginesBun = typeof engines.bun === 'string' ? engines.bun : null;
    const enginesNode = typeof engines.node === 'string' ? engines.node : null;

    if (!enginesBun) {
      issues.push({ invariant: 'runtime-pins', message: 'package.json "engines.bun" is missing.' });
    } else if (bunVersionPin && enginesBun !== bunVersionPin) {
      issues.push({
        invariant: 'runtime-pins',
        message: `package.json "engines.bun" (${enginesBun}) does not match .bun-version (${bunVersionPin}).`,
      });
    }

    if (!enginesNode) {
      issues.push({ invariant: 'runtime-pins', message: 'package.json "engines.node" is missing.' });
    } else if (nodeVersionPin) {
      const major = Number.parseInt(nodeVersionPin.split('.')[0] ?? '', 10);
      const expectedRange = Number.isInteger(major) ? `>=${nodeVersionPin} <${major + 1}` : null;
      if (!expectedRange || enginesNode !== expectedRange) {
        issues.push({
          invariant: 'runtime-pins',
          message: `package.json "engines.node" (${enginesNode}) does not match expected range "${expectedRange}" for .node-version (${nodeVersionPin}).`,
        });
      }
    }
  }

  const ciWorkflowPath = join(repositoryRoot, '.github', 'workflows', 'ci.yml');
  if (!existsSync(ciWorkflowPath)) {
    issues.push({ invariant: 'runtime-pins', message: 'Missing .github/workflows/ci.yml.' });
  } else {
    const ciContent = readFileSync(ciWorkflowPath, 'utf8');
    issues.push(...checkWorkflowRuntimePins(ciContent, 'bun-version', bunVersionPin, '.bun-version'));
    issues.push(...checkWorkflowRuntimePins(ciContent, 'node-version', nodeVersionPin, '.node-version'));
  }

  return issues;
}

export function extractScriptFileTargets(command: string): string[] {
  const targets: string[] = [];
  const segments = command.split(/&&|\|\||;/);

  for (const segment of segments) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    for (const rawToken of tokens) {
      const token = rawToken.replace(/^['"]|['"]$/g, '');
      if (
        !token ||
        token.startsWith('-') ||
        token.includes('://') ||
        token.includes('*') ||
        token.startsWith('$')
      ) {
        continue;
      }
      if (SCRIPT_PATH_EXT.test(token)) {
        targets.push(token);
      }
    }
  }

  return targets;
}

export function checkScriptTargets(repositoryRoot: string, manifest: PackageManifest): HygieneIssue[] {
  const issues: HygieneIssue[] = [];
  const scripts = manifest.scripts;

  if (!scripts || typeof scripts !== 'object') {
    issues.push({ invariant: 'scripts', message: 'package.json is missing a "scripts" object.' });
    return issues;
  }

  const buildOutputs = new Set<string>();
  for (const buildScript of [scripts.build, scripts['build:server']]) {
    if (typeof buildScript !== 'string') continue;
    for (const match of buildScript.matchAll(/--outfile=([^\s]+)/g)) {
      buildOutputs.add(match[1].replace(/^[\"']|[\"']$/g, ''));
    }
  }

  for (const [scriptName, value] of Object.entries(scripts)) {
    if (typeof value !== 'string') continue;

    if (value.includes(RETIRED_SCRIPT_TARGET)) {
      issues.push({
        invariant: 'scripts',
        message: `Script "${scriptName}" must not target retired CLI "${RETIRED_SCRIPT_TARGET}".`,
      });
    }

    for (const target of extractScriptFileTargets(value)) {
      if (buildOutputs.has(target)) continue;
      const targetPath = join(repositoryRoot, target);
      if (!existsSync(targetPath)) {
        issues.push({
          invariant: 'scripts',
          message: `Script "${scriptName}" references missing file "${target}".`,
        });
        continue;
      }
      const stat = lstatSync(targetPath);
      if (!stat.isFile()) {
        issues.push({
          invariant: 'scripts',
          message: `Script "${scriptName}" target "${target}" is not a regular file.`,
        });
      }
    }
  }

  return issues;
}

export function countSourceLines(content: string): number {
  if (content.length === 0) return 0;
  const lines = content.split(/\r?\n/);
  return content.endsWith('\n') ? lines.length - 1 : lines.length;
}

function collectProductionTsFiles(repositoryRoot: string): string[] {
  const files: string[] = [];

  function walk(dir: string): void {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIPPED_DIRS.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      const relPath = relative(repositoryRoot, fullPath).split(sep).join('/');
      if (entry.isDirectory()) {
        if (relPath === 'tests' || entry.name === '__tests__') continue;
        walk(fullPath);
      } else if (
        entry.isFile() &&
        PRODUCTION_TS_FILE_EXT.test(entry.name) &&
        !TEST_TS_FILE_EXT.test(entry.name) &&
        !DECLARATION_TS_FILE_EXT.test(entry.name)
      ) {
        files.push(relPath);
      }
    }
  }

  walk(repositoryRoot);
  files.sort();
  return files;
}

function checkBaselineRatchet(
  locByFile: ReadonlyMap<string, number>,
  baseline: Readonly<Record<string, number>>,
  maxLoc: number,
): HygieneIssue[] {
  const issues: HygieneIssue[] = [];
  const sortedEntries = Object.entries(baseline).sort(([a], [b]) => a.localeCompare(b));

  for (const [relPath, recordedCeiling] of sortedEntries) {
    const actualLoc = locByFile.get(relPath);
    if (actualLoc === undefined) {
      issues.push({
        invariant: 'module-loc-budget',
        message: `Baseline entry "${relPath}" (${recordedCeiling} LOC) does not match any production TS/TSX module; remove it from OVERSIZED_MODULE_LOC_BASELINE.`,
      });
      continue;
    }

    if (actualLoc <= maxLoc) {
      issues.push({
        invariant: 'module-loc-budget',
        message: `Baseline entry "${relPath}" has ${actualLoc} LOC (at or below ${maxLoc}-LOC budget); remove it from OVERSIZED_MODULE_LOC_BASELINE.`,
      });
      continue;
    }

    if (actualLoc < recordedCeiling) {
      issues.push({
        invariant: 'module-loc-budget',
        message: `Baseline entry "${relPath}" shrunk to ${actualLoc} LOC (below recorded ceiling ${recordedCeiling} LOC); tighten OVERSIZED_MODULE_LOC_BASELINE to ${actualLoc}.`,
      });
    }
  }

  return issues;
}

export function checkModuleLocBudget(
  repositoryRoot: string,
  baseline: Readonly<Record<string, number>> = OVERSIZED_MODULE_LOC_BASELINE,
  maxLoc: number = PRODUCTION_MODULE_MAX_LOC,
): HygieneIssue[] {
  const issues: HygieneIssue[] = [];
  const locByFile = new Map<string, number>();

  for (const relPath of collectProductionTsFiles(repositoryRoot)) {
    const content = readFileSync(join(repositoryRoot, relPath), 'utf8');
    const loc = countSourceLines(content);
    locByFile.set(relPath, loc);
    if (loc <= maxLoc) continue;

    const recordedCeiling = baseline[relPath];
    if (recordedCeiling === undefined) {
      issues.push({
        invariant: 'module-loc-budget',
        message: `Production module "${relPath}" has ${loc} LOC, exceeding the ${maxLoc}-LOC budget.`,
      });
    } else if (loc > recordedCeiling) {
      issues.push({
        invariant: 'module-loc-budget',
        message: `Allowlisted oversized module "${relPath}" grew to ${loc} LOC, exceeding its recorded baseline ceiling of ${recordedCeiling} LOC.`,
      });
    }
  }

  issues.push(...checkBaselineRatchet(locByFile, baseline, maxLoc));
  return issues;
}

export function checkToolchainHygiene(
  repositoryRoot: string,
  options?: ToolchainHygieneOptions,
): HygieneReport {
  const manifest = readPackageManifest(repositoryRoot);
  const locBaseline = options?.locBaseline ?? OVERSIZED_MODULE_LOC_BASELINE;
  const issues: HygieneIssue[] = [
    ...checkDeclaredDependencies(repositoryRoot, manifest),
    ...checkBunLockHygiene(repositoryRoot),
    ...checkRuntimePins(repositoryRoot, manifest),
    ...checkScriptTargets(repositoryRoot, manifest),
    ...checkModuleLocBudget(repositoryRoot, locBaseline),
  ];

  return {
    ok: issues.length === 0,
    issues,
  };
}

export function runCli(
  repositoryRoot: string,
  options?: ToolchainHygieneOptions,
): number {
  const report = checkToolchainHygiene(repositoryRoot, options);
  if (report.ok) {
    process.stdout.write('Toolchain hygiene check passed (0 issues).\n');
    return 0;
  }

  process.stderr.write(`Toolchain hygiene check failed (${report.issues.length} issue(s)):\n`);
  for (const issue of report.issues) {
    process.stderr.write(`  - [${issue.invariant}] ${issue.message}\n`);
  }
  return 1;
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
  const args = process.argv.slice(2);
  const noLocBaseline = args.includes('--no-loc-baseline');
  const targetArg = args.find((arg) => !arg.startsWith('--'));
  const targetRoot = targetArg ? resolve(targetArg) : defaultRoot;
  const options = noLocBaseline ? { locBaseline: {} } : undefined;
  try {
    process.exitCode = runCli(targetRoot, options);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
