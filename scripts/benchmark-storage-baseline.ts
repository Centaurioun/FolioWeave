import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { ProjectRepository } from '../src/server/repository.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import {
  acquireProjectWriterLease,
  bindProjectRepository,
  getProjectWriterFenceToken,
} from '../src/server/writer-authority.ts';
import {
  generateLocalApiToken,
  LOCAL_API_TOKEN_HEADER,
} from '../src/server/local-api-token.ts';
import { createAppServer, listenLocalOnly } from '../server.ts';
import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import { SCHEMA_VERSION, type VersionedIssuePlan } from '../packages/contracts/src/index.ts';

const MB = 1024 * 1024;
const TRIGGER_STEADY_RSS_BYTES = 512 * MB;
const TRIGGER_SAVE_BUFFER_SPIKE_BYTES = 256 * MB;
const TRIGGER_EVENT_LOOP_P99_MS = 100;

const SAVE_ISSUE_PLAN_COUNT = 50;
const UPLOAD_COUNT = 5;
const UPLOAD_SIZE_BYTES = 20 * MB;
const CONCURRENT_POLLERS = 4;

interface CorpusTierConfig {
  id: '50mb' | '200mb' | '500mb';
  label: string;
  targetCorpusBytes: number;
  fileCount: number;
  idmlCount: number;
  docxCount: number;
  pdfCount: number;
  pngCount: number;
}

const TIERS: readonly CorpusTierConfig[] = [
  {
    id: '50mb',
    label: '50 MB (10 files)',
    targetCorpusBytes: 50 * MB,
    fileCount: 10,
    idmlCount: 1,
    docxCount: 1,
    pdfCount: 4,
    pngCount: 4,
  },
  {
    id: '200mb',
    label: '200 MB (20 files)',
    targetCorpusBytes: 200 * MB,
    fileCount: 20,
    idmlCount: 2,
    docxCount: 2,
    pdfCount: 8,
    pngCount: 8,
  },
  {
    id: '500mb',
    label: '500 MB (25 files, <=25 MB each)',
    targetCorpusBytes: 500 * MB,
    fileCount: 25,
    idmlCount: 2,
    docxCount: 2,
    pdfCount: 11,
    pngCount: 10,
  },
];

interface MemorySnapshot {
  rssBytes: number;
  rssMb: number;
  externalBytes: number;
  externalMb: number;
  arrayBuffersBytes: number;
  arrayBuffersMb: number;
  heapUsedBytes: number;
  heapUsedMb: number;
}

interface LatencySummary {
  count: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  meanMs: number;
}

interface EventLoopSummary {
  p50Ms: number;
  p99Ms: number;
  maxMs: number;
  meanMs: number;
}

