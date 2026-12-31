import type { IdmlInspectionReport } from '../../../packages/contracts/src/r14/idml-inspection.ts';
import type { VersionedIssuePlan } from '../../../packages/contracts/src/r14/issue-plan.ts';
import { ImageInstruction } from '../../../packages/native-bridge/src/issue-images.ts';
import { imageTargets } from '../issue-image-plan.ts';

function parseDecodedImageName(uri: string | null): string | null {
  if (!uri) return '';
  try {
    return decodeURIComponent(uri.split('/').at(-1) ?? '');
  } catch {
    return null;
  }
}

export function replaceableFrames(plan: VersionedIssuePlan, report: IdmlInspectionReport) {
  const occupied = new Set(plan.plannedImages?.map((row) => row.frameRef));
  const pages = report.spreads.filter((s) => s.spreadType === 'document-spread').flatMap((s) => s.pages);
  const frames = [...imageTargets(report)];
  const signatures = new Map<string, number>();
  for (const [, frame] of frames) {
    const key = JSON.stringify([frame.pageId, frame.worldBounds]);
    signatures.set(key, (signatures.get(key) ?? 0) + 1);
  }

  return frames.flatMap(([frameRef, frame]) => {
    const key = JSON.stringify([frame.pageId, frame.worldBounds]);
    const eligibleFrame =
      !occupied.has(frameRef) &&
      !frame.parentGroupId &&
      Boolean(frame.linkedResourceUri || frame.emptyGraphicRectangle) &&
      signatures.get(key) === 1;
    if (!eligibleFrame) return [];

    const name = parseDecodedImageName(frame.linkedResourceUri);
    if (name === null) return [];
    if (frame.linkedResourceUri && (!ImageInstruction.shape.originalName.safeParse(name).success || !/\.(png|jpe?g)$/i.test(name))) {
      return [];
    }

    const index = pages.findIndex((p) => p.pageId === frame.pageId);
    if (index < 0 || !pages[index]?.worldBounds || pages.filter((p) => p.pageId === frame.pageId).length !== 1) {
      return [];
    }

    const stories = new Set(
      report.textFrames
        .filter((f) => f.pageId === frame.pageId && f.spreadId === frame.spreadId && f.isVisible && f.parentStoryResolved && f.resolutionConfidence === 'exact')
        .map((f) => f.parentStoryId),
    );
    const positions = plan.articles
      .filter(
        (a) =>
          a.bindingStatus === 'confirmed' &&
          a.targetIssueFileId === report.fileId &&
          a.targetStoryId &&
          stories.has(a.targetStoryId) &&
          !a.locked &&
          !plan.sectionConstraints?.some((s) => s.sectionId === a.sectionId && s.locked),
      )
      .map((a) => a.position);
    return positions.length ? [{ frameRef, frame, page: index + 1, positions, untrustedName: name }] : [];
  });
}

export interface UnexplainedLeftoverImage {
  frameRef: string;
  frameId: string;
  pageId: string | null;
  linkedResourceUri: string;
  blocksPlacement: true;
  reason: 'UNEXPLAINED_PREVIOUS_ISSUE_IMAGE';
}

export function detectUnexplainedLeftoverImages(
  plan: VersionedIssuePlan,
  report: IdmlInspectionReport,
): UnexplainedLeftoverImage[] {
  const occupied = new Set(plan.plannedImages?.map((row) => row.frameRef));
  const leftovers: UnexplainedLeftoverImage[] = [];
  for (const [frameRef, frame] of imageTargets(report)) {
    if (!frame.isVisible || frame.spreadType !== 'document-spread') continue;
    if (occupied.has(frameRef) || !frame.linkedResourceUri) continue;
    leftovers.push({
      frameRef,
      frameId: frame.frameId,
      pageId: frame.pageId ?? null,
      linkedResourceUri: frame.linkedResourceUri.slice(0, 256),
      blocksPlacement: true,
      reason: 'UNEXPLAINED_PREVIOUS_ISSUE_IMAGE',
    });
  }
  return leftovers.sort((a, b) => a.frameRef.localeCompare(b.frameRef));
}
