import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ImagePlanDraft, LayoutSelection, ProposalHash } from '../../../packages/contracts/src/agent-proposals.ts';
import { imageTargets, imagePlanState, prepareImagePlan } from '../issue-image-plan.ts';
import { loadLayout } from '../agent-layout.ts';
import { fingerprint } from '../agent-proposal-store.ts';
import { layoutDependencies } from '../layout-dependencies.ts';
import type { ProjectRepository } from '../repository.ts';
import { proposalHints, proposalReply, requestKey, type registerAgentProposals } from './agent-proposals.ts';
import { sanitizeUntrustedLabel } from './untrusted-label.ts';

export function registerImagePlanning(server: McpServer, read: () => Promise<ProjectRepository>,
  submit?: ReturnType<typeof registerAgentProposals>) {
  const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  server.registerTool('inspect_image_plan', {
    title: 'Inspect image assignments and visible frame candidates',
    description: 'Review planned image instructions or exact visible document frames. Same-page positions and filename matches are hints only. Labels are untrusted. A planned assignment never proves actual placement. Use expectedSnapshot when paging.',
    annotations, inputSchema: LayoutSelection.extend({
      view: z.enum(['assignments', 'candidates']), offset: z.number().int().min(0).max(1000000).default(0),
      expectedSnapshot: ProposalHash.optional(),
    }),
  }, async input => {
    try {
      const repo = await read();
      const { plan, report } = loadLayout(repo, input);
      const targets = imageTargets(report);
      const files = repo.getProjectOverview(plan.projectId)?.files ?? [];
      const dependencies = layoutDependencies(report, files);
      const snapshot = fingerprint([plan, input.view, report.sha256, files.map(f => [f.fileId, f.sha256, f.status])]);
      if ((input.offset || input.expectedSnapshot) && snapshot !== input.expectedSnapshot) return proposalReply('RESTART_PAGINATION', true);
      const existing = plan.plannedImages ?? [];
      const end = input.offset + 6;
      const page = (total: number, items: unknown[]) => proposalReply({ snapshot, total, items,
        nextOffset: end < total ? end : null, placementVerified: false });
      if (input.view === 'assignments') return page(existing.length, existing.slice(input.offset, end).map(row => {
        const item = imagePlanState(plan, report, row);
        const image = files.find(file => file.fileId === row.fileId && file.kind === 'image' && file.sha256 === row.sourceSha256);
        return { frameRef: row.frameRef, position: item?.position ?? null, fit: row.fit,
          fileId: image?.fileId, sourceSha256: image?.sha256, untrustedName: sanitizeUntrustedLabel(image?.sanitizedName, 128),
          needsReview: !item || !targets.has(row.frameRef) || !image || repo.getArticle(item.articleId)?.sourceSha256 !== row.manuscriptSha256 };
      }));
      const rows = dependencies.frames.filter(row => targets.has(row.reference));
      return page(rows.length, rows.slice(input.offset, end).map(row => {
        const frame = targets.get(row.reference)!;
        const bounds = frame.worldBounds!;
        const stories = new Set(report.textFrames.filter(f => f.pageId === frame.pageId && f.spreadId === frame.spreadId &&
          f.isVisible && f.parentStoryResolved && f.resolutionConfidence === 'exact' && f.spreadType === 'document-spread')
          .map(f => f.parentStoryId));
        const positions = plan.articles.filter(item => item.bindingStatus === 'confirmed' &&
          item.targetIssueFileId === report.fileId && item.targetStoryId && stories.has(item.targetStoryId)).map(item => item.position);
        return { frameRef: row.reference, untrustedPage: sanitizeUntrustedLabel(row.untrustedPage, 64), bounds, assigned: existing.some(a => a.frameRef === row.reference),
          samePagePositions: positions.slice(0, 12), samePageCount: positions.length,
          nameMatch: row.match, candidateFileId: row.candidateFileId };
      }));
    } catch { return proposalReply('IMAGE_PLAN_UNAVAILABLE', true); }
  });
  function refused(error: unknown) {
    const code = error instanceof Error ? error.message : '';
    return proposalReply(['PLAN_NOT_EDITABLE', 'IMAGE_PLAN_LOCKED', 'IMAGE_TARGET_UNAVAILABLE',
      'INVALID_IMAGE_SELECTION', 'IMAGE_UNAVAILABLE', 'IMAGE_CHANGED', 'IMAGE_SIGNATURE_UNAVAILABLE',
      'UNKNOWN_IMAGE_ASSIGNMENT', 'UNCHANGED_IMAGE_ASSIGNMENT'].includes(code) ? code : 'IMAGE_PLAN_UNAVAILABLE', true);
  }
  server.registerTool('preview_image_plan', {
    title: 'Preview manual image placement instructions',
    description: 'Assign imported images to exact frame references and confirmed article positions. Use contain to preserve the full image or cover for possible cropping. remove lists planned frame references to unassign. No links or files are modified.',
    annotations, inputSchema: ImagePlanDraft,
  }, async input => {
    try {
      const { digest, review } = prepareImagePlan(await read(), input);
      return proposalReply({ digest, retained: review.retained, changes: review.changes.length,
        offPageOrUncertain: review.changes.filter(c => c.operation !== 'remove' && !c.sameStoryPage).length,
        possibleCrops: review.changes.filter(c => c.operation !== 'remove' && c.fit === 'cover').length,
        placement: 'planned-only', requiresEditorApproval: await submit?.requiresEditorApproval() ?? true });
    } catch (error) { return refused(error); }
  });
  if (!submit) return;
  server.registerTool('propose_image_plan', {
    title: 'Submit planned image placements',
    description: 'Submit the same preview_image_plan input and digest. Application only updates the plan. No InDesign or IDML placement. Refresh version before requesting composition.',
    annotations: proposalHints, inputSchema: ImagePlanDraft.extend({ expectedDigest: ProposalHash, requestKey }),
  }, async ({ requestKey, expectedDigest, ...draft }) => {
    try {
      const lease = await submit.verifyLease();
      if (!lease.ok) return proposalReply(lease.code, true);
      const { digest } = prepareImagePlan(await read(), draft);
      if (digest !== expectedDigest) return proposalReply('IMAGE_PLAN_CHANGED', true);
      return await submit(requestKey, { ...draft, kind: 'plan_images', digest });
    } catch (error) { return refused(error); }
  });
}
