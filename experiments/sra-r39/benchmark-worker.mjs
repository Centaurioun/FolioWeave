import { performance } from 'node:perf_hooks';
import os from 'node:os';
import { GlobalScanPrototype, MapSortOnReadPrototype, SortedBucketPrototype } from './access.mjs';
const [strategy, selectedCountRaw, unrelatedProjectsRaw] = process.argv.slice(2);
const selectedCount = Number(selectedCountRaw), unrelatedProjects = Number(unrelatedProjectsRaw), unrelatedSize = 100, pageSize = 50;
const fixture = [];
for (let i = 0; i < selectedCount; i++) fixture.push({ planId: `selected-${String(i).padStart(6, '0')}`, projectId: 'selected', version: 1, issueTitle: `Synthetic ${i}` });
for (let p = 0; p < unrelatedProjects; p++) for (let i = 0; i < unrelatedSize; i++) fixture.push({ planId: `other-${String(p).padStart(5, '0')}-${String(i).padStart(5, '0')}`, projectId: `other-${p}`, version: 1, issueTitle: `Synthetic ${i}` });
const Constructor = { scan: GlobalScanPrototype, sorted: SortedBucketPrototype, sortOnRead: MapSortOnReadPrototype }[strategy];
if (!Constructor) throw new Error('UNKNOWN_STRATEGY');
const memoryBefore = process.memoryUsage(); const initStart = performance.now(); const index = new Constructor(fixture); const initMs = performance.now() - initStart; const memoryAfterInit = process.memoryUsage();
const durations = []; let finalMetrics;
for (let i = 0; i < 250; i++) { const start = performance.now(); finalMetrics = index.page('selected', { cursor: (i % Math.max(1, selectedCount - pageSize)), limit: pageSize }); const elapsed = performance.now() - start; if (i >= 50) durations.push(elapsed); }
const inserts = [];
for (let i = 0; i < 100; i++) { const start = performance.now(); index.upsert({ planId: `new-${String(i).padStart(4, '0')}`, projectId: 'selected', version: 1, issueTitle: 'synthetic update' }); inserts.push(performance.now() - start); }
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(values.length * p) - 1)];
console.log(JSON.stringify({ node: process.version, platform: `${process.platform}-${process.arch}`, cpus: os.cpus().length,
  strategy, selectedProjectRecords: selectedCount, unrelatedProjects, unrelatedRecords: unrelatedProjects * unrelatedSize, totalRecords: fixture.length,
  pageSize, repetitions: durations.length, initializationMs: +initMs.toFixed(3), retrievalMedianMs: +percentile(durations, .5).toFixed(4), retrievalP95Ms: +percentile(durations, .95).toFixed(4),
  insertionCount: inserts.length, insertionMedianMs: +percentile(inserts, .5).toFixed(4), insertionP95Ms: +percentile(inserts, .95).toFixed(4),
  heapUsedBeforeBytes: memoryBefore.heapUsed, heapUsedAfterInitBytes: memoryAfterInit.heapUsed, heapDeltaBytes: memoryAfterInit.heapUsed - memoryBefore.heapUsed, rssBeforeBytes: memoryBefore.rss, rssAfterInitBytes: memoryAfterInit.rss, rssDeltaBytes: memoryAfterInit.rss - memoryBefore.rss,
  recordsVisited: finalMetrics.recordsVisited, recordsReturned: finalMetrics.recordsReturned, indexEntriesVisited: finalMetrics.indexEntriesVisited,
  responseBytes: finalMetrics.bytesSerialized, indexSizeAfterInserts: index.size }));
