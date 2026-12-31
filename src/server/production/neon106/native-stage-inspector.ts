import path from 'node:path';
import {
  isIssueCompositionRecordComplete,
  SUPPORTED_NON_FONT_LINK_EXTENSIONS,
  type IssueCompositionRecordV2,
} from '../../../../packages/contracts/src/index.ts';
import { loadLayout } from '../../agent-layout.ts';
import { sanitizeUntrustedLabel } from '../../mcp/untrusted-label.ts';
import type { ProjectRepository } from '../../repository.ts';
import { IssueError } from '../issue.ts';
import { retouchedLayout } from '../retouched-layout.ts';
import {
  readNativeStageLedger,
  resolveNextNativeStageFromLedger,
  resolvePlanIdFromSavedRecipe,
} from './native-run-stages.ts';
import { resolveNativeWordLayout } from './native-word-layout.ts';
import { computeNativeStageDigest } from './native-stage-executor.ts';
import { lookupPastStep, NATIVE_RUN_STEPS, PROPOSAL_RUN_STEPS, RUN_STEPS, type RunSelectionData } from './run-storage.ts';

async function resolveRunPlanAndComposition(root: string, repo: ProjectRepository, selection: RunSelectionData) {
  const existingPlanId = await resolvePlanIdFromSavedRecipe(root, selection);
  const creation = existingPlanId ? null : await lookupPastStep(root, selection, 'create_issue');
  const createdPlanId = creation && 'planId' in creation ? creation.planId : undefined;
  const planId = existingPlanId ?? createdPlanId;
  if (!planId) throw new IssueError('PLAN_REQUIRED');
  const plan = repo.getIssuePlan(planId);
  if (!plan || plan.isSampleData || plan.projectId !== selection.projectId) {
    throw new IssueError('PLAN_REQUIRED');
  }
  const composeReceipt = await lookupPastStep(root, selection, 'compose_idml');
  const composeId = composeReceipt && 'compositionId' in composeReceipt ? composeReceipt.compositionId : undefined;
  const rawComp = composeId
    ? repo.getIssueComposition(composeId)
    : repo.listIssueCompositions(plan.projectId).find(
        (r) => isIssueCompositionRecordComplete(r) && r.planId === plan.planId && r.planVersion === plan.version && Boolean(r.derivativeSha256),
      );
  const composition: (IssueCompositionRecordV2 & { derivativeSha256: string }) | undefined =
    isIssueCompositionRecordComplete(rawComp) && rawComp.derivativeSha256
      ? (rawComp as IssueCompositionRecordV2 & { derivativeSha256: string })
      : undefined;
  return { plan, composeReceipt, composition };
}

