import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface DeepImportViolation {
  readonly file: string;
  readonly specifier: string;
  readonly targetPackage: string;
  readonly resolvedTarget: string;
  readonly isTest: boolean;
}

export interface JsToTsViolation {
  readonly file: string;
  readonly specifier: string;
  readonly resolvedTsTarget: string;
  readonly isTest: boolean;
}

export interface PackageBoundaryReport {
  readonly packages: readonly string[];
  readonly missingManifests: readonly string[];
  readonly missingBarrels: readonly string[];
  readonly packageGraph: Readonly<Record<string, readonly string[]>>;
  readonly cycles: readonly (readonly string[])[];
  readonly deepProductionImports: readonly DeepImportViolation[];
  readonly deepTestImports: readonly DeepImportViolation[];
  readonly jsToTsImports: readonly JsToTsViolation[];
  readonly ok: boolean;
}

const SOURCE_FILE_RE = /\.(ts|tsx|mts|cts)$/;
const IGNORED_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage', '.git', '.local', '.cache']);
const QUOTE_CHARS = new Set(['\'', '"', '`']);
const SCAN_ROOT_DIRS = ['packages', 'src', 'tools', 'scripts', 'tests'] as const;

interface ScanContext {
  readonly repositoryRoot: string;
  readonly graph: Map<string, Set<string>>;
  readonly deepProductionImports: DeepImportViolation[];
  readonly deepTestImports: DeepImportViolation[];
  readonly jsToTsImports: JsToTsViolation[];
}

interface ScannedFileInfo {
  readonly relFile: string;
  readonly sourcePkg: string | null;
  readonly fileIsTest: boolean;
}

function toPosix(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

function getPackageName(relPosixPath: string): string | null {
  const match = relPosixPath.match(/^packages\/([^/]+)\//);
  return match ? match[1] : null;
}

function isTestFile(relPosixPath: string): boolean {
  return relPosixPath.startsWith('tests/') || /\.test\.ts$/.test(relPosixPath);
}

function compareNames(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isIgnoredEntry(name: string): boolean {
  return IGNORED_DIRS.has(name) || name.startsWith('.');
}

function processDirectoryEntry(dir: string, entry: fs.Dirent, out: string[]): void {
  if (isIgnoredEntry(entry.name)) return;
  const full = path.join(dir, entry.name);
  if (entry.isDirectory()) {
    walkSourceFiles(full, out);
    return;
  }
  if (entry.isFile() && SOURCE_FILE_RE.test(entry.name)) {
    out.push(full);
  }
}

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareNames(a.name, b.name));
  for (const entry of entries) {
    processDirectoryEntry(dir, entry, out);
  }
  return out;
}

function consumeStringLiteral(source: string, start: number): { text: string; nextIndex: number } {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') {
      i += Math.min(2, source.length - i);
      continue;
    }
    i += 1;
    if (ch === quote) break;
  }
  return { text: source.slice(start, i), nextIndex: i };
}

function skipLineComment(source: string, start: number): number {
  const newlineIndex = source.indexOf('\n', start + 2);
  return newlineIndex === -1 ? source.length : newlineIndex;
}

function consumeBlockComment(source: string, start: number): { newlines: string; nextIndex: number } {
  const endIndex = source.indexOf('*/', start + 2);
  const stop = endIndex === -1 ? source.length : endIndex + 2;
  const bodyEnd = endIndex === -1 ? source.length : endIndex;
  const newlines = source.slice(start + 2, bodyEnd).replace(/[^\n]/g, '');
  return { newlines, nextIndex: stop };
}

/**
 * Strips single-line (`// ...`) and block (`/* ... *\/`) comments while preserving
 * string literals so commented-out imports never produce false positives.
 */
