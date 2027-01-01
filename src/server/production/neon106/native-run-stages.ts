import path from 'node:path';
import { z } from 'zod';
import { ProposalHash, ProposalId } from '../../../../packages/contracts/src/agent-proposals.ts';
import {
  NativeArticleStartSchema,
  NativeFontReconciliationEntrySchema,
  NativeFolioMismatchSchema,
  NativeProofPageImageSchema,
  NativeReflowAdjustmentRecordSchema,
  NativeStoryTargetCheckSchema,
} from '../../../../packages/contracts/src/r14/native-composition-delivery.ts';
import { assertWriterFenceToken, type WriterFenceToken } from '../../writer-authority.ts';
import { IssueError } from '../issue.ts';
import { NATIVE_RUN_STEPS, type NativeRunStep } from './run-steps.ts';
import {
  readValidatedPrivateJsonFile,
  recipeDirectory,
  RECIPE_MAX_BYTES,
  replaceFileAtomically,
  type RunSelectionData,
} from './run-storage.ts';

export const NativeStageStatusSchema = z.enum([
  'pending',
  'running',
  'completed',
  'skipped',
  'failed',
  'rolled-back',
  'reconciliation-required',
]);
export type NativeStageStatus = z.infer<typeof NativeStageStatusSchema>;

export const NativeImageQcRecordSchema = z
  .object({
    totalImages: z.number().int().nonnegative(),
    minimumPpi: z.number().positive(),
    belowMinimumPpi: z.number().int().nonnegative(),
    brokenLinks: z.number().int().nonnegative(),
    outsideRootLinks: z.number().int().nonnegative(),
    supportedExtensions: z.array(z.string().max(16)).max(32).default([]),
    warnings: z.array(z.string().max(256)).max(128).default([]),
  })
  .strict();

export const NativeTocStageSummarySchema = z
  .object({
    converged: z.boolean(),
    articleStarts: z.array(NativeArticleStartSchema).max(500).optional(),
    layoutConverged: z.boolean().optional(),
    tocContentVerified: z.boolean().optional(),
    iterations: z.number().int().nonnegative(),
    maxIterations: z.number().int().positive(),
    tocEntriesCount: z.number().int().nonnegative(),
    mismatchedFolios: z.array(NativeFolioMismatchSchema).max(512).default([]),
    blankUnexpectedPages: z.array(z.number().int().positive()).max(512).default([]),
  })
  .strict();

export const ThreeWayRevisionStageSummarySchema = z
  .object({
    applicable: z.boolean(),
    editedBlocks: z.number().int().nonnegative(),
    preservedRetouches: z.number().int().nonnegative(),
    conflicts: z.number().int().nonnegative(),
    retouchedLayoutFileId: ProposalId.optional(),
    retouchedLayoutSha256: ProposalHash.optional(),
    revisedInddSha256: ProposalHash.optional(),
    remeasuredOverset: z.boolean().default(false),
    notes: z.array(z.string().max(256)).max(64).default([]),
  })
  .strict();

export const PdfProofFontSummarySchema = z
  .object({
    state: z.enum(['measured', 'unavailable']),
    total: z.number().int().nonnegative().optional(),
    embedded: z.number().int().nonnegative().optional(),
    notEmbedded: z.number().int().nonnegative().optional(),
    subset: z.number().int().nonnegative().optional(),
    withoutUnicodeMap: z.number().int().nonnegative().optional(),
    scope: z.string().max(64).optional(),
    matching: z.number().int().nonnegative().optional(),
    matchingEmbedded: z.number().int().nonnegative().optional(),
  })
  .strict();

