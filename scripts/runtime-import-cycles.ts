import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

export interface RuntimeImportCycle {
  readonly members: readonly string[];
  readonly shortestPath: readonly string[];
}

export interface RuntimeImportCycleIssue {
  invariant: 'runtime-import-cycles';
  message: string;
}

const DEFAULT_SERVER_ROOTS: readonly string[] = ['src/server', 'r01'];
const TS_EXT = /\.(?:ts|tsx)$/;
const IGNORED_TS_EXT = /(?:\.(?:test|spec)\.(?:ts|tsx)|\.d\.ts)$/;
const SKIPPED_DIRS = new Set(['node_modules', '.git', 'dist', 'dist-server', '__tests__']);
const FROM_STATEMENT_RE = /(?:^|[;\n}])\s*(?:import|export)\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
const SIDE_EFFECT_IMPORT_RE = /(?:^|[;\n}])\s*import\s+['"]([^'"]+)['"]/g;

function normalizeRelPath(repositoryRoot: string, absolutePath: string): string {
  return relative(repositoryRoot, absolutePath).split(sep).join('/');
}

function isIncludedTsFile(entryName: string): boolean {
  if (!TS_EXT.test(entryName)) return false;
  return !IGNORED_TS_EXT.test(entryName);
}

function walkDirectory(dir: string, repositoryRoot: string, out: string[]): void {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIPPED_DIRS.has(entry.name)) continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkDirectory(fullPath, repositoryRoot, out);
    } else if (entry.isFile() && isIncludedTsFile(entry.name)) {
      out.push(normalizeRelPath(repositoryRoot, fullPath));
    }
  }
}

export function collectRuntimeCheckModules(
  repositoryRoot: string,
  scanRoots: readonly string[] = DEFAULT_SERVER_ROOTS,
): string[] {
  const files: string[] = [];
  for (const scanRoot of scanRoots) {
    const absRoot = join(repositoryRoot, scanRoot);
    if (!existsSync(absRoot)) continue;
    walkDirectory(absRoot, repositoryRoot, files);
  }
  files.sort();
  return files;
}

function skipLineComment(source: string, start: number): number {
  let i = start + 2;
  while (i < source.length && source[i] !== '\n') i += 1;
  return i;
}

function skipBlockComment(source: string, start: number): { nextIndex: number; preserved: string } {
  let i = start + 2;
  let preserved = ' ';
  while (i < source.length) {
    if (source[i] === '*' && source[i + 1] === '/') {
      return { nextIndex: i + 2, preserved };
    }
    if (source[i] === '\n') preserved += '\n';
    i += 1;
  }
  return { nextIndex: i, preserved };
}

function consumeQuotedLiteral(source: string, start: number, blankContents: boolean): { nextIndex: number; text: string } {
  const quote = source[start];
  let out = quote;
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') {
      out += blankContents ? '  ' : source.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === quote) {
      out += quote;
      return { nextIndex: i + 1, text: out };
    }
    out += blankContents && ch !== '\n' ? ' ' : ch;
    i += 1;
  }
  return { nextIndex: i, text: out };
}

export function stripCommentsAndTemplates(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      i = skipLineComment(source, i);
      continue;
    }
    if (ch === '/' && next === '*') {
      const skipped = skipBlockComment(source, i);
      out += skipped.preserved;
      i = skipped.nextIndex;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const literal = consumeQuotedLiteral(source, i, ch === '`');
      out += literal.text;
      i = literal.nextIndex;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function isTypeOnlyNamedClause(clause: string): boolean {
  if (!clause.startsWith('{') || !clause.endsWith('}')) return false;
  const specifiers = clause
    .slice(1, -1)
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (specifiers.length === 0) return true;
  return specifiers.every((specifier) => /^type\s+/.test(specifier));
}

export function isTypeOnlyClause(rawClause: string): boolean {
  const clause = rawClause.trim();
  if (/^type(?:\s|\{|\*)/.test(clause)) return true;
  return isTypeOnlyNamedClause(clause);
}

export function extractRuntimeSpecifiers(source: string): string[] {
  const cleaned = stripCommentsAndTemplates(source);
  const specifiers = new Set<string>();

  FROM_STATEMENT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FROM_STATEMENT_RE.exec(cleaned)) !== null) {
    if (isTypeOnlyClause(match[1])) continue;
    specifiers.add(match[2]);
  }

  SIDE_EFFECT_IMPORT_RE.lastIndex = 0;
  while ((match = SIDE_EFFECT_IMPORT_RE.exec(cleaned)) !== null) {
    specifiers.add(match[1]);
  }

  return [...specifiers].sort();
}

