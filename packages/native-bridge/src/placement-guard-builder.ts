import type { OverflowLayoutResult } from '../../story-flow/src/index.ts';
import type { NativeDocxPlacementRequest } from './story-placement-service.ts';

/**
 * Shared safety guard fields forwarded across both composed IDML pre-dispatch
 * gating and direct DOCX native story placement.
 *
 * Adding a new guard key here automatically enforces compile-time forwarding
 * through `ExhaustivePlacementGuardFields` and `buildPlacementGuardFields`.
 */
export interface PlacementGuardFields {
  readonly expectedVersion: number;
  readonly currentPlanVersion: number;
  readonly expectedDocumentFingerprint?: string;
  readonly overflowLayout?: OverflowLayoutResult;
  readonly expectedOverflowPlanRevision?: number;
  readonly expectedOverflowFrameAssignmentsHash?: string;
}

type PlacementGuardKey = keyof PlacementGuardFields;

/**
 * Exhaustive required-key projection of `PlacementGuardFields`.
 *
 * Every guard key MUST be explicitly present in object literals typed as or
 * checked against this type (optional keys may still hold `undefined`).
 * Omitting any guard key causes `tsc --noEmit` to fail (`TS2741`).
 */
export type ExhaustivePlacementGuardFields = {
  readonly [K in PlacementGuardKey]: PlacementGuardFields[K];
};

/**
 * Exhaustively projects all safety guard fields from a pipeline request (or
 * compatible guard source) without dynamic spreading so omitted optional keys
 * fail TypeScript compilation.
 */
export function buildPlacementGuardFields(
  source: Readonly<PlacementGuardFields>,
): ExhaustivePlacementGuardFields {
  return {
    expectedVersion: source.expectedVersion,
    currentPlanVersion: source.currentPlanVersion,
    expectedDocumentFingerprint: source.expectedDocumentFingerprint,
    overflowLayout: source.overflowLayout,
    expectedOverflowPlanRevision: source.expectedOverflowPlanRevision,
    expectedOverflowFrameAssignmentsHash: source.expectedOverflowFrameAssignmentsHash,
  } satisfies ExhaustivePlacementGuardFields;
}

export type DirectDocxPlacementBase = Omit<NativeDocxPlacementRequest, keyof PlacementGuardFields>;

/**
 * Builds an exhaustively guarded `NativeDocxPlacementRequest` for direct DOCX
 * placement by routing all safety guard keys through `buildPlacementGuardFields`.
 */
export function buildDirectDocxPlacementRequest(
  base: DirectDocxPlacementBase,
  source: Readonly<PlacementGuardFields>,
): NativeDocxPlacementRequest & ExhaustivePlacementGuardFields {
  const guards = buildPlacementGuardFields(source);
  return {
    runDir: base.runDir,
    docxBuffer: base.docxBuffer,
    docxSha256: base.docxSha256,
    targetDocument: base.targetDocument,
    targetStoryId: base.targetStoryId,
    semanticContext: base.semanticContext,
    operationId: base.operationId,
    runner: base.runner,
    timeoutMs: base.timeoutMs,
    expectedVersion: guards.expectedVersion,
    currentPlanVersion: guards.currentPlanVersion,
    expectedDocumentFingerprint: guards.expectedDocumentFingerprint,
    overflowLayout: guards.overflowLayout,
    expectedOverflowPlanRevision: guards.expectedOverflowPlanRevision,
    expectedOverflowFrameAssignmentsHash: guards.expectedOverflowFrameAssignmentsHash,
  } satisfies NativeDocxPlacementRequest & ExhaustivePlacementGuardFields;
}
