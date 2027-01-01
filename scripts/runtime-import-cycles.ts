import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix, relative, sep } from 'node:path';

export interface RuntimeImportCycleIssue {
  invariant: 'runtime-import-cycle-budget';
  message: string;
}

export type RuntimeImportCycleBaseline = Readonly<Record<string, readonly string[]>>;

/**
 * Versioned strictly shrinking baseline of pre-existing static ESM runtime
 * import SCCs. Core persistence (`src/server/repository.ts`) and writer-fencing
 * (`src/server/writer-authority.ts`) modules are intentionally excluded and
 * must remain acyclic. Entries may only shrink or be removed; any new SCC,
 * growth of an existing SCC, or stale entry fails `hygiene:check` / `lint`.
 */
export const RUNTIME_IMPORT_CYCLE_BASELINE: RuntimeImportCycleBaseline = Object.freeze({
  'server-production-issue-layout': Object.freeze([
    'src/server/agent-layout.ts',
    'src/server/editorial-reconciliation.ts',
    'src/server/issue-image-plan.ts',
    'src/server/issue-template-ranking.ts',
    'src/server/neon106/agent-layout-helpers.ts',
    'src/server/neon106/issue-image-plan-helpers.ts',
    'src/server/overflow-composition-profile.ts',
    'src/server/production/issue.ts',
    'src/server/production/neon106/native-run-stages.ts',
    'src/server/production/neon106/retouched-layout-helpers.ts',
    'src/server/production/neon106/run-storage.ts',
    'src/server/production/revision-alignment.ts',
    'src/server/recurring-openings.ts',
    'src/server/template-remainders.ts',
    'src/server/template-story-slots.ts',
  ]),
  'packages-idml-core-composer': Object.freeze([
    'packages/idml-core/src/composer/index.ts',
    'packages/idml-core/src/composer/multi-frame.ts',
    'packages/idml-core/src/composer/r10/archive-emitter.ts',
    'packages/idml-core/src/composer/r10/session-checks.ts',
    'packages/idml-core/src/index.ts',
    'packages/idml-core/src/r08/story-classification.ts',
  ]),
  'packages-issue-planner-core': Object.freeze([
    'packages/issue-planner/src/budget-optimizer.ts',
    'packages/issue-planner/src/design-dna-adapter.ts',
    'packages/issue-planner/src/index.ts',
    'packages/issue-planner/src/saved-plan-schedule.ts',
    'packages/issue-planner/src/whole-issue-planner-helpers.ts',
    'packages/issue-planner/src/whole-issue-planner.ts',
  ]),
  'packages-native-bridge-host-lock': Object.freeze([
    'packages/native-bridge/src/appleevent-runner.ts',
    'packages/native-bridge/src/durable-host-lock.ts',
    'packages/native-bridge/src/r04/goal-a-task-02-experiment.ts',
  ]),
  'server-production-neon106-stage-loop': Object.freeze([
    'src/server/production/neon106/native-stage-executor.ts',
    'src/server/production/neon106/native-word-layout.ts',
    'src/server/production/neon106/run-step-helpers.ts',
  ]),
  'packages-docx-core-preservation': Object.freeze([
    'packages/docx-core/src/index.ts',
    'packages/docx-core/src/preservation.ts',
  ]),
  'packages-docx-core-ooxml-traversal': Object.freeze([
    'packages/docx-core/src/ooxml-table-traversal.ts',
    'packages/docx-core/src/ooxml-traversal.ts',
  ]),
  'packages-idml-core-xml-emission': Object.freeze([
    'packages/idml-core/src/composer/r09/neon106/xml-emission-helpers.ts',
    'packages/idml-core/src/composer/r09/xml-emission.ts',
  ]),
  'client-composer-preflight': Object.freeze([
    'src/components/composerModel.ts',
    'src/components/composerOverflowPreflight.ts',
  ]),
  'server-word-template-transfer': Object.freeze([
    'src/server/neon106/word-transfer-xml.ts',
    'src/server/word-template-transfer.ts',
  ]),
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

const PRODUCTION_TS_FILE_EXT = /\.(?:ts|tsx)$/;
const TEST_TS_FILE_EXT = /\.(?:test|spec)\.(?:ts|tsx)$/;
const DECLARATION_TS_FILE_EXT = /\.d\.ts$/;

const FROM_STATEMENT_RE = /(?:^|[;\n])\s*(?:import|export)\s+(?:(type)\s+)?([^;'"]*?)\s+from\s+['"]([^'"]+)['"]/g;
const SIDE_EFFECT_IMPORT_RE = /(?:^|[;\n])\s*import\s+['"]([^'"]+)['"]/g;

function isQuoteChar(ch: string): boolean {
  return ch === "'" || ch === '"' || ch === '`';
}

function advancePastString(source: string, startIndex: number): number {
  const quote = source[startIndex];
  let index = startIndex + 1;
  while (index < source.length) {
    const ch = source[index];
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (ch === quote) {
      return index + 1;
    }
    index += 1;
  }
  return source.length;
}

function advancePastLineComment(source: string, startIndex: number): number {
  let index = startIndex + 2;
  while (index < source.length && source[index] !== '\n') {
    index += 1;
  }
  return index;
}

function advancePastBlockComment(source: string, startIndex: number): number {
  let index = startIndex + 2;
  while (index + 1 < source.length) {
    if (source[index] === '*' && source[index + 1] === '/') {
      return index + 2;
    }
    index += 1;
  }
  return source.length;
}

export function stripCommentsForImportScan(source: string): string {
  let out = '';
  let index = 0;

  while (index < source.length) {
    const ch = source[index];
    const next = source[index + 1];

    if (isQuoteChar(ch)) {
      const end = advancePastString(source, index);
      out += source.slice(index, end);
      index = end;
      continue;
    }

    if (ch === '/' && next === '/') {
      index = advancePastLineComment(source, index);
      continue;
    }

    if (ch === '/' && next === '*') {
      index = advancePastBlockComment(source, index);
      continue;
    }

    out += ch;
    index += 1;
  }

  return out;
}

function isTypeOnlyNamedClause(clause: string): boolean {
  if (!clause.startsWith('{') || !clause.endsWith('}')) return false;
  const items = clause
    .slice(1, -1)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (items.length === 0) return false;
  return items.every((item) => /^type\s+/.test(item));
}

function collectFromStatementRelativeImports(clean: string, specifiers: Set<string>): void {
  FROM_STATEMENT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FROM_STATEMENT_RE.exec(clean)) !== null) {
    const isTypeStatement = Boolean(match[1]);
    const clause = match[2].trim();
    const specifier = match[3];
    if (isTypeStatement || !specifier.startsWith('.')) continue;
    if (isTypeOnlyNamedClause(clause)) continue;
    specifiers.add(specifier);
  }
}

function collectSideEffectRelativeImports(clean: string, specifiers: Set<string>): void {
  SIDE_EFFECT_IMPORT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SIDE_EFFECT_IMPORT_RE.exec(clean)) !== null) {
    const specifier = match[1];
    if (specifier.startsWith('.')) specifiers.add(specifier);
  }
}

