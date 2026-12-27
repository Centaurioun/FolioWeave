import type { IdmlInspectionReport } from '../../../contracts/src/index.ts';
import type { OverflowLayoutResult } from '../../../story-flow/src/overflow-layout.ts';
import type { GeometricBoundsTuple, MultiFrameSlotSpec } from './multi-frame.ts';

function allocateScopedRemapId(
  originalId: string,
  storyId: string,
  allocated: Set<string>
): string {
  const baseCandidate = `${originalId}__${storyId}`;
  if (!allocated.has(baseCandidate)) {
    allocated.add(baseCandidate);
    return baseCandidate;
  }
  let suffix = 2;
  while (allocated.has(`${baseCandidate}__${suffix}`)) {
    suffix += 1;
  }
  const candidate = `${baseCandidate}__${suffix}`;
  allocated.add(candidate);
  return candidate;
}

export interface OverflowGeneratedIdRemapper {
  resolveAssignmentIds(assignment: OverflowLayoutResult['frameAssignments'][number]): {
    frameId: string;
    pageId: string;
    spreadId: string;
  };
  getRemappedIds(): Record<string, string>;
}

/**
 * Deterministically remaps colliding generated frame/page/spread IDs scoped to
 * `layout.storyId`, while never remapping non-generated existing archive IDs.
 */
export function createOverflowGeneratedIdRemapper(
  sourceReport: IdmlInspectionReport,
  layout: OverflowLayoutResult
): OverflowGeneratedIdRemapper {
  const existingFrameIds = new Set(sourceReport.textFrames.map((f) => f.frameId));
  const existingSpreadIds = new Set(sourceReport.spreads.map((s) => s.spreadId));
  const existingPageIds = new Set(
    sourceReport.spreads.flatMap((s) => s.pages.map((p) => p.pageId))
  );

  const allocatedFrameIds = new Set<string>([
    ...existingFrameIds,
    ...layout.frameAssignments.map((a) => a.frameId),
  ]);
  const allocatedPageIds = new Set<string>([
    ...existingPageIds,
    ...layout.frameAssignments.map((a) => a.pageId),
  ]);
  const allocatedSpreadIds = new Set<string>([
    ...existingSpreadIds,
    ...layout.frameAssignments.map((a) => a.spreadId),
  ]);

  const generatedPageIds = new Set(layout.generatedPages.map((p) => p.pageId));
  const generatedSpreadIds = new Set(layout.generatedPages.map((p) => p.spreadId));
  const frameIdRemap = new Map<string, string>();
  const pageIdRemap = new Map<string, string>();
  const spreadIdRemap = new Map<string, string>();

  return {
    resolveAssignmentIds(assignment) {
      // Never remap non-generated existing IDs; only remap colliding generated IDs.
      let frameId = assignment.frameId;
      let pageId = assignment.pageId;
      let spreadId = assignment.spreadId;

      if (assignment.isGenerated) {
        if (existingFrameIds.has(assignment.frameId)) {
          let mapped = frameIdRemap.get(assignment.frameId);
          if (!mapped) {
            mapped = allocateScopedRemapId(assignment.frameId, layout.storyId, allocatedFrameIds);
            frameIdRemap.set(assignment.frameId, mapped);
          }
          frameId = mapped;
        }

        if (generatedPageIds.has(assignment.pageId) && existingPageIds.has(assignment.pageId)) {
          let mapped = pageIdRemap.get(assignment.pageId);
          if (!mapped) {
            mapped = allocateScopedRemapId(assignment.pageId, layout.storyId, allocatedPageIds);
            pageIdRemap.set(assignment.pageId, mapped);
          }
          pageId = mapped;
        }

        if (generatedSpreadIds.has(assignment.spreadId) && existingSpreadIds.has(assignment.spreadId)) {
          let mapped = spreadIdRemap.get(assignment.spreadId);
          if (!mapped) {
            mapped = allocateScopedRemapId(assignment.spreadId, layout.storyId, allocatedSpreadIds);
            spreadIdRemap.set(assignment.spreadId, mapped);
          }
          spreadId = mapped;
        }
      }

      return { frameId, pageId, spreadId };
    },

    getRemappedIds() {
      const remappedEntries: Array<[string, string]> = [
        ...frameIdRemap.entries(),
        ...pageIdRemap.entries(),
        ...spreadIdRemap.entries(),
      ].sort(([a], [b]) => a.localeCompare(b, 'en'));
      return Object.fromEntries(remappedEntries);
    },
  };
}