export async function inspectNativeStages(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
) {
  const { plan, composition: structural } = await resolveRunPlanAndComposition(root, repo, selection);
  const composition = await resolveNativeWordLayout(root, repo, selection, plan) ?? structural;
  const proposalStages = await Promise.all(
    PROPOSAL_RUN_STEPS.map(async (step) => {
      const receipt = await lookupPastStep(root, selection, step);
      return {
        stage: step,
        kind: 'proposal' as const,
        status: receipt?.state ?? 'pending',
        requestId: receipt?.requestId ?? null,
      };
    }),
  );
  const compId = composition?.compositionId ?? null;
  const compSha = composition?.derivativeSha256 ?? null;
  const ledger = compId && compSha
    ? await readNativeStageLedger(root, selection, {
        planId: plan.planId,
        planVersion: plan.version,
        compositionId: compId,
        derivativeSha256: compSha,
      })
    : null;
  const requiresThreeWay = plan.derivedFrom?.purpose === 'manuscript-revision';
  const nextNativeStage = compId && compSha
    ? resolveNextNativeStageFromLedger({ ledger, requiresThreeWayRevision: requiresThreeWay })
    : null;
  const expectedDigest = nextNativeStage && compId && compSha
    ? computeNativeStageDigest({
        selection,
        plan,
        compositionId: compId,
        derivativeSha256: compSha,
        stage: nextNativeStage,
        ledger,
      })
    : null;
  const nativeStages = NATIVE_RUN_STEPS.map((step) => {
    const rec = ledger?.stages[step];
    return {
      stage: step,
      kind: 'native' as const,
      status: rec?.status ?? (step === 'three_way_revision' && !requiresThreeWay ? 'skipped' : 'pending'),
      updatedAt: rec?.updatedAt ?? null,
      documentId: rec?.documentId ?? null,
      workingDocumentPath: rec?.workingDocumentPath ?? null,
      derivativeInddSha256: rec?.derivativeInddSha256 ?? null,
      revisedInddSha256: rec?.threeWayRevision?.revisedInddSha256 ?? null,
      pdfProofSha256: rec?.pdfProofSha256 ?? null,
      pageCount: rec?.pageCount ?? null,
      reopenVerified: rec?.reopenVerified ?? false,
      rolledBack: rec?.rolledBack ?? false,
      oversetAfter: rec?.oversetAfter ?? null,
      tocConverged: rec?.tocConvergence?.converged ?? null,
      errorCode: rec?.errorCode ?? null,
      reason: rec?.reason ?? null,
    };
  });
  const blocked = Object.values(ledger?.stages ?? {}).some(
    (rec) => rec && (rec.status === 'running' || rec.status === 'reconciliation-required'),
  );
  return {
    projectId: selection.projectId,
    runRef: selection.runRef,
    planId: plan.planId,
    planVersion: plan.version,
    compositionId: compId,
    derivativeSha256: compSha,
    compositionInput: composition && 'inputKind' in composition ? 'bound-template' : compId ? 'composed-idml' : null,
    totalSteps: RUN_STEPS.length,
    stages: [...proposalStages, ...nativeStages],
    blocked,
    nextNativeStage: blocked ? null : nextNativeStage,
    expectedDigest: blocked ? null : expectedDigest,
    resumable: !blocked && Boolean(nextNativeStage || proposalStages.some((s) => s.status === 'pending')),
    nativeLayoutVerified: Boolean(ledger?.stages.native_proof_render?.status === 'completed'),
    publicationApproved: false,
    printReady: false,
  };
}

export async function inspectNativeImageQc(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
  minimumPpiOverride?: number,
) {
  const { plan, composition } = await resolveRunPlanAndComposition(root, repo, selection);
  const minimumPpi = minimumPpiOverride ?? 300;
  const ledger = composition?.derivativeSha256
    ? await readNativeStageLedger(root, selection, {
        planId: plan.planId,
        planVersion: plan.version,
        compositionId: composition.compositionId,
        derivativeSha256: composition.derivativeSha256,
      })
    : null;
  const planned = plan.plannedImages ?? [];
  const items = planned.map((image) => {
    const file = repo.getFile(image.fileId);
    const ext = file ? path.extname(file.sanitizedName).slice(1).toLowerCase() : '';
    const hasBytes = Boolean(file && repo.getFileBuffer(image.fileId));
    return {
      frameRef: image.frameRef,
      fileId: image.fileId,
      sourceSha256: image.sourceSha256,
      fit: image.fit,
      extension: ext || 'unknown',
      extensionSupported: ext ? (SUPPORTED_NON_FONT_LINK_EXTENSIONS as readonly string[]).includes(ext) : false,
      bytesPresent: hasBytes,
    };
  });
  const missingCount = items.filter((item) => !item.bytesPresent).length;
  return {
    projectId: selection.projectId,
    runRef: selection.runRef,
    planId: plan.planId,
    planVersion: plan.version,
    minimumPpi,
    supportedExtensions: [...SUPPORTED_NON_FONT_LINK_EXTENSIONS],
    totalPlannedImages: items.length,
    missingBytesCount: missingCount,
    nativeStage: ledger?.stages.native_image_qc ?? null,
    items: items.slice(0, 50),
    publicationApproved: false,
    printReady: false,
  };
}

