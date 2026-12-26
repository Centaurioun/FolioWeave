import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const GAP = 1n << 2048n;
const PAGE_SIZE = 50;
const UNRELATED_PROJECTS = 10;
const UNRELATED_SIZE = 100;
const DEFAULT_OPERATIONS = 1_000;
const STRATEGIES = ['sorted', 'sortOnRead'];
const RATIOS = ['99:1', '90:10', '50:50'];
const POSITIONS = ['head', 'middle', 'tail'];
const SIZES = [100, 1_000, 10_000];

const makePlan = (planId, projectId, rank, version = 1) => ({
  planId,
  projectId,
  rank,
  version,
  issueTitle: `Synthetic ${planId}`,
});

const comparePlans = (left, right, counters) => {
  counters.comparisons++;
  if (left.rank < right.rank) return -1;
  if (left.rank > right.rank) return 1;
  return left.planId.localeCompare(right.planId);
};

const compareIds = (left, right, records, counters) => {
  counters.mapProbes += 2;
  return comparePlans(records.get(left), records.get(right), counters);
};

const emptyCounters = () => ({
  mapProbes: 0,
  recordVisits: 0,
  comparisons: 0,
  binarySearchSteps: 0,
  arrayEntriesShifted: 0,
  entriesCopied: 0,
  recordsCloned: 0,
  serializedBytes: 0,
});

const deltaCounters = (after, before) => Object.fromEntries(
  Object.keys(after).map((key) => [key, after[key] - before[key]]),
);

const publicPlan = (plan) => ({
  planId: plan.planId,
  projectId: plan.projectId,
  version: plan.version,
  issueTitle: plan.issueTitle,
});

const makePage = (items, total, cursor, limit) => ({
  items,
  total,
  nextCursor: cursor + items.length < total ? cursor + items.length : null,
  pageSize: limit,
});

function validatePage(cursor, limit) {
  if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('PAGE_REQUEST_INVALID');
  }
}

export function createMixedFixture(selectedCount, unrelatedProjects = UNRELATED_PROJECTS, unrelatedSize = UNRELATED_SIZE) {
  const rows = [];
  for (let index = 0; index < selectedCount; index++) {
    rows.push(makePlan(`selected-${String(index).padStart(8, '0')}`, 'selected', BigInt(index + 1) * GAP));
  }
  for (let project = 0; project < unrelatedProjects; project++) {
    for (let index = 0; index < unrelatedSize; index++) {
      rows.push(makePlan(`other-${String(project).padStart(4, '0')}-${String(index).padStart(6, '0')}`,
        `other-${project}`, BigInt(index + 1) * GAP));
    }
  }
  return rows;
}

function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function insertionRank(sortedPlans, position) {
  if (position === 'head') return sortedPlans[0].rank - GAP;
  if (position === 'tail') return sortedPlans.at(-1).rank + GAP;
  const index = Math.floor(sortedPlans.length / 2);
  const left = sortedPlans[index - 1].rank;
  const right = sortedPlans[index].rank;
  const rank = (left + right) / 2n;
  if (rank <= left || rank >= right) throw new Error('ORDER_KEY_GAP_EXHAUSTED');
  return rank;
}

const positionedIndex = (length, position) => position === 'head'
  ? 0
  : position === 'tail' ? length - 1 : Math.floor((length - 1) / 2);