interface TierBenchmarkResult {
  tierId: CorpusTierConfig['id'];
  label: string;
  syntheticFileCount: number;
  syntheticCorpusBytes: number;
  syntheticCorpusMb: number;
  totalPersistedBlobCount: number;
  totalPersistedBlobBytes: number;
  totalPersistedBlobMb: number;
  coldStartup: {
    durationMs: number;
    beforeInit: MemorySnapshot;
    afterInitSteadyState: MemorySnapshot;
  };
  saveIssuePlanWorkload: {
    saveCount: number;
    concurrentPollers: number;
    baselineBeforeSaves: MemorySnapshot;
    peakDuringSaves: MemorySnapshot;
    afterSaves: MemorySnapshot;
    peakExternalSpikeBytes: number;
    peakExternalSpikeMb: number;
    peakArrayBuffersSpikeBytes: number;
    peakArrayBuffersSpikeMb: number;
    saveLatency: LatencySummary;
    pollingRequestsCompleted: number;
    pollingErrors: number;
    pollingLatency: LatencySummary;
    eventLoopDelay: EventLoopSummary;
  };
  uploadWorkload: {
    uploadCount: number;
    uploadSizeBytesEach: number;
    uploadSizeMbEach: number;
    latenciesMs: number[];
    latencySummary: LatencySummary;
    peakDuringUploads: MemorySnapshot;
    afterUploads: MemorySnapshot;
    eventLoopDelay: EventLoopSummary;
  };
  triggers: {
    steadyStateRssExceeded512Mb: boolean;
    saveBufferSpikeExceeded256Mb: boolean;
    eventLoopP99Exceeded100Ms: boolean;
    anyTriggerCrossed: boolean;
  };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function toMb(bytes: number): number {
  return round2(bytes / MB);
}

function snapshotMemory(): MemorySnapshot {
  const m = process.memoryUsage();
  return {
    rssBytes: m.rss,
    rssMb: toMb(m.rss),
    externalBytes: m.external,
    externalMb: toMb(m.external),
    arrayBuffersBytes: m.arrayBuffers,
    arrayBuffersMb: toMb(m.arrayBuffers),
    heapUsedBytes: m.heapUsed,
    heapUsedMb: toMb(m.heapUsed),
  };
}

function maxMemory(a: MemorySnapshot, b: MemorySnapshot): MemorySnapshot {
  const rssBytes = Math.max(a.rssBytes, b.rssBytes);
  const externalBytes = Math.max(a.externalBytes, b.externalBytes);
  const arrayBuffersBytes = Math.max(a.arrayBuffersBytes, b.arrayBuffersBytes);
  const heapUsedBytes = Math.max(a.heapUsedBytes, b.heapUsedBytes);
  return {
    rssBytes,
    rssMb: toMb(rssBytes),
    externalBytes,
    externalMb: toMb(externalBytes),
    arrayBuffersBytes,
    arrayBuffersMb: toMb(arrayBuffersBytes),
    heapUsedBytes,
    heapUsedMb: toMb(heapUsedBytes),
  };
}

function summarizeLatency(samples: number[]): LatencySummary {
  if (samples.length === 0) {
    return { count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const atPct = (p: number) => sorted[Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1))]!;
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: n,
    minMs: round2(sorted[0]!),
    p50Ms: round2(atPct(0.5)),
    p95Ms: round2(atPct(0.95)),
    p99Ms: round2(atPct(0.99)),
    maxMs: round2(sorted[n - 1]!),
    meanMs: round2(sum / n),
  };
}

function summarizeEventLoop(histogram: ReturnType<typeof monitorEventLoopDelay>): EventLoopSummary {
  const safeNsToMs = (ns: number) => (Number.isFinite(ns) && ns > 0 ? round2(ns / 1e6) : 0);
  return {
    p50Ms: safeNsToMs(histogram.percentile(50)),
    p99Ms: safeNsToMs(histogram.percentile(99)),
    maxMs: safeNsToMs(histogram.max),
    meanMs: safeNsToMs(histogram.mean),
  };
}

function buildSyntheticPdfOfSize(sizeBytes: number, seedTag: string): Buffer {
  const header = Buffer.from(
    `%PDF-1.4\n% FolioWeave synthetic benchmark fixture (${seedTag})\n1 0 obj<<>>endobj\nstream\n`,
    'ascii'
  );
  const footer = Buffer.from('\nendstream\nendobj\n%%EOF\n', 'ascii');
  if (sizeBytes < header.length + footer.length) {
    throw new Error(`Requested PDF size ${sizeBytes} is smaller than header+footer`);
  }
  const out = Buffer.allocUnsafe(sizeBytes);
  header.copy(out, 0);
  const fillStart = header.length;
  const fillEnd = sizeBytes - footer.length;
  const pattern = Buffer.from(`FW-SYNTH-PDF-${seedTag}-0123456789ABCDEF\n`, 'ascii');
  let offset = fillStart;
  while (offset < fillEnd) {
    const chunk = Math.min(pattern.length, fillEnd - offset);
    pattern.copy(out, offset, 0, chunk);
    offset += chunk;
  }
  footer.copy(out, fillEnd);
  return out;
}

function buildSyntheticPngOfSize(sizeBytes: number, seedTag: string): Buffer {
  // Valid 8-byte PNG signature + deterministic synthetic payload chunk
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const tag = Buffer.from(`FW-SYNTH-PNG-${seedTag}-`, 'ascii');
  if (sizeBytes < signature.length + tag.length) {
    throw new Error(`Requested PNG size ${sizeBytes} is smaller than signature+tag`);
  }
  const out = Buffer.allocUnsafe(sizeBytes);
  signature.copy(out, 0);
  const pattern = Buffer.concat([tag, Buffer.from('0123456789abcdef', 'ascii')]);
  let offset = signature.length;
  while (offset < sizeBytes) {
    const chunk = Math.min(pattern.length, sizeBytes - offset);
    pattern.copy(out, offset, 0, chunk);
    offset += chunk;
  }
  return out;
}

