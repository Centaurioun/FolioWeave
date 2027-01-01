import type { VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import type { NavSectionId } from './r27/workbenchMetadata.ts';

export const DIRTY_PLAN_ISSUE_SWITCH_BLOCKED_MESSAGE =
  'Kaydedilmemiş sayı planı taslağı var. Sayı planı değiştirmeden önce taslağı kaydedin veya güncel planı yükleyip taslağı bırakın.';

export type IssuePlanSwitchResult =
  | { allowed: true; nextPlanId: string }
  | { allowed: false; blockedMessage: string };

export function evaluateIssuePlanSwitch(input: {
  activeNav: NavSectionId;
  currentPlanId: string | null;
  nextPlanId: string;
  hasUnsavedIssuePlanChanges: boolean;
}): IssuePlanSwitchResult {
  if (input.nextPlanId === input.currentPlanId) {
    return {
      allowed: true,
      nextPlanId: input.nextPlanId,
    };
  }
  if (input.activeNav === 'sayi-planlayici' && input.hasUnsavedIssuePlanChanges) {
    return {
      allowed: false,
      blockedMessage: DIRTY_PLAN_ISSUE_SWITCH_BLOCKED_MESSAGE,
    };
  }
  return {
    allowed: true,
    nextPlanId: input.nextPlanId,
  };
}

export function reconcileActiveIssuePlanSelection(
  issuePlans: readonly VersionedIssuePlan[],
  currentPlanId: string | null
): string | null {
  if (currentPlanId && issuePlans.some((plan) => plan.planId === currentPlanId)) {
    return currentPlanId;
  }
  return issuePlans[0]?.planId ?? null;
}