// Build one deterministic operation trace against a simple reference model. The generated
// order keys are part of the incoming mutation, so benchmark timing measures storage/index
// work rather than an unreported key-allocation policy.
export function createMixedTrace({ selectedCount, ratio, position, seed, operationCount = DEFAULT_OPERATIONS }) {
  if (!RATIOS.includes(ratio) || !POSITIONS.includes(position)) throw new Error('SCENARIO_INVALID');
  const [readsPer, writesPer] = ratio.split(':').map(Number);
  if (readsPer + writesPer !== 100 || operationCount % 100 !== 0) throw new Error('OPERATION_COUNT_MUST_BE_DIVISIBLE_BY_100');
  const operations = [];
  const readCount = operationCount * readsPer / 100;
  const mutationCount = operationCount - readCount;
  for (let index = 0; index < readCount; index++) operations.push({ type: 'read' });
  const insertCount = Math.ceil(mutationCount / 3);
  const updateCount = Math.floor(mutationCount / 3);
  const deleteCount = mutationCount - insertCount - updateCount;
  for (let index = 0; index < insertCount; index++) operations.push({ type: 'insert', position });
  for (let index = 0; index < updateCount; index++) operations.push({ type: 'update', position });
  for (let index = 0; index < deleteCount; index++) operations.push({ type: 'delete', position });

  const random = makeRandom(seed);
  for (let index = operations.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [operations[index], operations[other]] = [operations[other], operations[index]];
  }

  const state = createMixedFixture(selectedCount, 0, 0).sort((a, b) => comparePlans(a, b, emptyCounters()));
  let nextId = 0;
  for (const operation of operations) {
    if (operation.type === 'read') {
      operation.cursor = Math.floor(random() * Math.max(1, state.length));
      continue;
    }
    if (operation.type === 'insert') {
      const rank = insertionRank(state, operation.position);
      const plan = makePlan(`generated-${String(nextId++).padStart(8, '0')}`, 'selected', rank);
      operation.plan = plan;
      state.push(plan);
      state.sort((a, b) => comparePlans(a, b, emptyCounters()));
      continue;
    }
    const targetIndex = positionedIndex(state.length, operation.position);
    const target = state[targetIndex];
    if (!target) throw new Error('TRACE_TARGET_MISSING');
    operation.planId = target.planId;
    if (operation.type === 'update') {
      operation.version = target.version + 1;
      target.version = operation.version;
    } else {
      state.splice(targetIndex, 1);
    }
  }
  return { operations, expectedFinal: state.map(publicPlan) };
}

class BaseStrategy {
  constructor(records) {
    this.counters = emptyCounters();
    this.byProject = new Map();
    for (const record of records) {
      let bucket = this.byProject.get(record.projectId);
      if (!bucket) { bucket = new Map(); this.byProject.set(record.projectId, bucket); }
      bucket.set(record.planId, structuredClone(record));
    }
  }

  apply(operation) {
    if (operation.type === 'read') return this.page('selected', operation.cursor, PAGE_SIZE);
    const bucket = this.byProject.get('selected');
    this.counters.mapProbes++;
    if (!bucket) throw new Error('PROJECT_MISSING');
    if (operation.type === 'insert') {
      this.counters.mapProbes++;
      if (bucket.has(operation.plan.planId)) throw new Error('DUPLICATE_PLAN');
      bucket.set(operation.plan.planId, structuredClone(operation.plan));
      this.counters.recordsCloned++;
      return;
    }
    const old = bucket.get(operation.planId);
    this.counters.mapProbes++;
    if (!old) throw new Error('PLAN_MISSING');
    this.counters.recordVisits++;
    if (operation.type === 'update') {
      bucket.set(operation.planId, { ...old, version: operation.version });
      this.counters.recordsCloned++;
      return;
    }
    bucket.delete(operation.planId);
  }

  snapshot() {
    const bucket = this.byProject.get('selected');
    return [...(bucket?.values() ?? [])]
      .sort((a, b) => comparePlans(a, b, emptyCounters())).map(publicPlan);
  }
}

export class MixedSortedBuckets extends BaseStrategy {
  constructor(records) {
    super(records);
    this.idsByProject = new Map();
    for (const [projectId, bucket] of this.byProject) {
      this.idsByProject.set(projectId, [...bucket.values()].sort((a, b) => comparePlans(a, b, emptyCounters())).map((plan) => plan.planId));
    }
  }

