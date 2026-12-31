import path from 'node:path';
import { z } from 'zod';
import { ProposalHash, ProposalId } from '../../../../packages/contracts/src/agent-proposals.ts';
import {
  isIssueCompositionRecordComplete,
  type IssueCompositionRecordV2,
} from '../../../../packages/contracts/src/index.ts';
import {
  NativeFontReconciliationEntrySchema,
  NativeFolioMismatchSchema,
  NativeProofPageImageSchema,
  NativeReflowAdjustmentRecordSchema,
  NativeStoryTargetCheckSchema,
} from '../../../../packages/contracts/src/r14/native-composition-delivery.ts';
import { fingerprint } from '../../agent-proposal-store.ts';
import type { ProjectRepository } from '../../repository.ts';
import { IssueError } from '../issue.ts';
import {
  lookupPastStep,
  NATIVE_RUN_STEPS,
  readValidatedPrivateJsonFile,
  recipeDirectory,
  RECIPE_MAX_BYTES,
  replaceFileAtomically,
  type NativeRunStep,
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

export async function writeNativeStageLedger(root: string, ledger: NativeStageLedger): Promise<NativeStageLedger> {
  const validated = NativeStageLedgerSchema.parse(ledger);
  const folder = await recipeDirectory(root);
  const targetPath = path.join(folder, stageLedgerFilename(validated.runRef));
  const bytes = Buffer.from(JSON.stringify(validated), 'utf8');
  await replaceFileAtomically(folder, targetPath, bytes, RECIPE_MAX_BYTES * 4);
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

type IssuePlanSummary = Pick<NonNullable<ReturnType<ProjectRepository['getIssuePlan']>>, 'planId' | 'version'>;
type CompleteCompositionRecord = IssueCompositionRecordV2 & { derivativeSha256: string };

export function computeNativeStageDigest(params: {
  selection: RunSelectionData;
  plan: IssuePlanSummary;
  compositionId: string;
  derivativeSha256: string;
  stage: NativeRunStep;
  ledger: NativeStageLedger | null;
}): string {
  return fingerprint([
    'native-stage-v1',
    params.selection,
    params.plan.planId,
    params.plan.version,
    params.compositionId,
    params.derivativeSha256,
    params.stage,
    params.ledger?.stages ?? {},
  ]);
}

export async function prepareNativeStageProposal(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
  options: {
    readonly stage?: NativeRunStep;
    readonly expectedDigest?: string;
  } = {},
): Promise<{
  readonly stage: NativeRunStep;
  readonly expectedDigest: string;
  readonly planId: string;
  readonly planVersion: number;
  readonly compositionId: string;
  readonly derivativeSha256: string;
}> {
  const existingPlanId = await resolvePlanIdFromSavedRecipe(root, selection);
  const creation = existingPlanId ? null : await lookupPastStep(root, selection, 'create_issue');
  const createdPlanId = creation && 'planId' in creation ? creation.planId : undefined;
  const planId = existingPlanId ?? createdPlanId;
  if (!planId) throw new IssueError('PLAN_REQUIRED');
  const plan = repo.getIssuePlan(planId);
  if (!plan || plan.isSampleData || plan.projectId !== selection.projectId) {
    throw new IssueError('PLAN_REQUIRED');
  }
  const composition = repo
    .listIssueCompositions(plan.projectId)
    .filter(
      (r): r is CompleteCompositionRecord =>
        isIssueCompositionRecordComplete(r) &&
        r.planId === plan.planId &&
        r.planVersion === plan.version &&
        Boolean(r.derivativeSha256),
    )
    .at(-1);
  if (!composition) throw new IssueError('APPLIED_COMPOSITION_REQUIRED');
  const ledger =
    (await readNativeStageLedger(root, selection, {
      planId: plan.planId,
      planVersion: plan.version,
      compositionId: composition.compositionId,
      derivativeSha256: composition.derivativeSha256,
    })) ??
    createEmptyNativeStageLedger({
      projectId: selection.projectId,
      runRef: selection.runRef,
      planId: plan.planId,
      planVersion: plan.version,
      compositionId: composition.compositionId,
      derivativeSha256: composition.derivativeSha256,
    });
  const requiresThreeWay = plan.derivedFrom?.purpose === 'manuscript-revision';
  const stage = options.stage ?? resolveNextNativeStageFromLedger({ ledger, requiresThreeWayRevision: requiresThreeWay });
  if (!stage) throw new IssueError('ALL_NATIVE_STAGES_COMPLETED');
  const existingRecord = ledger.stages[stage];
  if (existingRecord && (existingRecord.status === 'running' || existingRecord.status === 'reconciliation-required')) {
    throw new IssueError('RECONCILE_NATIVE_STAGE_FIRST');
  }
  const expectedDigest = computeNativeStageDigest({
    selection,
    plan,
    compositionId: composition.compositionId,
    derivativeSha256: composition.derivativeSha256,
    stage,
    ledger,
  });
  if (options.expectedDigest && options.expectedDigest !== expectedDigest) {
    throw new IssueError('STEP_CHANGED_RESUME_FIRST');
  }
  return {
    stage,
    expectedDigest,
    planId: plan.planId,
    planVersion: plan.version,
    compositionId: composition.compositionId,
    derivativeSha256: composition.derivativeSha256,
  };
}