function stripCommentsPreservingStrings(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (QUOTE_CHARS.has(ch)) {
      const literal = consumeStringLiteral(source, i);
      out += literal.text;
      i = literal.nextIndex;
      continue;
    }
    const pair = source.slice(i, i + 2);
    if (pair === '//') {
      i = skipLineComment(source, i);
      continue;
    }
    if (pair === '/*') {
      const comment = consumeBlockComment(source, i);
      out += comment.newlines;
      i = comment.nextIndex;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractRelativeSpecifiers(source: string): string[] {
  const cleaned = stripCommentsPreservingStrings(source);
  const specifiers: string[] = [];
  const importExportRe = /(?:^|[\s;{}()])(?:import|export)\s+(?:type\s+)?(?:[^'"`]*?\s+from\s+)?(['"])(\.[^'"]+)\1|import\(\s*(['"])(\.[^'"]+)\3\s*\)/gm;
  let match: RegExpExecArray | null;
  while ((match = importExportRe.exec(cleaned)) !== null) {
    const spec = match[2] ?? match[4];
    if (spec) specifiers.push(spec);
  }
  return specifiers;
}

function findElementaryCycles(nodes: readonly string[], graph: Map<string, Set<string>>): string[][] {
  const cycles: string[][] = [];
  const sortedNodes = [...nodes].sort();

  const dfs = (start: string, current: string, trail: string[], visited: Set<string>) => {
    const neighbors = [...(graph.get(current) ?? [])].sort();
    for (const next of neighbors) {
      if (next === start) {
        cycles.push([...trail, start]);
      } else if (!visited.has(next) && next > start) {
        visited.add(next);
        dfs(start, next, [...trail, next], visited);
        visited.delete(next);
      }
    }
  };

  for (const node of sortedNodes) {
    dfs(node, node, [node], new Set([node]));
  }
  return cycles;
}

function listPackages(packagesDir: string): string[] {
  if (!fs.existsSync(packagesDir)) return [];
  return fs.readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();
}

function findMissingPackageFiles(
  packagesDir: string,
  packages: readonly string[],
): { missingManifests: string[]; missingBarrels: string[] } {
  const missingManifests = packages.filter((pkg) => !fs.existsSync(path.join(packagesDir, pkg, 'package.json')));
  const missingBarrels = packages.filter((pkg) => !fs.existsSync(path.join(packagesDir, pkg, 'src', 'index.ts')));
  return { missingManifests, missingBarrels };
}

function collectScanTargets(repositoryRoot: string): string[] {
  const targets: string[] = [];
  for (const dirName of SCAN_ROOT_DIRS) {
    walkSourceFiles(path.join(repositoryRoot, dirName), targets);
  }
  const rootServer = path.join(repositoryRoot, 'server.ts');
  if (fs.existsSync(rootServer)) targets.push(rootServer);
  return targets;
}

function resolveTsTarget(basePath: string): string | null {
  if (fs.existsSync(`${basePath}.ts`)) return `${basePath}.ts`;
  if (fs.existsSync(`${basePath}.tsx`)) return `${basePath}.tsx`;
  return null;
}

function findJsToTsViolation(
  repositoryRoot: string,
  fileInfo: ScannedFileInfo,
  specifier: string,
  resolvedAbs: string,
): JsToTsViolation | null {
  if (!specifier.endsWith('.js')) return null;
  const candidate = resolveTsTarget(resolvedAbs.slice(0, -3));
  if (!candidate) return null;
  const resolvedTsTarget = toPosix(path.relative(repositoryRoot, candidate));
  return { file: fileInfo.relFile, specifier, resolvedTsTarget, isTest: fileInfo.fileIsTest };
}

function recordCrossPackageImport(
  ctx: ScanContext,
  fileInfo: ScannedFileInfo,
  specifier: string,
  resolvedRel: string,
): void {
  const normalizedRel = resolvedRel.replace(/\.js$/, '.ts');
  const targetPkg = getPackageName(normalizedRel);
  if (!targetPkg || targetPkg === fileInfo.sourcePkg) return;
  if (fileInfo.sourcePkg && !fileInfo.fileIsTest) {
    ctx.graph.get(fileInfo.sourcePkg)?.add(targetPkg);
  }
  if (normalizedRel === `packages/${targetPkg}/src/index.ts`) return;
  const violation: DeepImportViolation = {
    file: fileInfo.relFile,
    specifier,
    targetPackage: targetPkg,
    resolvedTarget: resolvedRel,
    isTest: fileInfo.fileIsTest,
  };
  const targetList = fileInfo.fileIsTest ? ctx.deepTestImports : ctx.deepProductionImports;
  targetList.push(violation);
}

function scanSourceFile(ctx: ScanContext, filePath: string): void {
  const relFile = toPosix(path.relative(ctx.repositoryRoot, filePath));
  const fileInfo: ScannedFileInfo = {
    relFile,
    sourcePkg: getPackageName(relFile),
    fileIsTest: isTestFile(relFile),
  };
  const specifiers = extractRelativeSpecifiers(fs.readFileSync(filePath, 'utf8'));
  const fileDir = path.dirname(filePath);
  for (const specifier of specifiers) {
    const resolvedAbs = path.resolve(fileDir, specifier);
    const resolvedRel = toPosix(path.relative(ctx.repositoryRoot, resolvedAbs));
    const jsViolation = findJsToTsViolation(ctx.repositoryRoot, fileInfo, specifier, resolvedAbs);
    if (jsViolation) ctx.jsToTsImports.push(jsViolation);
    recordCrossPackageImport(ctx, fileInfo, specifier, resolvedRel);
  }
}

function buildPackageGraphRecord(
  packages: readonly string[],
  graph: Map<string, Set<string>>,
): Record<string, readonly string[]> {
  const packageGraph: Record<string, readonly string[]> = {};
  for (const pkg of packages) {
    packageGraph[pkg] = [...(graph.get(pkg) ?? [])].sort();
  }
  return packageGraph;
}

export function analyzePackageBoundaries(repositoryRoot: string): PackageBoundaryReport {
  const packagesDir = path.join(repositoryRoot, 'packages');
  const packages = listPackages(packagesDir);
  const { missingManifests, missingBarrels } = findMissingPackageFiles(packagesDir, packages);
  const ctx: ScanContext = {
    repositoryRoot,
    graph: new Map<string, Set<string>>(packages.map((pkg) => [pkg, new Set<string>()])),
    deepProductionImports: [],
    deepTestImports: [],
    jsToTsImports: [],
  };

  for (const filePath of collectScanTargets(repositoryRoot)) {
    scanSourceFile(ctx, filePath);
  }

  const cycles = findElementaryCycles(packages, ctx.graph);
  const packageGraph = buildPackageGraphRecord(packages, ctx.graph);
  const violationCount =
    missingManifests.length +
    missingBarrels.length +
    cycles.length +
    ctx.deepProductionImports.length +
    ctx.deepTestImports.length +
    ctx.jsToTsImports.length;

  return {
    packages,
    missingManifests,
    missingBarrels,
    packageGraph,
    cycles,
    deepProductionImports: ctx.deepProductionImports,
    deepTestImports: ctx.deepTestImports,
    jsToTsImports: ctx.jsToTsImports,
    ok: violationCount === 0,
  };
}

function appendReportSection(lines: string[], header: string, items: readonly string[]): void {
  if (items.length === 0) return;
  lines.push(`  ${header} (${items.length}):`);
  for (const item of items) {
    lines.push(`    - ${item}`);
  }
}

function formatDeepImportLine(item: DeepImportViolation): string {
  return `${item.file} -> ${item.specifier} (use packages/${item.targetPackage}/src/index.ts)`;
}

function formatReport(report: PackageBoundaryReport): string {
  if (report.ok) {
    return `Package boundary check passed: ${report.packages.length} packages, 0 cycles, 0 deep production imports, 0 deep test imports, 0 .js-to-.ts specifiers.`;
  }

  const lines: string[] = ['Package boundary check FAILED:'];
  if (report.missingManifests.length > 0) {
    lines.push(`  Missing package.json (${report.missingManifests.length}): ${report.missingManifests.join(', ')}`);
  }
  if (report.missingBarrels.length > 0) {
    lines.push(`  Missing src/index.ts (${report.missingBarrels.length}): ${report.missingBarrels.join(', ')}`);
  }
  appendReportSection(lines, 'Package cycles', report.cycles.map((cycle) => cycle.join(' -> ')));
  appendReportSection(lines, 'Deep cross-package production imports', report.deepProductionImports.map(formatDeepImportLine));
  appendReportSection(lines, 'Deep cross-package test imports', report.deepTestImports.map(formatDeepImportLine));
  appendReportSection(
    lines,
    '.js specifiers targeting .ts/.tsx files',
    report.jsToTsImports.map((item) => `${item.file} -> ${item.specifier} (target: ${item.resolvedTsTarget})`),
  );
  return lines.join('\n');
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  const repoRoot = fileURLToPath(new URL('../', import.meta.url));
  const report = analyzePackageBoundaries(repoRoot);
  const asJson = process.argv.includes('--json');
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReport(report));
  }
  if (!report.ok) {
    process.exitCode = 1;
  }
}
