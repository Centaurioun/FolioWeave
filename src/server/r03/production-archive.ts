import { mkdir, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { fingerprint } from '../agent-proposal-store.ts';
import { readBounded } from '../production/delivery-files.ts';
import {
  NativeStageLedgerSchema, NativeStageRecordSchema, type NativeStageLedger, type NativeStageRecord,
} from '../production/neon106/native-run-stages.ts';
import { RECIPE_MAX_BYTES } from '../production/neon106/run-storage.ts';
import { PRODUCTION_RECOVERY, type ApplicationTransferState, type LocalBackupOptions } from './backup-contracts.ts';
import { digest, exists, readPrivateFile, requirePrivateDirectory, validateApplicationFilePath } from './backup-fs.ts';
import { ProductionHistory, SavedRecipe, parseProductionRecord, type ArchivedStage } from './production-history.ts';
import { writePrivateFileWithIdentity } from './restore-sealer.ts';

type Transfer = {
  source: string;
  payload: string;
  state: ApplicationTransferState;
  maxBytes: number;
  maxFiles: number;
  onFileHashed?: LocalBackupOptions['onFileHashed'];
};

async function addEntry(ctx: Transfer, name: string, bytes: Buffer, verifiedSha256?: string) {
  const path = PRODUCTION_RECOVERY + '/' + name;
  validateApplicationFilePath(path);
  const { state, maxFiles, maxBytes } = ctx;
  if (state.fileMap.has(path)) {
    if (name.endsWith('.blob') && state.fileMap.get(path)!.sha256 === (verifiedSha256 ?? digest(bytes))) return;
    throw new Error('PRODUCTION_RECOVERY_DUPLICATE_HISTORY');
  }
  if (state.fileMap.size >= maxFiles || bytes.length > maxBytes - state.totalBytes) {
    throw new Error('Application backup exceeds configured file or byte limit');
  }
  const id = await writePrivateFileWithIdentity(join(ctx.payload, path), bytes);
  state.totalBytes += id.sizeBytes;
  state.fileMap.set(path, { path, sha256: id.sha256, sizeBytes: id.sizeBytes });
  state.identityMap.set(path, { dev: id.dev, ino: id.ino });
  ctx.onFileHashed?.({ path, phase: 'transfer' });
}

async function copyDraftBlob(ctx: Transfer, path: string, expected: string, limitMiB: number) {
  // Adobe and PDF tools can produce 0644 files inside owner-only directories.
  // The shared reader rejects writable-by-others, linked and changing files.
  const bytes = await readBounded({ path, limit: Math.min(limitMiB * 1024 * 1024, ctx.maxBytes) });
  if (!bytes.length || digest(bytes) !== expected) throw new Error('PRODUCTION_RECOVERY_DRAFT_CHANGED');
  await addEntry(ctx, expected + '.blob', bytes, expected);
}

const Draft = NativeStageRecordSchema.required({
  pdfProofPath: true, pdfProofSha256: true, derivativeInddPath: true, derivativeInddSha256: true,
  proofPages: true, pageCount: true,
}).extend({
  stage: z.enum(['native_proof_render', 'three_way_revision']),
}).refine(row => row.proofPages.length === row.pageCount);

async function privateRun(ctx: Transfer, runRef: string) {
  let run = ctx.source;
  for (const part of ['.local', 'artifacts', 'publishing', 'run-' + runRef.slice(0, 16)]) {
    run = join(run, part);
    if (await requirePrivateDirectory(run, 'draft directory') !== run) throw new Error('PRODUCTION_RECOVERY_DRAFT_SCOPE');
  }
  return run;
}

// Never open a path supplied by the ledger. Reconstruct the single permitted
// run and attempt under the leased source, checking every parent first.
function draftPaths({ run, runRef }: { run: string; runRef: string }, row: z.infer<typeof Draft>) {
  const prefix = runRef.slice(0, 12) + '-';
  const id = basename(row.pdfProofPath, '.pdf').slice(('proof-' + prefix).length);
  if (!z.uuidv4().safeParse(id).success) throw new Error('PRODUCTION_RECOVERY_DRAFT_SCOPE');
  const attempt = prefix + id;
  const indd = join(run, (row.stage === 'three_way_revision' ? 'revised-' : 'derivative-') + attempt + '.indd');
  const pdf = join(run, 'proof-' + attempt + '.pdf');
  if (pdf !== row.pdfProofPath || indd !== row.derivativeInddPath) throw new Error('PRODUCTION_RECOVERY_DRAFT_SCOPE');
  if (row.workingDocumentPath && row.workingDocumentPath !== indd) throw new Error('PRODUCTION_RECOVERY_DRAFT_SCOPE');
  return { indd, pdf, folder: join(run, 'proof-pages-' + attempt) };
}

async function captureDraft(ctx: Transfer, runRef: string, row: NativeStageRecord) {
  const result = Draft.safeParse(row);
  if (!result.success) throw new Error('PRODUCTION_RECOVERY_DRAFT_INCOMPLETE');
  const { pdfProofSha256, derivativeInddSha256, proofPages } = result.data;
  const { indd, pdf, folder } = draftPaths({ run: await privateRun(ctx, runRef), runRef }, result.data);
  if (await requirePrivateDirectory(folder, 'proof pages') !== folder) throw new Error('PRODUCTION_RECOVERY_DRAFT_SCOPE');
  await copyDraftBlob(ctx, indd, derivativeInddSha256, 256);
  await copyDraftBlob(ctx, pdf, pdfProofSha256, 256);
  const pages: string[] = [];
  for (const [index, page] of proofPages.entries()) {
    const name = 'page-' + String(index + 1).padStart(3, '0');
    if (page.pageNumber !== index + 1 || page.pngArtifactId !== name) throw new Error('PRODUCTION_RECOVERY_PAGE_CHANGED');
    await copyDraftBlob(ctx, join(folder, name + '.png'), page.pngSha256, 20);
    pages.push(page.pngSha256);
  }
  return { indd: derivativeInddSha256, pdf: pdfProofSha256, pages };
}

async function projectLedger(ctx: Transfer, ledger: NativeStageLedger, originalSha256: string) {
  const { projectId, runRef, planId, planVersion, compositionId, derivativeSha256 } = ledger;
  const stages: Record<string, ArchivedStage> = {};
  for (const [name, row] of Object.entries(ledger.stages)) {
    if (row.stage !== name) throw new Error('PRODUCTION_RECOVERY_STAGE_CHANGED');
    const hasOutput = [row.derivativeInddPath, row.pdfProofPath, row.derivativeInddSha256,
      row.pdfProofSha256, row.proofPages].some(value => value !== undefined);
    stages[name] = {
      status: row.status, digest: row.digest, recordedAt: row.updatedAt,
      draftLinksSha256: row.draftLinksSha256, imagePlacementSha256: row.imagePlacementSha256,
      draft: hasOutput ? await captureDraft(ctx, runRef, row) : undefined,
    };
  }
  return { originalSha256, projectId, runRef, planId, planVersion, compositionId, derivativeSha256, stages };
}

async function captureRun(ctx: Transfer, run: { folder: string; runRef: string; withLedger: boolean }) {
  const { folder, runRef, withLedger } = run;
  const bytes = await readPrivateFile(join(folder, runRef + '.json'), RECIPE_MAX_BYTES, 'saved recipe');
  const saved = parseProductionRecord(bytes, SavedRecipe, RECIPE_MAX_BYTES);
  if (fingerprint(saved.recipe) !== runRef) throw new Error('PRODUCTION_RECOVERY_RECIPE_CHANGED');
  let ledger;
  if (withLedger) {
    const limit = RECIPE_MAX_BYTES * 4;
    const original = await readPrivateFile(join(folder, runRef + '.stages.json'), limit, 'stage ledger');
    const parsed = parseProductionRecord(original, NativeStageLedgerSchema, limit);
    if (parsed.projectId !== saved.recipe.source.projectId || parsed.runRef !== runRef) {
      throw new Error('PRODUCTION_RECOVERY_LEDGER_CHANGED');
    }
    ledger = await projectLedger(ctx, parsed, digest(original));
  }
  const record = ProductionHistory.parse({ ...saved, runRef, replayAllowed: false, ledger });
  await addEntry(ctx, runRef + '.history.json', Buffer.from(JSON.stringify(record)));
}

export async function captureProductionHistory(ctx: Transfer) {
  const folder = join(ctx.source, 'production-recipes-v1');
  await requirePrivateDirectory(folder, 'production recipes');
  const files = new Set((await readdir(folder)).sort());
  if (!files.size) return;
  if (files.size > ctx.maxFiles * 2) throw new Error('PRODUCTION_RECOVERY_LIMIT');
  const target = join(ctx.payload, PRODUCTION_RECOVERY);
  if (!await exists(target)) await mkdir(target, { mode: 0o700 });
  await requirePrivateDirectory(target, 'production recovery');
  for (const name of files) {
    if (/^[a-f0-9]{64}\.stages\.json$/.test(name) && files.has(name.slice(0, 64) + '.json')) continue;
    if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new Error('PRODUCTION_RECOVERY_UNCLASSIFIED_RECORD');
    const runRef = name.slice(0, 64);
    await captureRun(ctx, { folder, runRef, withLedger: files.has(runRef + '.stages.json') });
  }
}