export const NativeStageRecordSchema = z
  .object({
    stage: z.enum(NATIVE_RUN_STEPS),
    status: NativeStageStatusSchema,
    updatedAt: z.string().min(1).max(64),
    digest: ProposalHash,
    executionRunId: z.string().min(1).max(160).optional(),
    jobId: z.string().min(1).max(160).optional(),
    hostIdentity: z.string().min(1).max(256).optional(),
    documentId: z.string().min(1).max(160).optional(),
    workingDocumentPath: z.string().min(1).max(1024).optional(),
    derivativeInddPath: z.string().min(1).max(1024).optional(),
    derivativeInddSha256: ProposalHash.optional(),
    pdfProofPath: z.string().min(1).max(1024).optional(),
    pdfProofSha256: ProposalHash.optional(),
    pdfFontSummary: PdfProofFontSummarySchema.optional(),
    pageCount: z.number().int().positive().optional(),
    reopenVerified: z.boolean().optional(),
    proofPages: z.array(NativeProofPageImageSchema).max(500).optional(),
    storyChecks: z.array(NativeStoryTargetCheckSchema).max(500).optional(),
    oversetStoryIds: z.array(z.string().max(160)).max(500).optional(),
    fontReconciliation: z.array(NativeFontReconciliationEntrySchema).max(500).optional(),
    reflowAdjustments: z.array(NativeReflowAdjustmentRecordSchema).max(500).optional(),
    rolledBack: z.boolean().optional(),
    oversetAfter: z.boolean().optional(),
    imageQc: NativeImageQcRecordSchema.optional(),
    imagePlacementSha256: ProposalHash.optional(),
    draftLinksSha256: ProposalHash.optional(),
    tocConvergence: NativeTocStageSummarySchema.optional(),
    threeWayRevision: ThreeWayRevisionStageSummarySchema.optional(),
    errorCode: z.string().max(128).optional(),
    reason: z.string().max(256).optional(),
  })
  .strict();
export type NativeStageRecord = z.infer<typeof NativeStageRecordSchema>;

export const NativeStageLedgerSchema = z
  .object({
    format: z.literal(1),
    projectId: ProposalId,
    runRef: ProposalHash,
    planId: z.string().min(1).max(128),
    planVersion: z.number().int().positive(),
    compositionId: z.string().min(1).max(200),
    derivativeSha256: ProposalHash,
    updatedAt: z.string().min(1).max(64),
    publicationApproved: z.literal(false),
    printReady: z.literal(false),
    stages: z.partialRecord(z.enum(NATIVE_RUN_STEPS), NativeStageRecordSchema),
  })
  .strict();
export type NativeStageLedger = z.infer<typeof NativeStageLedgerSchema>;

function hasRenderedPages(record: NativeStageRecord) {
  const pages = record.proofPages;
  return !!record.pdfProofPath && !!record.pdfProofSha256 && !!pages?.length &&
    pages.length === record.pageCount && pages.every((page, i) => page.pageNumber === i + 1);
}

function hasReopenedDerivative(record: NativeStageRecord) {
  return record.reopenVerified === true && !!record.derivativeInddSha256 &&
    !!record.derivativeInddPath && record.workingDocumentPath === record.derivativeInddPath;
}

function verifiedRevisionSource(record: NativeStageRecord) {
  const source = record.threeWayRevision;
  return source?.applicable && source.retouchedLayoutFileId && source.retouchedLayoutSha256 &&
    source.revisedInddSha256 === record.derivativeInddSha256;
}

// A proof made before selective edits is retained as history. Legacy revision
// records verified the saved INDD only and carry no proof of its visible text.
export function currentNativeProof(ledger: NativeStageLedger | null, requiresRevision: boolean) {
  const original = ledger?.stages.native_proof_render;
  const revision = ledger?.stages.three_way_revision;
  if (!requiresRevision && (!revision || revision.status === 'skipped')) {
    return original?.status === 'completed' ? original : undefined;
  }
  if (revision?.status !== 'completed' || !verifiedRevisionSource(revision)) return undefined;
  if (!hasReopenedDerivative(revision) || !hasRenderedPages(revision)) return undefined;
  if (!revision.tocConvergence?.converged || revision.oversetAfter !== false) return undefined;
  if (revision.pdfProofPath === original?.pdfProofPath || revision.derivativeInddPath === original?.derivativeInddPath) return undefined;
  return revision;
}

// A simulated runner exercises the same records, including reopen and PDF
// checks. Only a completed chain dispatched to the same Adobe host can
// establish native layout evidence. Each stage owns a separate host lock.
function nativeAttempt(record: NativeStageRecord | undefined) {
  return record?.status === 'completed' && !!record.documentId && !!record.jobId &&
    /^Adobe InDesign(?: 20\d{2})?$/.test(record.hostIdentity ?? '') &&
    z.uuidv4().safeParse(record.executionRunId).success;
}

function sameHostJob(row: NativeStageRecord, proof: NativeStageRecord) {
  return row.jobId === proof.jobId && row.hostIdentity === proof.hostIdentity && nativeAttempt(row);
}

export function hasVerifiedNativeLayout(ledger: NativeStageLedger | null, requiresRevision: boolean) {
  const proof = currentNativeProof(ledger, requiresRevision);
  if (!ledger || !proof || !hasReopenedDerivative(proof) || !hasRenderedPages(proof)) return false;
  const attempts = new Set<string>();
  for (const step of NATIVE_RUN_STEPS) {
    const row = ledger.stages[step];
    if (row?.stage !== step || !sameHostJob(row, proof)) return false;
    if (!row.executionRunId || attempts.has(row.executionRunId)) return false;
    attempts.add(row.executionRunId);
    if (step === proof.stage) return true;
  }
  return false;
}

