import { spawnSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
const scenarios = [
  ...[0, 10, 100, 1000].map((unrelated) => ({ selected: 100, unrelated })),
  ...[100, 1000, 10000].map((selected) => ({ selected, unrelated: 10 })),
];
const rows = [];
for (const strategy of ['scan', 'sorted', 'sortOnRead']) for (const scenario of scenarios) {
  const run = spawnSync(process.execPath, [new URL('./benchmark-worker.mjs', import.meta.url).pathname, strategy, String(scenario.selected), String(scenario.unrelated)], { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`BENCHMARK_CHILD_FAILED ${strategy} ${JSON.stringify(scenario)}\n${run.stderr}`);
  rows.push(JSON.parse(run.stdout.trim()));
}
const result = { protocol: 'FW-SRA-R40 benchmark experiment', generatedAt: new Date().toISOString(), runtime: process.version,
  note: 'Synthetic, single-machine observational timings; not product limits or production guarantees. Each strategy/scenario ran in a separate process.', rows };
await writeFile(new URL('./BENCHMARK.json', import.meta.url), `${JSON.stringify(result, null, 2)}\n`);
for (const row of rows) console.log(`${row.strategy.padEnd(10)} selected=${String(row.selectedProjectRecords).padStart(5)} unrelated=${String(row.unrelatedRecords).padStart(6)} total=${String(row.totalRecords).padStart(6)} visited=${String(row.recordsVisited).padStart(6)} init=${row.initializationMs.toFixed(1)}ms read p50/p95=${row.retrievalMedianMs}/${row.retrievalP95Ms}ms insert p50/p95=${row.insertionMedianMs}/${row.insertionP95Ms}ms heapDelta=${Math.round(row.heapDeltaBytes / 1048576)}MiB rssDelta=${Math.round(row.rssDeltaBytes / 1048576)}MiB bytes=${row.responseBytes}`);