  apply(operation) {
    if (operation.type === 'read') return this.page('selected', operation.cursor, PAGE_SIZE);
    const bucket = this.byProject.get('selected');
    const ids = this.idsByProject.get('selected');
    this.counters.mapProbes += 2;
    if (!bucket || !ids) throw new Error('PROJECT_MISSING');
    if (operation.type === 'insert') {
      this.counters.mapProbes++;
      if (bucket.has(operation.plan.planId)) throw new Error('DUPLICATE_PLAN');
      let low = 0, high = ids.length;
      while (low < high) {
        this.counters.binarySearchSteps++;
        const mid = (low + high) >>> 1;
        const other = bucket.get(ids[mid]);
        this.counters.mapProbes++;
        this.counters.recordVisits++;
        if (comparePlans(other, operation.plan, this.counters) < 0) low = mid + 1;
        else high = mid;
      }
      this.counters.arrayEntriesShifted += ids.length - low;
      ids.splice(low, 0, operation.plan.planId);
      bucket.set(operation.plan.planId, structuredClone(operation.plan));
      this.counters.recordsCloned++;
      return;
    }
    const old = bucket.get(operation.planId);
    this.counters.mapProbes++;
    if (!old) throw new Error('PLAN_MISSING');
    this.counters.recordVisits++;
    if (operation.type === 'update') {
      bucket.set(operation.planId, { ...old, version: operation.version });
      this.counters.recordsCloned++;
      return;
    }
    let low = 0, high = ids.length;
    while (low < high) {
      this.counters.binarySearchSteps++;
      const mid = (low + high) >>> 1;
      const other = bucket.get(ids[mid]);
      this.counters.mapProbes++;
      this.counters.recordVisits++;
      if (comparePlans(other, old, this.counters) < 0) low = mid + 1;
      else high = mid;
    }
    if (ids[low] !== operation.planId) throw new Error('INDEX_ENTRY_MISSING');
    this.counters.arrayEntriesShifted += ids.length - low - 1;
    ids.splice(low, 1);
    bucket.delete(operation.planId);
  }

  page(projectId, cursor, limit) {
    validatePage(cursor, limit);
    const bucket = this.byProject.get(projectId);
    const ids = this.idsByProject.get(projectId) ?? [];
    this.counters.mapProbes += 2;
    const selectedIds = ids.slice(cursor, cursor + limit);
    this.counters.entriesCopied += selectedIds.length;
    const items = selectedIds.map((id) => {
      this.counters.mapProbes++;
      this.counters.recordVisits++;
      this.counters.recordsCloned++;
      return publicPlan(bucket.get(id));
    });
    const response = makePage(items, ids.length, cursor, limit);
    const bytes = Buffer.byteLength(JSON.stringify(response));
    this.counters.serializedBytes += bytes;
    return response;
  }
}

export class MixedSortOnRead extends BaseStrategy {
  page(projectId, cursor, limit) {
    validatePage(cursor, limit);
    const bucket = this.byProject.get(projectId);
    this.counters.mapProbes++;
    const all = [...(bucket?.values() ?? [])];
    this.counters.entriesCopied += all.length;
    this.counters.recordVisits += all.length;
    all.sort((a, b) => comparePlans(a, b, this.counters));
    const selected = all.slice(cursor, cursor + limit);
    this.counters.entriesCopied += selected.length;
    this.counters.recordsCloned += selected.length;
    const response = makePage(selected.map(publicPlan), all.length, cursor, limit);
    const bytes = Buffer.byteLength(JSON.stringify(response));
    this.counters.serializedBytes += bytes;
    return response;
  }
}

function referencePage(records, cursor) {
  const selected = records.slice(cursor, cursor + PAGE_SIZE).map(publicPlan);
  return makePage(selected, records.length, cursor, PAGE_SIZE);
}