async function prepareCorpus(tier: CorpusTierConfig, dataRoot: string): Promise<{
  projectId: string;
  syntheticFileCount: number;
  syntheticCorpusBytes: number;
}> {
  const projectsDir = path.join(dataRoot, 'projects-v1');
  const artifactsDir = path.join(dataRoot, 'artifacts-v1');
  const lease = await acquireProjectWriterLease(dataRoot, {
    createRoot: true,
    adjustRootPermissions: false,
  });
  try {
    const repo = new ProjectRepository(projectsDir);
    bindProjectRepository(lease, repo);
    await repo.ensureInitialized();
    const artifactStore = new LocalArtifactStore(artifactsDir, {
      fenceToken: getProjectWriterFenceToken(repo),
    });
    await artifactStore.load();

    const project = repo.createProject({
      name: `Benchmark Corpus ${tier.label}`,
      publicationTitle: `FolioWeave Synthetic Benchmark ${tier.id.toUpperCase()}`,
      issnOrCode: `BENCH-${tier.id.toUpperCase()}`,
    });

    const idmlVariants = ['minimal-valid', 'two-stories-with-orphan'] as const;
    const docxVariants = ['simple-article', 'complex-article'] as const;

    let accumulatedBytes = 0;
    let ingestedCount = 0;

    for (let i = 0; i < tier.idmlCount; i++) {
      const variant = idmlVariants[i % idmlVariants.length]!;
      const buf = await buildSyntheticIdmlBuffer(variant);
      await repo.ingestBuffer(project.projectId, `bench_${tier.id}_${i + 1}.idml`, buf, true);
      await artifactStore.putSource({ projectId: project.projectId, bytes: buf });
      accumulatedBytes += buf.byteLength;
      ingestedCount++;
    }

    for (let i = 0; i < tier.docxCount; i++) {
      const variant = docxVariants[i % docxVariants.length]!;
      const buf = await buildSyntheticDocxBuffer(variant);
      await repo.ingestBuffer(project.projectId, `bench_${tier.id}_${i + 1}.docx`, buf, true);
      await artifactStore.putSource({ projectId: project.projectId, bytes: buf });
      accumulatedBytes += buf.byteLength;
      ingestedCount++;
    }

    const bulkFileCount = tier.pdfCount + tier.pngCount;
    const remainingBytes = tier.targetCorpusBytes - accumulatedBytes;
    const baseBulkSize = Math.floor(remainingBytes / bulkFileCount);
    const remainderBytes = remainingBytes - baseBulkSize * bulkFileCount;

    if (baseBulkSize + remainderBytes > 25 * MB) {
      throw new Error(
        `Tier ${tier.id} exceeds 25 MB per-file cap (${baseBulkSize + remainderBytes} bytes)`
      );
    }

    let bulkIndex = 0;
    for (let i = 0; i < tier.pdfCount; i++) {
      const size = baseBulkSize + (bulkIndex === 0 ? remainderBytes : 0);
      const buf = buildSyntheticPdfOfSize(size, `${tier.id}-pdf-${i + 1}`);
      await repo.ingestBuffer(project.projectId, `bench_${tier.id}_proof_${i + 1}.pdf`, buf, true);
      await artifactStore.putSource({ projectId: project.projectId, bytes: buf });
      accumulatedBytes += buf.byteLength;
      ingestedCount++;
      bulkIndex++;
    }

    for (let i = 0; i < tier.pngCount; i++) {
      const size = baseBulkSize + (bulkIndex === 0 ? remainderBytes : 0);
      const buf = buildSyntheticPngOfSize(size, `${tier.id}-png-${i + 1}`);
      await repo.ingestBuffer(project.projectId, `bench_${tier.id}_image_${i + 1}.png`, buf, true);
      await artifactStore.putSource({ projectId: project.projectId, bytes: buf });
      accumulatedBytes += buf.byteLength;
      ingestedCount++;
      bulkIndex++;
    }

    if (ingestedCount !== tier.fileCount) {
      throw new Error(`Expected ${tier.fileCount} files for tier ${tier.id}, ingested ${ingestedCount}`);
    }

    return {
      projectId: project.projectId,
      syntheticFileCount: ingestedCount,
      syntheticCorpusBytes: accumulatedBytes,
    };
  } finally {
    await lease.release();
  }
}

