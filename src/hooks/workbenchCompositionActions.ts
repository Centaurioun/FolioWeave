import type { CompositionProfileRef } from '../../packages/contracts/src/index.ts';
import type { api } from '../lib/api.ts';

export interface WorkbenchProfileBindingContext<TSession extends { projectId: string }> {
  apiClient: typeof api;
  beginOperation: () => {
    isCurrent: () => boolean;
    session: TSession;
    finish: () => void;
  };
  clearStatusBanner: () => void;
  refreshWorkspace: (projectId: string, session: TSession) => Promise<unknown>;
}

export async function bindPlanCompositionProfileAction<TSession extends { projectId: string }>(
  ctx: WorkbenchProfileBindingContext<TSession>,
  planId: string,
  expectedVersion: number,
  compositionProfileRef: CompositionProfileRef | null
) {
  const op = ctx.beginOperation();
  try {
    const res = await ctx.apiClient.updateIssuePlan(planId, {
      expectedVersion,
      compositionProfileRef,
    });
    if (op.isCurrent()) {
      ctx.clearStatusBanner();
      await ctx.refreshWorkspace(op.session.projectId, op.session);
    }
    return res;
  } finally {
    op.finish();
  }
}