export function buildRemappedOverflowFrameSpecs(
  sourceReport: IdmlInspectionReport,
  layout: OverflowLayoutResult,
  targetFrameSpecs?: readonly MultiFrameSlotSpec[]
): {
  frameSpecs: MultiFrameSlotSpec[];
  remappedIds: Record<string, string>;
} {
  const idRemapper = createOverflowGeneratedIdRemapper(sourceReport, layout);
  const generatedPagesById = new Map(layout.generatedPages.map((p) => [p.pageId, p]));

  const frameSpecs: MultiFrameSlotSpec[] = layout.frameAssignments.map((assignment, idx) => {
    const geomBounds: GeometricBoundsTuple | undefined = assignment.boundsPt
      ? [
          assignment.boundsPt.top,
          assignment.boundsPt.left,
          assignment.boundsPt.bottom,
          assignment.boundsPt.right,
        ]
      : undefined;

    if (assignment.isGenerated && !geomBounds) {
      throw new Error(
        `OVERFLOW_BINDING_INVALID: Generated frame "${assignment.frameId}" is missing boundsPt.`
      );
    }

    const genPage = generatedPagesById.get(assignment.pageId);
    const pageBounds: GeometricBoundsTuple | undefined = genPage
      ? [0, 0, genPage.heightPt, genPage.widthPt]
      : undefined;

    if (targetFrameSpecs !== undefined) {
      if (targetFrameSpecs.length !== layout.frameAssignments.length) {
        throw new Error(
          `OVERFLOW_BINDING_MISMATCH: Caller targetFrameSpecs length (${targetFrameSpecs.length}) conflicts with solver frameAssignments (${layout.frameAssignments.length}).`
        );
      }
      const callerSpec = targetFrameSpecs[idx]!;
      if (
        callerSpec.frameId !== assignment.frameId ||
        callerSpec.pageId !== assignment.pageId ||
        callerSpec.spreadId !== assignment.spreadId
      ) {
        throw new Error(
          `OVERFLOW_BINDING_MISMATCH: Caller targetFrameSpecs[${idx}] (${callerSpec.frameId}/${callerSpec.spreadId}/${callerSpec.pageId}) conflicts with solver assignment (${assignment.frameId}/${assignment.spreadId}/${assignment.pageId}).`
        );
      }
      if (geomBounds && callerSpec.geometricBounds) {
        const same = geomBounds.every((v, i) => v === callerSpec.geometricBounds![i]);
        if (!same) {
          throw new Error(
            `OVERFLOW_BINDING_MISMATCH: Caller targetFrameSpecs[${idx}].geometricBounds [${callerSpec.geometricBounds.join(', ')}] conflicts with solver boundsPt [${geomBounds.join(', ')}].`
          );
        }
      }
    }

    const resolvedIds = idRemapper.resolveAssignmentIds(assignment);
    return {
      frameId: resolvedIds.frameId,
      spreadId: resolvedIds.spreadId,
      pageId: resolvedIds.pageId,
      pageName: String(assignment.pageIndex + 1),
      ...(geomBounds ? { geometricBounds: geomBounds } : {}),
      ...(pageBounds ? { pageBounds } : {}),
      itemTransform: '1 0 0 1 0 0',
      columnCount: assignment.capacity.columnCount,
      name: assignment.isGenerated ? `FW Continuation Frame ${idx + 1}` : assignment.frameId,
    };
  });

  return {
    frameSpecs,
    remappedIds: idRemapper.getRemappedIds(),
  };
}