function measurePersistedBlobs(projectsDir: string): { count: number; bytes: number } {
  const blobsDir = path.join(projectsDir, 'source-bytes');
  const entries = readdirSync(blobsDir).filter((name) => name.endsWith('.blob'));
  let total = 0;
  for (const name of entries) {
    total += statSync(path.join(blobsDir, name)).size;
  }
  return { count: entries.length, bytes: total };
}

async function runWorkerBenchmark(
  tier: CorpusTierConfig,
  dataRoot: string,
  projectId: string,
  syntheticFileCount: number,
  syntheticCorpusBytes: number
): Promise<TierBenchmarkResult> {
  const projectsDir = path.join(dataRoot, 'projects-v1');
  const persistedBlobs = measurePersistedBlobs(projectsDir);

  // 1. Cold startup via initializeWorkspace
  const lease = await acquireProjectWriterLease(dataRoot, {
    createRoot: false,
    adjustRootPermissions: false,
  });
  let server: ReturnType<typeof listenLocalOnly> | undefined;
  try {
    const beforeInit = snapshotMemory();
    const repo = new ProjectRepository(projectsDir);
    bindProjectRepository(lease, repo);
    const tStartupStart = performance.now();
    await repo.ensureInitialized();
    const coldStartupMs = round2(performance.now() - tStartupStart);
    const afterInitSteadyState = snapshotMemory();

    // Boot real Express app server on ephemeral loopback port
    const approvalHmacKey = crypto.randomBytes(32).toString('hex');
    const localApiToken = generateLocalApiToken();
    const app = await createAppServer({
      dataRoot,
      projectRepository: repo,
      approvalHmacKey,
      localApiToken,
    });

    server = await new Promise<ReturnType<typeof listenLocalOnly>>((resolve) => {
      const srv = listenLocalOnly(app, 0, () => resolve(srv));
    });
    const address = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    // 2. 50 sequential saveIssuePlan calls under concurrent GET /api/projects polling
    const snapshot = repo.getWorkspaceSnapshot(projectId);
    if (!snapshot || snapshot.issuePlans.length === 0) {
      throw new Error(`Workspace snapshot or initial issue plan missing for ${projectId}`);
    }
    const basePlan = snapshot.issuePlans[0]!;
    const baselineBeforeSaves = snapshotMemory();
    let peakDuringSaves = baselineBeforeSaves;

    const saveEld = monitorEventLoopDelay({ resolution: 10 });
    saveEld.enable();

    let pollingActive = true;
    const pollingLatencies: number[] = [];
    let pollingErrors = 0;

    const pollWorker = async () => {
      while (pollingActive) {
        const t0 = performance.now();
        try {
          const res = await fetch(`${baseUrl}/api/projects`, {
            headers: {
              [LOCAL_API_TOKEN_HEADER]: localApiToken,
            },
          });
          if (!res.ok) {
            pollingErrors++;
          } else {
            await res.arrayBuffer();
            pollingLatencies.push(performance.now() - t0);
          }
        } catch {
          pollingErrors++;
        }
      }
    };

    const pollers = Array.from({ length: CONCURRENT_POLLERS }, () => pollWorker());

    const saveLatencies: number[] = [];
    let currentVersion = basePlan.version;

    for (let i = 1; i <= SAVE_ISSUE_PLAN_COUNT; i++) {
      // Yield briefly so concurrent GET /api/projects requests and ELD timers are active
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      currentVersion += 1;
      const nextPlan: VersionedIssuePlan = {
        ...basePlan,
        schemaVersion: SCHEMA_VERSION,
        version: currentVersion,
        updatedAt: new Date().toISOString(),
        targetPageBudget: 48 + (i % 8) * 4,
      };
      const tSave = performance.now();
      repo.saveIssuePlan(nextPlan);
      saveLatencies.push(performance.now() - tSave);
      peakDuringSaves = maxMemory(peakDuringSaves, snapshotMemory());
    }

    pollingActive = false;
    await Promise.all(pollers);
    saveEld.disable();

    const afterSaves = snapshotMemory();
    const peakExternalSpikeBytes = Math.max(
      0,
      peakDuringSaves.externalBytes - baselineBeforeSaves.externalBytes
    );
    const peakArrayBuffersSpikeBytes = Math.max(
      0,
      peakDuringSaves.arrayBuffersBytes - baselineBeforeSaves.arrayBuffersBytes
    );
    const saveEventLoopSummary = summarizeEventLoop(saveEld);

    // 3. 5 sequential 20 MB uploads via POST /api/projects/:projectId/files
    const uploadEld = monitorEventLoopDelay({ resolution: 10 });
    uploadEld.enable();

    let peakDuringUploads = snapshotMemory();
    const uploadLatenciesMs: number[] = [];

    for (let i = 1; i <= UPLOAD_COUNT; i++) {
      const payload = buildSyntheticPdfOfSize(UPLOAD_SIZE_BYTES, `${tier.id}-upload-${i}`);
      const form = new FormData();
      form.append(
        'file',
        new Blob([new Uint8Array(payload)], { type: 'application/pdf' }),
        `bench_upload_${tier.id}_${i}.pdf`
      );

      const tUpload = performance.now();
      const res = await fetch(`${baseUrl}/api/projects/${projectId}/files`, {
        method: 'POST',
        headers: {
          Origin: baseUrl,
          [LOCAL_API_TOKEN_HEADER]: localApiToken,
        },
        body: form,
      });
      if (res.status !== 201) {
        const bodyText = await res.text();
        throw new Error(`Upload ${i} failed with HTTP ${res.status}: ${bodyText}`);
      }
      await res.arrayBuffer();
      uploadLatenciesMs.push(round2(performance.now() - tUpload));
      peakDuringUploads = maxMemory(peakDuringUploads, snapshotMemory());
    }

    uploadEld.disable();
    const afterUploads = snapshotMemory();
    const uploadEventLoopSummary = summarizeEventLoop(uploadEld);

    const steadyStateRssExceeded512Mb = afterInitSteadyState.rssBytes > TRIGGER_STEADY_RSS_BYTES;
    const saveBufferSpikeExceeded256Mb =
      Math.max(peakExternalSpikeBytes, peakArrayBuffersSpikeBytes) >
      TRIGGER_SAVE_BUFFER_SPIKE_BYTES;
    const eventLoopP99Exceeded100Ms = saveEventLoopSummary.p99Ms > TRIGGER_EVENT_LOOP_P99_MS;

    return {
      tierId: tier.id,
      label: tier.label,
      syntheticFileCount,
      syntheticCorpusBytes,
      syntheticCorpusMb: toMb(syntheticCorpusBytes),
      totalPersistedBlobCount: persistedBlobs.count,
      totalPersistedBlobBytes: persistedBlobs.bytes,
      totalPersistedBlobMb: toMb(persistedBlobs.bytes),
      coldStartup: {
        durationMs: coldStartupMs,
        beforeInit,
        afterInitSteadyState,
      },
      saveIssuePlanWorkload: {
        saveCount: SAVE_ISSUE_PLAN_COUNT,
        concurrentPollers: CONCURRENT_POLLERS,
        baselineBeforeSaves,
        peakDuringSaves,
        afterSaves,
        peakExternalSpikeBytes,
        peakExternalSpikeMb: toMb(peakExternalSpikeBytes),
        peakArrayBuffersSpikeBytes,
        peakArrayBuffersSpikeMb: toMb(peakArrayBuffersSpikeBytes),
        saveLatency: summarizeLatency(saveLatencies),
        pollingRequestsCompleted: pollingLatencies.length,
        pollingErrors,
        pollingLatency: summarizeLatency(pollingLatencies),
        eventLoopDelay: saveEventLoopSummary,
      },
      uploadWorkload: {
        uploadCount: UPLOAD_COUNT,
        uploadSizeBytesEach: UPLOAD_SIZE_BYTES,
        uploadSizeMbEach: toMb(UPLOAD_SIZE_BYTES),
        latenciesMs: uploadLatenciesMs,
        latencySummary: summarizeLatency(uploadLatenciesMs),
        peakDuringUploads,
        afterUploads,
        eventLoopDelay: uploadEventLoopSummary,
      },
      triggers: {
        steadyStateRssExceeded512Mb,
        saveBufferSpikeExceeded256Mb,
        eventLoopP99Exceeded100Ms,
        anyTriggerCrossed:
          steadyStateRssExceeded512Mb ||
          saveBufferSpikeExceeded256Mb ||
          eventLoopP99Exceeded100Ms,
      },
    };
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await lease.release();
  }
}