export async function inspectNativeTocAndFolios(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
) {
  const { plan, composition } = await resolveRunPlanAndComposition(root, repo, selection);
  const ledger = composition?.derivativeSha256
    ? await readNativeStageLedger(root, selection, {
        planId: plan.planId,
        planVersion: plan.version,
        compositionId: composition.compositionId,
        derivativeSha256: composition.derivativeSha256,
      })
    : null;
  const tocRecord = ledger?.stages.native_toc_convergence ?? null;
  const articles = [...plan.articles]
    .sort((a, b) => a.position - b.position)
    .map((item) => ({
      position: item.position,
      articleId: item.articleId,
      sectionLabel: sanitizeUntrustedLabel(item.sectionLabel, 80),
      estimatedPages: item.estimatedPages,
      targetStoryId: item.targetStoryId ?? null,
    }));
  return {
    projectId: selection.projectId,
    runRef: selection.runRef,
    planId: plan.planId,
    planVersion: plan.version,
    tocStageStatus: tocRecord?.status ?? 'pending',
    convergence: tocRecord?.tocConvergence ?? null,
    articles,
    publicationApproved: false,
    printReady: false,
  };
}

export async function inspectThreeWayRevision(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
  retouched?: { layoutFileId: string; layoutSha256: string },
) {
  const { plan, composition } = await resolveRunPlanAndComposition(root, repo, selection);
  const isRevision = plan.derivedFrom?.purpose === 'manuscript-revision';
  const ledger = composition?.derivativeSha256
    ? await readNativeStageLedger(root, selection, {
        planId: plan.planId,
        planVersion: plan.version,
        compositionId: composition.compositionId,
        derivativeSha256: composition.derivativeSha256,
      })
    : null;
  if (!isRevision) {
    return {
      projectId: selection.projectId,
      runRef: selection.runRef,
      planId: plan.planId,
      planVersion: plan.version,
      applicable: false,
      reason: 'NOT_A_REVISION_PLAN',
      nativeStage: ledger?.stages.three_way_revision ?? null,
      publicationApproved: false,
    };
  }
  const retouchedPreview = retouched
    ? await retouchedLayout(
        repo,
        {
          projectId: selection.projectId,
          planId: plan.planId,
          expectedVersion: plan.version,
          layoutFileId: retouched.layoutFileId,
          layoutSha256: retouched.layoutSha256,
        },
        false,
      ).catch((error: unknown) => ({ error: error instanceof Error ? error.message : 'REVISION_PREVIEW_FAILED' }))
    : null;

  const layoutId = composition?.idmlSourceFileId;
  const layoutSha = composition?.idmlSourceSha256;
  const layoutMeta = layoutId && layoutSha
    ? loadLayout(repo, { projectId: selection.projectId, planId: plan.planId, expectedVersion: plan.version, layoutFileId: layoutId, layoutSha256: layoutSha }).report.counts
    : null;

  const formattedPreview =
    retouchedPreview && 'kind' in retouchedPreview && retouchedPreview.kind === 'preview'
      ? {
          kind: retouchedPreview.kind,
          digest: retouchedPreview.digest,
          editedPositions: retouchedPreview.edits.map((e) => ({ position: e.position, paragraph: e.paragraph })),
          preservedCount: retouchedPreview.preserved.length,
        }
      : retouchedPreview;

  return {
    projectId: selection.projectId,
    runRef: selection.runRef,
    planId: plan.planId,
    planVersion: plan.version,
    applicable: true,
    derivedFrom: plan.derivedFrom,
    layoutCounts: layoutMeta,
    retouchedPreview: formattedPreview,
    nativeStage: ledger?.stages.three_way_revision ?? null,
    publicationApproved: false,
  };
}
