import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { LayoutSelection, ProposalHash, ProposalId } from '../../../packages/contracts/src/agent-proposals.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { streamHashPrivateFile, type VerifiedFileDigest } from '../backup-verifier.ts';
import type { NativeArtifactMetadata } from '../../../packages/contracts/src/index.ts';
import { verifyProductionScope } from './production-scope.ts';
import { Recipe } from '../production/run.ts';
import { NativeStageStatusSchema } from '../production/neon106/native-run-stages.ts';
import { NATIVE_RUN_STEPS } from '../production/neon106/run-steps.ts';
import { RECIPE_MAX_BYTES } from '../production/neon106/run-storage.ts';
import { parseUniqueJsonObject } from '../strict-json-object.ts';
import {
  DEFAULT_MAX_BYTES, DEFAULT_MAX_FILES, MAX_MANIFEST_BYTES, PRODUCTION_RECOVERY, WORKSPACE, type ProductionRecovery,
} from './backup-contracts.ts';
import { digest, parseWorkspace, readPrivateFile, requirePrivateDirectory, validateApplicationFilePath } from './backup-fs.ts';

export const SavedRecipe = z.object({ format: z.literal(1), recipe: Recipe, created: z.number().int().positive() }).strict();

// This is deliberately a projection. No request queue, execution ID, host, local
// path, document handle, diagnostic text or native qualification is portable.
const StageHistory = z.object({
  status: NativeStageStatusSchema,
  digest: ProposalHash,
  recordedAt: z.string().datetime(),
  draftLinksSha256: ProposalHash.optional(),
  imagePlacementSha256: ProposalHash.optional(),
  draft: z.object({
    indd: ProposalHash,
    pdf: ProposalHash,
    pages: z.array(ProposalHash).min(1).max(500),
  }).strict().optional(),
}).strict();

const LedgerHistory = z.object({
  originalSha256: ProposalHash,
  projectId: ProposalId,
  runRef: ProposalHash,
  planId: LayoutSelection.shape.planId,
  planVersion: z.number().int().positive(),
  compositionId: z.string().regex(/^[a-zA-Z0-9_.-]{1,200}$/),
  derivativeSha256: ProposalHash,
  stages: z.partialRecord(z.enum(NATIVE_RUN_STEPS), StageHistory),
}).strict();

export const ProductionHistory = SavedRecipe.extend({
  runRef: ProposalHash,
  replayAllowed: z.literal(false),
  ledger: LedgerHistory.optional(),
});
export type History = z.infer<typeof ProductionHistory>;
export type ArchivedStage = z.infer<typeof StageHistory>;

export function parseProductionRecord<T>(bytes: Buffer, schema: z.ZodType<T>, maxBytes: number): T {
  const value = parseUniqueJsonObject(bytes, { maxBytes, maxNodes: 100_000 });
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('PRODUCTION_RECOVERY_RECORD_INVALID');
  return parsed.data;
}

function verifyDraft(name: string, stage: ArchivedStage) {
  const proof = ['native_proof_render', 'three_way_revision'].includes(name);
  if (stage.draft) {
    if (!proof) throw new Error('PRODUCTION_RECOVERY_DRAFT_SCOPE');
    return;
  }
  if (proof && stage.status === 'completed') throw new Error('PRODUCTION_RECOVERY_DRAFT_INCOMPLETE');
}

function indexDrafts(ledger: NonNullable<History['ledger']>, expected: Set<string>) {
  let interrupted = false;
  for (const [name, stage] of Object.entries(ledger.stages)) {
    verifyDraft(name, stage);
    if (stage.status !== 'completed' && stage.status !== 'skipped') interrupted = true;
    if (!stage.draft) continue;
    for (const sha of [stage.draft.indd, stage.draft.pdf, ...stage.draft.pages]) expected.add(sha);
  }
  return interrupted;
}