export function currentNativeOverset(ledger: NativeStageLedger | null, requiresRevision: boolean) {
  const record = requiresRevision ? currentNativeProof(ledger, true) : ledger?.stages.native_reflow;
  if (record?.oversetAfter === undefined || !nativeAttempt(record)) return 'not-measured';
  return record.oversetAfter ? 'overset-remaining' : 'measured-clear';
}

function stageLedgerFilename(runRef: string): string {
  return `${ProposalHash.parse(runRef)}.stages.json`;
}

export async function readNativeStageLedger(
  root: string,
  selection: RunSelectionData,
  expected?: { planId: string; planVersion: number; compositionId: string; derivativeSha256: string },
): Promise<NativeStageLedger | null> {
  const folder = await recipeDirectory(root);
  const filePath = path.join(folder, stageLedgerFilename(selection.runRef));
  try {
    const ledger = await readValidatedPrivateJsonFile(filePath, NativeStageLedgerSchema, RECIPE_MAX_BYTES * 4);
    if (ledger.projectId !== selection.projectId || ledger.runRef !== selection.runRef) {
      throw new IssueError('NATIVE_STAGE_SCOPE_CHANGED');
    }
    if (expected) {
      const sameOutput =
        ledger.planId === expected.planId &&
        ledger.planVersion === expected.planVersion &&
        ledger.compositionId === expected.compositionId &&
        ledger.derivativeSha256 === expected.derivativeSha256;
      if (!sameOutput) return null;
    }
    return ledger;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function writeNativeStageLedger(
  root: string,
  ledger: NativeStageLedger,
  options?: { fenceToken?: WriterFenceToken },
): Promise<NativeStageLedger> {
  assertWriterFenceToken(options?.fenceToken);
  const validated = NativeStageLedgerSchema.parse(ledger);
  const folder = await recipeDirectory(root);
  const targetPath = path.join(folder, stageLedgerFilename(validated.runRef));
  const bytes = Buffer.from(JSON.stringify(validated), 'utf8');
  await replaceFileAtomically(folder, targetPath, bytes, RECIPE_MAX_BYTES * 4, options);
  return validated;
}

export function createEmptyNativeStageLedger(params: {
  projectId: string;
  runRef: string;
  planId: string;
  planVersion: number;
  compositionId: string;
  derivativeSha256: string;
}): NativeStageLedger {
  return {
    format: 1,
    projectId: params.projectId,
    runRef: params.runRef,
    planId: params.planId,
    planVersion: params.planVersion,
    compositionId: params.compositionId,
    derivativeSha256: params.derivativeSha256,
    updatedAt: new Date().toISOString(),
    publicationApproved: false,
    printReady: false,
    stages: {},
  };
}

export function isTerminalCompletedStage(record: NativeStageRecord | undefined): boolean {
  return record?.status === 'completed' || record?.status === 'skipped';
}

export async function resolvePlanIdFromSavedRecipe(
  root: string,
  selection: RunSelectionData,
): Promise<string | null> {
  const minimalSavedSchema = z
    .object({
      format: z.literal(1),
      recipe: z
        .object({
          source: z
            .object({
              kind: z.enum(['new', 'existing']),
              projectId: z.string(),
              planId: z.string().optional(),
            })
            .passthrough(),
        })
        .passthrough(),
      created: z.number().int().positive(),
    })
    .passthrough();
  const folder = await recipeDirectory(root);
  const filePath = path.join(folder, `${ProposalHash.parse(selection.runRef)}.json`);
  const saved = await readValidatedPrivateJsonFile(filePath, minimalSavedSchema);
  if (saved.recipe.source.projectId !== selection.projectId) {
    throw new IssueError('RECIPE_CHANGED');
  }
  return saved.recipe.source.kind === 'existing' ? saved.recipe.source.planId ?? null : null;
}

export function resolveNextNativeStageFromLedger(params: {
  ledger: NativeStageLedger | null;
  requiresThreeWayRevision: boolean;
}): NativeRunStep | null {
  const stages = params.ledger?.stages ?? {};
  for (const step of NATIVE_RUN_STEPS) {
    if (step === 'three_way_revision' && !params.requiresThreeWayRevision) continue;
    const record = stages[step];
    if (!isTerminalCompletedStage(record)) {
      return step;
    }
  }
  return null;
}