export function validateStrategyAgainstOracle(Strategy, fixture, operations, expectedFinal) {
  const strategy = new Strategy(fixture);
  const reference = fixture.filter((plan) => plan.projectId === 'selected')
    .map((plan) => structuredClone(plan)).sort((a, b) => comparePlans(a, b, emptyCounters()));
  for (const operation of operations) {
    if (operation.type === 'read') {
      const expected = referencePage(reference, operation.cursor);
      const actual = strategy.apply(operation);
      if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('ORACLE_PAGE_MISMATCH');
      continue;
    }
    strategy.apply(operation);
    if (operation.type === 'insert') reference.push(structuredClone(operation.plan));
    else if (operation.type === 'update') {
      const plan = reference.find((item) => item.planId === operation.planId);
      if (!plan) throw new Error('ORACLE_UPDATE_TARGET_MISSING');
      plan.version = operation.version;
    } else {
      const index = reference.findIndex((item) => item.planId === operation.planId);
      if (index < 0) throw new Error('ORACLE_DELETE_TARGET_MISSING');
      reference.splice(index, 1);
    }
    reference.sort((a, b) => comparePlans(a, b, emptyCounters()));
    if (JSON.stringify(strategy.snapshot()) !== JSON.stringify(reference.map(publicPlan))) throw new Error('ORACLE_STATE_MISMATCH');
  }
  if (JSON.stringify(reference.map(publicPlan)) !== JSON.stringify(expectedFinal)) throw new Error('TRACE_FINAL_MISMATCH');
  return true;
}

const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(values.length * p) - 1)];
const summarize = (values) => ({
  count: values.length,
  p50Ms: +percentile(values, 0.5).toFixed(4),
  p95Ms: +percentile(values, 0.95).toFixed(4),
  meanMs: +(values.reduce((total, value) => total + value, 0) / values.length).toFixed(4),
});