function buildResolutionCandidates(basePath: string): string[] {
  const candidates = [basePath, `${basePath}.ts`, `${basePath}.tsx`, join(basePath, 'index.ts'), join(basePath, 'index.tsx')];
  if (basePath.endsWith('.js') || basePath.endsWith('.jsx')) {
    const stem = basePath.replace(/\.(?:js|jsx)$/, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  }
  return candidates;
}

function resolveRelativeTarget(
  repositoryRoot: string,
  fromRelPath: string,
  specifier: string,
  knownModules: ReadonlySet<string>,
): string | null {
  if (!specifier.startsWith('.')) return null;
  const fromDir = dirname(join(repositoryRoot, fromRelPath));
  const basePath = resolve(fromDir, specifier);
  for (const candidate of buildResolutionCandidates(basePath)) {
    const rel = normalizeRelPath(repositoryRoot, candidate);
    if (knownModules.has(rel)) return rel;
  }
  return null;
}

export function buildRuntimeImportGraph(
  repositoryRoot: string,
  scanRoots: readonly string[] = DEFAULT_SERVER_ROOTS,
): Map<string, string[]> {
  const modules = collectRuntimeCheckModules(repositoryRoot, scanRoots);
  const knownModules = new Set(modules);
  const graph = new Map<string, string[]>();

  for (const relPath of modules) {
    const content = readFileSync(join(repositoryRoot, relPath), 'utf8');
    const targets = new Set<string>();
    for (const specifier of extractRuntimeSpecifiers(content)) {
      const target = resolveRelativeTarget(repositoryRoot, relPath, specifier, knownModules);
      if (target) targets.add(target);
    }
    graph.set(relPath, [...targets].sort());
  }

  return graph;
}

function findShortestCycleInScc(
  sccMembers: readonly string[],
  graph: ReadonlyMap<string, readonly string[]>,
): string[] {
  const memberSet = new Set(sccMembers);
  const start = sccMembers[0];
  const queue: string[] = [start];
  const parent = new Map<string, string>();
  const visited = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    const neighbors = (graph.get(current) ?? []).filter((next) => memberSet.has(next));
    for (const next of neighbors) {
      if (next === start) {
        return reconstructCyclePath(start, current, parent);
      }
      if (visited.has(next)) continue;
      visited.add(next);
      parent.set(next, current);
      queue.push(next);
    }
  }

  return [start, start];
}

function reconstructCyclePath(start: string, last: string, parent: ReadonlyMap<string, string>): string[] {
  const path: string[] = [start];
  let cursor: string | undefined = last;
  while (cursor && cursor !== start) {
    path.push(cursor);
    cursor = parent.get(cursor);
  }
  path.push(start);
  path.reverse();
  return path;
}

interface TarjanState {
  nextIndex: number;
  indices: Map<string, number>;
  lowlinks: Map<string, number>;
  onStack: Set<string>;
  stack: string[];
  sccs: string[][];
}

function popStronglyConnectedComponent(node: string, state: TarjanState): string[] {
  const component: string[] = [];
  while (state.stack.length > 0) {
    const member = state.stack.pop()!;
    state.onStack.delete(member);
    component.push(member);
    if (member === node) break;
  }
  component.sort();
  return component;
}

function tarjanVisit(
  node: string,
  graph: ReadonlyMap<string, readonly string[]>,
  state: TarjanState,
): void {
  state.indices.set(node, state.nextIndex);
  state.lowlinks.set(node, state.nextIndex);
  state.nextIndex += 1;
  state.stack.push(node);
  state.onStack.add(node);

  const neighbors = graph.get(node) ?? [];
  for (const neighbor of neighbors) {
    if (!state.indices.has(neighbor)) {
      tarjanVisit(neighbor, graph, state);
      state.lowlinks.set(node, Math.min(state.lowlinks.get(node)!, state.lowlinks.get(neighbor)!));
    } else if (state.onStack.has(neighbor)) {
      state.lowlinks.set(node, Math.min(state.lowlinks.get(node)!, state.indices.get(neighbor)!));
    }
  }

  if (state.lowlinks.get(node) !== state.indices.get(node)) return;
  const component = popStronglyConnectedComponent(node, state);
  const isSelfLoop = component.length === 1 && neighbors.includes(node);
  if (component.length > 1 || isSelfLoop) {
    state.sccs.push(component);
  }
}

export function findRuntimeImportCycles(
  graph: ReadonlyMap<string, readonly string[]>,
): RuntimeImportCycle[] {
  const state: TarjanState = {
    nextIndex: 0,
    indices: new Map(),
    lowlinks: new Map(),
    onStack: new Set(),
    stack: [],
    sccs: [],
  };

  for (const node of [...graph.keys()].sort()) {
    if (!state.indices.has(node)) {
      tarjanVisit(node, graph, state);
    }
  }

  return state.sccs
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map((members) => ({
      members,
      shortestPath: findShortestCycleInScc(members, graph),
    }));
}

export function checkRuntimeImportCycles(
  repositoryRoot: string,
  scanRoots: readonly string[] = DEFAULT_SERVER_ROOTS,
): RuntimeImportCycleIssue[] {
  const graph = buildRuntimeImportGraph(repositoryRoot, scanRoots);
  const cycles = findRuntimeImportCycles(graph);

  return cycles.map((cycle) => ({
    invariant: 'runtime-import-cycles',
    message: `Runtime import cycle detected (${cycle.members.length} module(s) in SCC): ${cycle.shortestPath.join(' -> ')}`,
  }));
}
