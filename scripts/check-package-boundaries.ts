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

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (entry.isFile() && SOURCE_FILE_RE.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Strips single-line (`// ...`) and block (`/* ... *\/`) comments while preserving
 * string literals so commented-out imports never produce false positives.
 */
function stripCommentsPreservingStrings(source: string): string {
  let out = '';
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = source[i];
        out += c;
        if (c === '\\' && i + 1 < len) {
          i += 1;
          out += source[i];
        } else if (c === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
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

export function analyzePackageBoundaries(repositoryRoot: string): PackageBoundaryReport {
  const packagesDir = path.join(repositoryRoot, 'packages');
  const packages = fs.existsSync(packagesDir)
    ? fs.readdirSync(packagesDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort()
    : [];

  const missingManifests: string[] = [];
  const missingBarrels: string[] = [];
  for (const pkg of packages) {
    if (!fs.existsSync(path.join(packagesDir, pkg, 'package.json'))) missingManifests.push(pkg);
    if (!fs.existsSync(path.join(packagesDir, pkg, 'src', 'index.ts'))) missingBarrels.push(pkg);
  }

  const scanTargets = [
    ...walkSourceFiles(path.join(repositoryRoot, 'packages')),
    ...walkSourceFiles(path.join(repositoryRoot, 'src')),
    ...walkSourceFiles(path.join(repositoryRoot, 'tools')),
    ...walkSourceFiles(path.join(repositoryRoot, 'scripts')),
    ...walkSourceFiles(path.join(repositoryRoot, 'tests')),
  ];
  const rootServer = path.join(repositoryRoot, 'server.ts');
  if (fs.existsSync(rootServer)) scanTargets.push(rootServer);

  const graph = new Map<string, Set<string>>(packages.map((pkg) => [pkg, new Set<string>()]));
  const deepProductionImports: DeepImportViolation[] = [];
  const deepTestImports: DeepImportViolation[] = [];
  const jsToTsImports: JsToTsViolation[] = [];

  for (const filePath of scanTargets) {
    const relFile = toPosix(path.relative(repositoryRoot, filePath));
    const sourcePkg = getPackageName(relFile);
    const fileIsTest = isTestFile(relFile);
    const sourceText = fs.readFileSync(filePath, 'utf8');
    const specifiers = extractRelativeSpecifiers(sourceText);

    for (const specifier of specifiers) {
      const resolvedAbs = path.resolve(path.dirname(filePath), specifier);
      const resolvedRel = toPosix(path.relative(repositoryRoot, resolvedAbs));

      if (specifier.endsWith('.js')) {
        const tsCandidate = resolvedAbs.slice(0, -3) + '.ts';
        const tsxCandidate = resolvedAbs.slice(0, -3) + '.tsx';
        if (fs.existsSync(tsCandidate) || fs.existsSync(tsxCandidate)) {
          const resolvedTsTarget = toPosix(
            path.relative(repositoryRoot, fs.existsSync(tsCandidate) ? tsCandidate : tsxCandidate),
          );
          jsToTsImports.push({ file: relFile, specifier, resolvedTsTarget, isTest: fileIsTest });
        }
      }

      const normalizedRel = resolvedRel.replace(/\.js$/, '.ts');
      const targetPkg = getPackageName(normalizedRel);
      if (targetPkg && targetPkg !== sourcePkg) {
        if (sourcePkg && !fileIsTest) {
          graph.get(sourcePkg)?.add(targetPkg);
        }
        const barrelPath = `packages/${targetPkg}/src/index.ts`;
        if (normalizedRel !== barrelPath) {
          const violation: DeepImportViolation = {
            file: relFile,
            specifier,
            targetPackage: targetPkg,
            resolvedTarget: resolvedRel,
            isTest: fileIsTest,
          };
          if (fileIsTest) deepTestImports.push(violation);
          else deepProductionImports.push(violation);
        }
      }
    }
  }

  const cycles = findElementaryCycles(packages, graph);
  const packageGraph: Record<string, readonly string[]> = {};
  for (const pkg of packages) {
    packageGraph[pkg] = [...(graph.get(pkg) ?? [])].sort();
  }

  const ok =
    missingManifests.length === 0 &&
    missingBarrels.length === 0 &&
    cycles.length === 0 &&
    deepProductionImports.length === 0 &&
    deepTestImports.length === 0 &&
    jsToTsImports.length === 0;

  return {
    packages,
    missingManifests,
    missingBarrels,
    packageGraph,
    cycles,
    deepProductionImports,
    deepTestImports,
    jsToTsImports,
    ok,
  };
}

function formatReport(report: PackageBoundaryReport): string {
  const lines: string[] = [];
  if (report.ok) {
    lines.push(
      `Package boundary check passed: ${report.packages.length} packages, 0 cycles, 0 deep production imports, 0 deep test imports, 0 .js-to-.ts specifiers.`,
    );
    return lines.join('\n');
  }

  lines.push('Package boundary check FAILED:');
  if (report.missingManifests.length > 0) {
    lines.push(`  Missing package.json (${report.missingManifests.length}): ${report.missingManifests.join(', ')}`);
  }
  if (report.missingBarrels.length > 0) {
    lines.push(`  Missing src/index.ts (${report.missingBarrels.length}): ${report.missingBarrels.join(', ')}`);
  }
  if (report.cycles.length > 0) {
    lines.push(`  Package cycles (${report.cycles.length}):`);
    for (const cycle of report.cycles) lines.push(`    - ${cycle.join(' -> ')}`);
  }
  if (report.deepProductionImports.length > 0) {
    lines.push(`  Deep cross-package production imports (${report.deepProductionImports.length}):`);
    for (const item of report.deepProductionImports) {
      lines.push(`    - ${item.file} -> ${item.specifier} (use packages/${item.targetPackage}/src/index.ts)`);
    }
  }
  if (report.deepTestImports.length > 0) {
    lines.push(`  Deep cross-package test imports (${report.deepTestImports.length}):`);
    for (const item of report.deepTestImports) {
      lines.push(`    - ${item.file} -> ${item.specifier} (use packages/${item.targetPackage}/src/index.ts)`);
    }
  }
  if (report.jsToTsImports.length > 0) {
    lines.push(`  .js specifiers targeting .ts/.tsx files (${report.jsToTsImports.length}):`);
    for (const item of report.jsToTsImports) {
      lines.push(`    - ${item.file} -> ${item.specifier} (target: ${item.resolvedTsTarget})`);
    }
  }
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