export function extractStaticRuntimeRelativeImports(source: string): string[] {
  const clean = stripCommentsForImportScan(source);
  const specifiers = new Set<string>();
  collectFromStatementRelativeImports(clean, specifiers);
  collectSideEffectRelativeImports(clean, specifiers);
  return [...specifiers].sort();
}

function isSkippedProductionDir(relPath: string, entryName: string): boolean {
  if (SKIPPED_DIRS.has(entryName)) return true;
  if (relPath === 'tests' || relPath === 'e2e') return true;
  return entryName === '__tests__';
}

function isProductionTsFileName(entryName: string): boolean {
  if (!PRODUCTION_TS_FILE_EXT.test(entryName)) return false;
  if (TEST_TS_FILE_EXT.test(entryName)) return false;
  return !DECLARATION_TS_FILE_EXT.test(entryName);
}

function collectProductionTsModules(repositoryRoot: string): string[] {
  const files: string[] = [];

  function walk(dir: string): void {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      const relPath = relative(repositoryRoot, fullPath).split(sep).join('/');
      if (entry.isDirectory()) {
        if (!isSkippedProductionDir(relPath, entry.name)) walk(fullPath);
      } else if (entry.isFile() && isProductionTsFileName(entry.name)) {
        files.push(relPath);
      }
    }
  }

  walk(repositoryRoot);
  files.sort();
  return files;
}

function resolveRelativeTsImport(
  fromRelPath: string,
  specifier: string,
  knownFiles: ReadonlySet<string>,
): string | null {
  const normalized = posix.normalize(posix.join(dirname(fromRelPath).split(sep).join('/'), specifier));
  const candidates = [
    normalized,
    normalized.replace(/\.js$/, '.ts'),
    normalized.replace(/\.js$/, '.tsx'),
    `${normalized}.ts`,
    `${normalized}.tsx`,
    `${normalized}/index.ts`,
    `${normalized}/index.tsx`,
  ];

  for (const candidate of candidates) {
    if (knownFiles.has(candidate)) return candidate;
  }
  return null;
}

function buildImportGraph(repositoryRoot: string, files: readonly string[]): Map<string, string[]> {
  const knownFiles = new Set(files);
  const adjacency = new Map<string, string[]>();

  for (const relPath of files) {
    const source = readFileSync(join(repositoryRoot, relPath), 'utf8');
    const targets = new Set<string>();
    for (const specifier of extractStaticRuntimeRelativeImports(source)) {
      const resolved = resolveRelativeTsImport(relPath, specifier, knownFiles);
      if (resolved) targets.add(resolved);
    }
    adjacency.set(relPath, [...targets].sort());
  }

  return adjacency;
}

interface TarjanState {
  nextIndex: number;
  indices: Map<string, number>;
  lowlink: Map<string, number>;
  onStack: Set<string>;
  stack: string[];
  cycles: string[][];
}

function popSccComponent(state: TarjanState, rootNode: string): string[] {
  const component: string[] = [];
  let node = '';
  while (node !== rootNode) {
    node = state.stack.pop()!;
    state.onStack.delete(node);
    component.push(node);
  }
  component.sort();
  return component;
}