function runChild(strategyName, config) {
  const fixture = createMixedFixture(config.selectedCount);
  const trace = createMixedTrace(config);
  const Strategy = strategyName === 'sorted' ? MixedSortedBuckets : MixedSortOnRead;
  validateStrategyAgainstOracle(Strategy, fixture, trace.operations, trace.expectedFinal);

  if (global.gc) global.gc();
  const memoryBefore = process.memoryUsage();
  const initStart = performance.now();
  const strategy = new Strategy(fixture);
  const initializationMs = performance.now() - initStart;
  if (global.gc) global.gc();
  const memoryAfterInit = process.memoryUsage();
  const perOperation = { read: [], insert: [], update: [], delete: [] };
  const totals = emptyCounters();
  let sampledPeakRssBytes = memoryAfterInit.rss;
  let sampledPeakHeapUsedBytes = memoryAfterInit.heapUsed;
  const workloadStart = performance.now();
  for (let index = 0; index < trace.operations.length; index++) {
    const operation = trace.operations[index];
    const before = { ...strategy.counters };
    const start = performance.now();
    strategy.apply(operation);
    perOperation[operation.type].push(performance.now() - start);
    const delta = deltaCounters(strategy.counters, before);
    for (const [key, value] of Object.entries(delta)) totals[key] += value;
    if (index % 50 === 0) {
      const memory = process.memoryUsage();
      sampledPeakRssBytes = Math.max(sampledPeakRssBytes, memory.rss);
      sampledPeakHeapUsedBytes = Math.max(sampledPeakHeapUsedBytes, memory.heapUsed);
    }
  }
  const workloadMs = performance.now() - workloadStart;
  const memoryAfterWorkload = process.memoryUsage();
  if (JSON.stringify(strategy.snapshot()) !== JSON.stringify(trace.expectedFinal)) throw new Error('FINAL_STATE_MISMATCH');
  return {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    cpus: os.cpus().length,
    strategy: strategyName,
    ...config,
    unrelatedProjects: UNRELATED_PROJECTS,
    unrelatedRecords: UNRELATED_PROJECTS * UNRELATED_SIZE,
    pageSize: PAGE_SIZE,
    initializationMs: +initializationMs.toFixed(3),
    workloadMs: +workloadMs.toFixed(3),
    operationLatency: Object.fromEntries(Object.entries(perOperation).map(([kind, samples]) => [kind, summarize(samples)])),
    totals,
    memory: {
      heapBeforeBytes: memoryBefore.heapUsed,
      heapAfterInitBytes: memoryAfterInit.heapUsed,
      heapAfterWorkloadBytes: memoryAfterWorkload.heapUsed,
      heapDeltaAfterInitBytes: memoryAfterInit.heapUsed - memoryBefore.heapUsed,
      rssBeforeBytes: memoryBefore.rss,
      rssAfterInitBytes: memoryAfterInit.rss,
      rssAfterWorkloadBytes: memoryAfterWorkload.rss,
      rssDeltaAfterInitBytes: memoryAfterInit.rss - memoryBefore.rss,
      sampledPeakHeapUsedBytes,
      sampledPeakRssBytes,
      sampleIntervalOperations: 50,
      gcExposed: Boolean(global.gc),
    },
    correctnessOracle: 'PASS',
  };
}

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const isChild = process.argv[1] && SCRIPT_PATH === process.argv[1];
if (isChild && process.argv[2] === '--child') {
  const [strategy, selectedRaw, ratio, position, seedRaw, operationCountRaw, trialRaw] = process.argv.slice(3);
  const row = runChild(strategy, {
    selectedCount: Number(selectedRaw), ratio, position, seed: Number(seedRaw),
    operationCount: Number(operationCountRaw), trial: Number(trialRaw),
  });
  console.log(JSON.stringify(row));
} else if (isChild) {
  const trials = Number(process.env.FW_SRA_MIXED_TRIALS ?? 3);
  const rows = [];
  const driverSeed = Number(process.env.FW_SRA_MIXED_SEED ?? 410071);
  const random = makeRandom(driverSeed);
  const operationCount = Number(process.env.FW_SRA_MIXED_OPERATIONS ?? DEFAULT_OPERATIONS);
  const cells = [];
  for (const selectedCount of SIZES) for (const ratio of RATIOS) for (const position of POSITIONS) {
    for (let trial = 1; trial <= trials; trial++) cells.push({ selectedCount, ratio, position, trial });
  }
  for (let index = cells.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [cells[index], cells[other]] = [cells[other], cells[index]];
  }
  for (const cell of cells) {
    const strategyOrder = [...STRATEGIES];
    if (random() < 0.5) strategyOrder.reverse();
    const seed = Math.floor(random() * 0xffff_ffff);
    for (const strategy of strategyOrder) {
      const child = spawnSync(process.execPath, ['--expose-gc', SCRIPT_PATH,
        '--child', strategy, String(cell.selectedCount), cell.ratio, cell.position,
        String(seed), String(operationCount), String(cell.trial)], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
      if (child.status !== 0) throw new Error(`MIXED_BENCHMARK_CHILD_FAILED ${strategy} ${JSON.stringify(cell)}\n${child.stderr}`);
      rows.push(JSON.parse(child.stdout.trim()));
      console.log(`${strategy.padEnd(10)} selected=${String(cell.selectedCount).padStart(5)} ratio=${cell.ratio.padEnd(5)} position=${cell.position.padEnd(6)} trial=${cell.trial} workload=${rows.at(-1).workloadMs}ms result=${JSON.stringify(rows.at(-1).operationLatency)}`);
    }
  }
  const result = {
    protocol: 'FW-SRA-R41 mixed-workload experiment',
    generatedAt: new Date().toISOString(),
    runtime: process.version,
    driverSeed,
    trialsPerCell: trials,
    operationCountPerChild: operationCount,
    scenarioMatrix: { selectedProjectRecords: SIZES, readMutationRatios: RATIOS, mutationPositions: POSITIONS, strategies: STRATEGIES },
    assumptions: [
      'Synthetic records only; selected project is fixed and ten unrelated projects contain 100 records each.',
      'Each trace uses the same deterministic operation list for both strategies in a cell; child processes are separate and strategy order is randomized.',
      'Incoming insert order keys are precomputed by the deterministic trace generator outside measured timing.',
      'No production endpoint, persistence layer, network serialization, or production resource limit is modeled.',
      'Memory values are observational process snapshots; sampled peaks can miss transient allocations and are not enforced bounds.',
      'Each p50/p95 is per-process operation latency; three trials per cell are not a confidence interval or SLA proof.',
    ],
    rows,
  };
  const { writeFile } = await import('node:fs/promises');
  const out = new URL('./BENCHMARK-MIXED.json', import.meta.url);
  await writeFile(out, `${JSON.stringify(result, null, 2)}\n`);
}
