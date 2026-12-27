import type {
  CompositionProfileRef,
  IssuePlanArticleItem,
  ReviewedSectionTransition,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import type { api } from '../lib/api.ts';

export interface IssuePlanSavePayload {
  expectedVersion: number;
  issueTitle: string;
  issueNumber: string;
  targetPageBudget: number;
  status: VersionedIssuePlan['status'];
  articles: IssuePlanArticleItem[];
  sectionConstraints?: VersionedIssuePlan['sectionConstraints'];
  reviewedTransition?: ReviewedSectionTransition;
}

export interface IssuePlanOperationHandle<TSession extends { projectId: string }> {
  session: TSession;
  isCurrent: () => boolean;
  finish: () => void;
}

export function createIssuePlanUpdateHandlers<TSession extends { projectId: string }>(deps: {
  apiClient: typeof api;
  beginOperation: () => IssuePlanOperationHandle<TSession>;
  clearStatusBanner: () => void;
  refreshWorkspace: (projectId: string, session: TSession) => Promise<unknown>;
}) {
  const runPlanUpdate = async (
    planId: string,
    payload: Parameters<typeof api.updateIssuePlan>[1]
  ) => {
    const op = deps.beginOperation();
    try {
      const res = await deps.apiClient.updateIssuePlan(planId, payload);
      if (op.isCurrent()) {
        deps.clearStatusBanner();
        await deps.refreshWorkspace(op.session.projectId, op.session);
      }
      return res;
    } finally {
      op.finish();
    }
  };

  const handleSaveIssuePlan = async (planId: string, payload: IssuePlanSavePayload) => {
    const res = await runPlanUpdate(planId, payload);
    return { warnings: res.warnings, plan: res.plan, transitionRecord: res.transitionRecord };
  };

  const handleBindCompositionProfile = async (
    planId: string,
    expectedVersion: number,
    compositionProfileRef: CompositionProfileRef | null
  ) => {
    const res = await runPlanUpdate(planId, { expectedVersion, compositionProfileRef });
    return res.plan;
  };

  return { handleSaveIssuePlan, handleBindCompositionProfile };
}