function runSubprocess(args: string[]): string {
  const scriptPath = fileURLToPath(import.meta.url);
  const res = spawnSync(process.execPath, ['--import', 'tsx', scriptPath, ...args], {
    encoding: 'utf8',
    maxBuffer: 16 * MB,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.status !== 0) {
    throw new Error(
      `Benchmark subprocess failed (exit ${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
    );
  }
  return res.stdout.trim();
}

function getArgValue(name: string): string | undefined {
  const prefix = `--${name}=`;
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : undefined;
}

async function main() {
  const mode = getArgValue('mode') ?? 'orchestrator';
  const tierArg = getArgValue('tier');

  if (mode === 'prepare') {
    const tier = TIERS.find((t) => t.id === tierArg);
    const dataRoot = getArgValue('data-root');
    if (!tier || !dataRoot) {
      throw new Error('prepare mode requires --tier and --data-root');
    }
    const prepared = await prepareCorpus(tier, dataRoot);
    console.log(JSON.stringify(prepared));
    return;
  }

  if (mode === 'worker') {
    const tier = TIERS.find((t) => t.id === tierArg);
    const dataRoot = getArgValue('data-root');
    const projectId = getArgValue('project-id');
    const fileCount = Number(getArgValue('file-count'));
    const corpusBytes = Number(getArgValue('corpus-bytes'));
    if (!tier || !dataRoot || !projectId || !Number.isFinite(fileCount) || !Number.isFinite(corpusBytes)) {
      throw new Error('worker mode requires --tier, --data-root, --project-id, --file-count, --corpus-bytes');
    }
    const result = await runWorkerBenchmark(tier, dataRoot, projectId, fileCount, corpusBytes);
    console.log(JSON.stringify(result));
    return;
  }

  const selectedTiers = tierArg
    ? TIERS.filter((t) => t.id === tierArg)
    : [...TIERS];
  if (selectedTiers.length === 0) {
    throw new Error(`Unknown tier "${tierArg}". Expected one of: ${TIERS.map((t) => t.id).join(', ')}`);
  }

  const results: TierBenchmarkResult[] = [];
  for (const tier of selectedTiers) {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), `fw-storage-bench-${tier.id}-`));
    try {
      const prepRaw = runSubprocess([
        '--mode=prepare',
        `--tier=${tier.id}`,
        `--data-root=${tempRoot}`,
      ]);
      const prep = JSON.parse(prepRaw) as {
        projectId: string;
        syntheticFileCount: number;
        syntheticCorpusBytes: number;
      };

      const workerRaw = runSubprocess([
        '--mode=worker',
        `--tier=${tier.id}`,
        `--data-root=${tempRoot}`,
        `--project-id=${prep.projectId}`,
        `--file-count=${prep.syntheticFileCount}`,
        `--corpus-bytes=${prep.syntheticCorpusBytes}`,
      ]);
      results.push(JSON.parse(workerRaw) as TierBenchmarkResult);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }

  const gitHead = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const payload = {
    schemaVersion: 1,
    benchmarkId: 'storage-baseline-c6e644f',
    measuredAt: new Date().toISOString(),
    gitHead,
    environment: {
      nodeVersion: process.version,
      platform: os.platform(),
      arch: os.arch(),
      cpuModel: os.cpus()[0]?.model ?? 'unknown',
      cpuCount: os.cpus().length,
      totalMemoryMb: Math.round(os.totalmem() / MB),
    },
    thresholds: {
      steadyStateRssMb: 512,
      saveBufferSpikeMb: 256,
      eventLoopDelayP99Ms: 100,
    },
    anyTriggerCrossed: results.some((r) => r.triggers.anyTriggerCrossed),
    results,
  };

  console.log(JSON.stringify(payload, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
