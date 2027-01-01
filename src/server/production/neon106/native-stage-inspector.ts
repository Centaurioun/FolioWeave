import path from 'node:path';
import { SUPPORTED_NON_FONT_LINK_EXTENSIONS } from '../../../../packages/contracts/src/index.ts';
import { loadLayout } from '../../agent-layout.ts';
import { sanitizeUntrustedLabel } from '../../mcp/untrusted-label.ts';
import type { ProjectRepository } from '../../repository.ts';
import { retouchedLayout } from '../retouched-layout.ts';
import { computeNativeStageDigest, resolveNativeRun } from './native-run-resolution.ts';
import {
  currentNativeProof,
  hasVerifiedNativeLayout,
  resolveNextNativeStageFromLedger,
  type NativeStageRecord,
} from './native-run-stages.ts';
import { nativeStageBlockReason } from './native-stage-preconditions.ts';
import { lookupPastStep, NATIVE_RUN_STEPS, PROPOSAL_RUN_STEPS, RUN_STEPS, type RunSelectionData } from './run-storage.ts';

export async function inspectNativeStages(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
) {
  const { plan, composition, ledger } = await resolveNativeRun(root, repo, selection);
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
      executionRunId: rec?.executionRunId ?? null,
      jobId: rec?.jobId ?? null,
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
      tocContentVerified: rec?.tocConvergence?.tocContentVerified === true,
      errorCode: rec?.errorCode ?? null,
      ...(rec?.status === 'reconciliation-required' && rec.executionRunId && {
        executionRunId: rec.executionRunId,
        expectedDigest: rec.digest,
      }),
      reason: rec?.reason ?? null,
    };
  });
  const needsReconciliation = Object.values(ledger?.stages ?? {}).some(
    (rec) => rec && (rec.status === 'running' || rec.status === 'reconciliation-required'),
  );
  const reason = !needsReconciliation && nextNativeStage && expectedDigest
    ? await nativeStageBlockReason(root, repo, selection, nextNativeStage, expectedDigest)
    : null;
  const blocked = needsReconciliation || reason !== null;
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
    ...(reason && { reason, next: 'resume_issue_run' }),
    nextNativeStage: blocked ? null : nextNativeStage,
    expectedDigest: blocked ? null : expectedDigest,
    resumable: !blocked && (composition ? Boolean(nextNativeStage) : proposalStages.some((s) => s.status === 'pending')),
    nativeLayoutVerified: hasVerifiedNativeLayout(ledger, requiresThreeWay),
    publicationApproved: false,
    printReady: false,
  };
}

function revisionSummary(record: NativeStageRecord | undefined) {
  if (!record) return null;
  const { proofPages, fontReconciliation, imageQc, tocConvergence, ...summary } = record;
  return {
    ...summary,
    proofPageCount: proofPages?.length,
    fontCheckCount: fontReconciliation?.length,
    imageWarningCount: imageQc?.warnings.length,
    tocConverged: tocConvergence?.converged,
    tocContentVerified: tocConvergence?.tocContentVerified === true,
  };
}

export async function inspectNativeImageQc(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
  minimumPpiOverride?: number,
) {
  const { plan, ledger } = await resolveNativeRun(root, repo, selection);
  const { savedRecipe } = await import('../run.ts');
  const recipe = await savedRecipe(root, selection);
  const minimumPpi = Math.max(minimumPpiOverride ?? 300, recipe.images?.minimumPpi ?? 0);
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
  const revision = ledger?.stages.three_way_revision;
  const revisedQc = revision?.imageQc
    ? { ...revisionSummary(revision), imageQc: revision.imageQc, fontReconciliation: revision.fontReconciliation }
    : null;
  return {
    projectId: selection.projectId,
    runRef: selection.runRef,
    planId: plan.planId,
    planVersion: plan.version,
    minimumPpi,
    supportedExtensions: [...SUPPORTED_NON_FONT_LINK_EXTENSIONS],
    totalPlannedImages: items.length,
    missingBytesCount: missingCount,
    nativeStage: revision && revision.status !== 'skipped' ? revisedQc : ledger?.stages.native_image_qc ?? null,
    items: items.slice(0, 50),
    publicationApproved: false,
    printReady: false,
  };
}

export async function inspectNativeTocAndFolios(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
  { offset = 0, limit = 10 }: { offset?: number; limit?: number } = {},
) {
  const { plan, ledger } = await resolveNativeRun(root, repo, selection);
  const tocRecord = plan.derivedFrom?.purpose === 'manuscript-revision'
    ? currentNativeProof(ledger, true)
    : ledger?.stages.native_toc_convergence;
  const convergence = tocRecord?.tocConvergence;
  const { articleStarts = [], mismatchedFolios = [], ...metrics } = convergence ?? {};
  const checks = ledger?.stages.native_compose?.storyChecks ?? [];
  const total = plan.articles.length;
  const current = convergence?.converged && tocRecord?.status === 'completed' && checks.length === total && articleStarts.length === total &&
    articleStarts.every((start, i) => start.storyId === checks[i]?.storyId);
  const articles = [...plan.articles].sort((a, b) => a.position - b.position)
    .slice(offset, offset + limit).map((item, i) => {
      const start = current ? articleStarts[offset + i] : undefined;
      return {
        position: item.position,
        articleId: item.articleId,
        untrustedTitle: sanitizeUntrustedLabel(repo.getArticle(item.articleId)?.title, 160),
        sectionLabel: sanitizeUntrustedLabel(item.sectionLabel, 80),
        estimatedPages: item.estimatedPages,
        targetStoryId: item.targetStoryId ?? null,
        physicalPage: start ? start.pageIndex + 1 : null,
        pageLabel: start ? sanitizeUntrustedLabel(start.pageLabel, 64) : null,
      };
    });
  return {
    projectId: selection.projectId,
    runRef: selection.runRef,
    planId: plan.planId,
    planVersion: plan.version,
    tocStageStatus: tocRecord?.status ?? 'pending',
    convergence: convergence ? {
      ...metrics, tocContentVerified: convergence.tocContentVerified === true,
      mismatchCount: mismatchedFolios.length,
      mismatchedFolios: mismatchedFolios.slice(offset, offset + limit),
    } : null,
    offset, total,
    nextOffset: offset + limit < Math.max(total, mismatchedFolios.length) ? offset + limit : null,
    measuredArticleCount: current ? articleStarts.length : 0,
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
  const { plan, composition, ledger } = await resolveNativeRun(root, repo, selection);
  const isRevision = plan.derivedFrom?.purpose === 'manuscript-revision';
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
    nativeStage: revisionSummary(ledger?.stages.three_way_revision),
    nativeLayoutVerified: hasVerifiedNativeLayout(ledger, true),
    publicationApproved: false,
  };
}
