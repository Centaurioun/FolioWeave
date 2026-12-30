import { z } from 'zod';
import { PagePolicy } from './pages.ts';
import { IssueError } from './issue.ts';

const observed = z.object({
  state: z.enum(['failed', 'unknown']),
  failure: z.literal('NATIVE_OVERSET_DETECTED'),
  measuredOverset: z.object({
    positions: z.array(z.number().int().positive()).min(1).max(8),
    trackingRestored: z.boolean(),
  }),
});

export function overflowReview(
  data: unknown,
  positions: readonly number[],
  policy: z.infer<typeof PagePolicy>,
  count: number,
) {
  const parsed = observed.safeParse(data);
  if (!parsed.success) throw new IssueError('MEASURED_OVERSET_REQUIRED');
  const { state, measuredOverset } = parsed.data;
  const affected = measuredOverset.positions;
  if (affected.some((n) => !positions.includes(n)) || new Set(affected).size !== affected.length)
    throw new IssueError('OVERSET_SCOPE_CHANGED');
  const last = Math.max(...positions);
  const tailCandidate =
    affected.length === 1 && affected[0] === last && !policy.fixedStarts.some((p) => p.position === last);
  return {
    affected,
    trackingRestored: measuredOverset.trackingRestored,
    candidatePages: tailCandidate ? count : 0,
    manualPositions: tailCandidate ? [] : affected,
    requiresReconciliation: state === 'unknown',
    requiresEditorApproval: true,
    automaticRetry: false,
    sourceOverset: 'native-measured',
    candidateFit: 'not-measured',
    requiresRecomposition: true,
    publicationApproved: false,
  };
}