function visitTarjanNode(
  node: string,
  adjacency: ReadonlyMap<string, readonly string[]>,
  state: TarjanState,
): void {
  state.indices.set(node, state.nextIndex);
  state.lowlink.set(node, state.nextIndex);
  state.nextIndex += 1;
  state.stack.push(node);
  state.onStack.add(node);

  const neighbors = adjacency.get(node) ?? [];
  for (const target of neighbors) {
    if (!state.indices.has(target)) {
      visitTarjanNode(target, adjacency, state);
      const nextLow = Math.min(state.lowlink.get(node)!, state.lowlink.get(target)!);
      state.lowlink.set(node, nextLow);
    } else if (state.onStack.has(target)) {
      const nextLow = Math.min(state.lowlink.get(node)!, state.indices.get(target)!);
      state.lowlink.set(node, nextLow);
    }
  }

  if (state.lowlink.get(node) !== state.indices.get(node)) return;

  const component = popSccComponent(state, node);
  const isSelfLoop = component.length === 1 && neighbors.includes(node);
  if (component.length > 1 || isSelfLoop) {
    state.cycles.push(component);
  }
}

export function findRuntimeImportCycles(repositoryRoot: string): string[][] {
  const files = collectProductionTsModules(repositoryRoot);
  const adjacency = buildImportGraph(repositoryRoot, files);
  const state: TarjanState = {
    nextIndex: 0,
    indices: new Map(),
    lowlink: new Map(),
    onStack: new Set(),
    stack: [],
    cycles: [],
  };

  for (const file of files) {
    if (!state.indices.has(file)) {
      visitTarjanNode(file, adjacency, state);
    }
  }

  state.cycles.sort((a, b) => b.length - a.length || a[0]!.localeCompare(b[0]!));
  return state.cycles;
}

interface BaselineEntrySets {
  readonly id: string;
  readonly members: readonly string[];
  readonly memberSet: ReadonlySet<string>;
}

function findOverlappingBaselines(
  cycle: readonly string[],
  entries: readonly BaselineEntrySets[],
): BaselineEntrySets[] {
  return entries.filter((entry) => cycle.some((member) => entry.memberSet.has(member)));
}

function evaluateActiveCycle(
  cycle: readonly string[],
  entries: readonly BaselineEntrySets[],
  matchedBaselineIds: Set<string>,
): RuntimeImportCycleIssue | null {
  const overlapping = findOverlappingBaselines(cycle, entries);
  if (overlapping.length === 0) {
    return {
      invariant: 'runtime-import-cycle-budget',
      message: `Unlisted runtime import cycle (${cycle.length} modules): ${cycle.join(' <-> ')}.`,
    };
  }

  for (const entry of overlapping) {
    matchedBaselineIds.add(entry.id);
  }

  const subsetMatch = overlapping.find((entry) => cycle.every((member) => entry.memberSet.has(member)));
  if (subsetMatch) return null;

  const primary = overlapping[0]!;
  const added = cycle.filter((member) => !primary.memberSet.has(member));
  return {
    invariant: 'runtime-import-cycle-budget',
    message: `Allowlisted runtime import cycle "${primary.id}" grew to ${cycle.length} modules (baseline ceiling: ${primary.members.length}); added: ${added.join(', ')}.`,
  };
}

function collectActiveCycleIssues(
  activeCycles: readonly string[][],
  entries: readonly BaselineEntrySets[],
  matchedBaselineIds: Set<string>,
): RuntimeImportCycleIssue[] {
  const issues: RuntimeImportCycleIssue[] = [];
  for (const cycle of activeCycles) {
    const issue = evaluateActiveCycle(cycle, entries, matchedBaselineIds);
    if (issue) issues.push(issue);
  }
  return issues;
}

function collectStaleBaselineIssues(
  entries: readonly BaselineEntrySets[],
  matchedBaselineIds: ReadonlySet<string>,
): RuntimeImportCycleIssue[] {
  const issues: RuntimeImportCycleIssue[] = [];
  for (const entry of entries) {
    if (matchedBaselineIds.has(entry.id)) continue;
    issues.push({
      invariant: 'runtime-import-cycle-budget',
      message: `Stale runtime import cycle baseline "${entry.id}" (${entry.members.length} modules) no longer matches any active cycle; remove it to tighten the budget.`,
    });
  }
  return issues;
}

export function checkRuntimeImportCycleBudget(
  repositoryRoot: string,
  baseline: RuntimeImportCycleBaseline = RUNTIME_IMPORT_CYCLE_BASELINE,
): RuntimeImportCycleIssue[] {
  const activeCycles = findRuntimeImportCycles(repositoryRoot);
  const entries: BaselineEntrySets[] = Object.entries(baseline).map(([id, members]) => ({
    id,
    members,
    memberSet: new Set(members),
  }));
  const matchedBaselineIds = new Set<string>();

  return [
    ...collectActiveCycleIssues(activeCycles, entries, matchedBaselineIds),
    ...collectStaleBaselineIssues(entries, matchedBaselineIds),
  ];
}