async function readHistory(file: string, entry: VerifiedFileDigest) {
  const record = await readPrivateFile(file, RECIPE_MAX_BYTES * 8, 'production history');
  const history = parseProductionRecord(record, ProductionHistory, RECIPE_MAX_BYTES * 8);
  if (digest(record) !== entry.sha256 || JSON.stringify(history) !== record.toString('utf8')) {
    throw new Error('PRODUCTION_RECOVERY_HISTORY_CHANGED');
  }
  return history;
}

function checkDraftInventory(blobs: Set<string>, expected: Set<string>) {
  if (blobs.size !== expected.size) throw new Error('PRODUCTION_RECOVERY_INVENTORY_MISMATCH');
  for (const hash of expected) if (!blobs.has(hash)) throw new Error('PRODUCTION_RECOVERY_INVENTORY_MISMATCH');
}

function indexBlob(name: string, entry: VerifiedFileDigest, blobs: Set<string>) {
  if (entry.sizeBytes === 0 || name !== entry.sha256 + '.blob') throw new Error('PRODUCTION_RECOVERY_BLOB_CHANGED');
  blobs.add(entry.sha256);
}

async function loadInventory(folder: string, verified: ReadonlyMap<string, VerifiedFileDigest> | undefined) {
  const names = (await readdir(folder)).sort();
  if (names.length > DEFAULT_MAX_FILES) throw new Error('PRODUCTION_RECOVERY_LIMIT');
  const blobs = new Set<string>();
  const records = new Map<string, VerifiedFileDigest>();
  const inventory = [];
  let totalBytes = 0;
  for (const name of names) {
    const path = PRODUCTION_RECOVERY + '/' + name;
    validateApplicationFilePath(path);
    const entry = verified?.get(path) ?? await streamHashPrivateFile(join(folder, name), DEFAULT_MAX_BYTES - totalBytes, path);
    totalBytes += entry.sizeBytes;
    if (totalBytes > DEFAULT_MAX_BYTES) throw new Error('PRODUCTION_RECOVERY_LIMIT');
    inventory.push([name, entry.sha256, entry.sizeBytes]);
    if (name.endsWith('.history.json')) records.set(name, entry);
    else indexBlob(name, entry, blobs);
  }
  if (!records.size) throw new Error('PRODUCTION_RECOVERY_INVENTORY_MISMATCH');
  return { blobs, records, inventorySha256: fingerprint(inventory) };
}

export async function verifyProductionHistory(
  payload: string, verified: ReadonlyMap<string, VerifiedFileDigest> | undefined,
  artifacts: ReadonlyMap<string, NativeArtifactMetadata>,
): Promise<ProductionRecovery> {
  const folder = await requirePrivateDirectory(join(payload, PRODUCTION_RECOVERY), 'production recovery');
  const bytes = await readPrivateFile(join(payload, 'projects-v1', WORKSPACE), MAX_MANIFEST_BYTES, 'workspace');
  const workspace = parseWorkspace(bytes);
  const { blobs, records, inventorySha256 } = await loadInventory(folder, verified);
  const expected = new Set<string>();
  let stageLedgers = 0, interruptedRuns = 0, historicalPlanVersions = 0;
  for (const [name, entry] of records) {
    const history = await readHistory(join(folder, name), entry);
    if (verifyProductionScope({ workspace, artifacts }, history, name)) historicalPlanVersions++;
    if (!history.ledger) continue;
    stageLedgers++;
    if (indexDrafts(history.ledger, expected)) interruptedRuns++;
  }
  checkDraftInventory(blobs, expected);
  return {
    validationStatus: 'inventory-verified', scope: 'recipes-stage-history-and-ledger-bound-drafts',
    replayAllowed: false, nativeReopenRequired: true, recipes: records.size, stageLedgers, interruptedRuns, historicalPlanVersions,
    draftBlobs: blobs.size, inventorySha256, workspaceSha256: digest(bytes),
  };
}
