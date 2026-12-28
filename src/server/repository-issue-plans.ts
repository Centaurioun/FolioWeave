import {
  IssuePlanTransitionAuditRecordSchema,
  VersionedIssuePlanSchema,
  type IssuePlanTransitionAuditRecord,
  type ProjectRecord,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';

export function buildIssuePlanTransitionsByPlanId(
  issuePlans: readonly VersionedIssuePlan[],
  listTransitions: (planId: string) => IssuePlanTransitionAuditRecord[],
): Record<string, IssuePlanTransitionAuditRecord[]> {
  const transitionsByPlanId: Record<string, IssuePlanTransitionAuditRecord[]> = {};
  for (const plan of issuePlans) {
    transitionsByPlanId[plan.planId] = listTransitions(plan.planId);
  }
  return transitionsByPlanId;
}

export function validateIssuePlanSave(
  plan: VersionedIssuePlan,
  existing: VersionedIssuePlan | undefined,
  transitionRecord?: IssuePlanTransitionAuditRecord,
): { parsed: VersionedIssuePlan; parsedTransition?: IssuePlanTransitionAuditRecord } {
  const parsed = VersionedIssuePlanSchema.parse(plan);
  if (existing && existing.projectId !== parsed.projectId) {
    throw new Error('SAYI_PLANI_PROJE_KIMLIGI_DEGISIMI_REDDEDILDI');
  }
  if (existing && parsed.version !== existing.version + 1) {
    throw new Error('SAYI_PLANI_SURUM_ARTISI_GECERSIZ');
  }
  if (!existing && parsed.version !== 1) {
    throw new Error('SAYI_PLANI_ILK_SURUMU_GECERSIZ');
  }
  const sectionIds = new Set((parsed.sectionConstraints ?? []).map((section) => section.sectionId));
  for (const item of parsed.articles) {
    if (item.sectionId !== undefined && !sectionIds.has(item.sectionId)) {
      throw new Error(`SAYI_PLANI_BOLUM_KIMLIGI_BULUNAMADI:${item.sectionId}`);
    }
  }
  const parsedTransition = transitionRecord
    ? IssuePlanTransitionAuditRecordSchema.parse(transitionRecord)
    : undefined;
  if (
    parsedTransition &&
    (parsedTransition.planId !== parsed.planId ||
      parsedTransition.projectId !== parsed.projectId ||
      parsedTransition.nextVersion !== parsed.version)
  ) {
    throw new Error('SAYI_PLANI_GECIS_KAYDI_KIMLIK_UYUSMAZLIGI');
  }
  return { parsed, parsedTransition };
}

export type ActiveIssuePlanValidationErrorCode =
  | 'PROJECT_NOT_FOUND'
  | 'SAMPLE_PROJECT_READ_ONLY'
  | 'ISSUE_PLAN_NOT_FOUND'
  | 'ISSUE_PLAN_PROJECT_MISMATCH';

export class ActiveIssuePlanError extends Error {
  readonly code: ActiveIssuePlanValidationErrorCode;
  readonly status: 404 | 409;

  constructor(code: ActiveIssuePlanValidationErrorCode, status: 404 | 409, message: string) {
    super(message);
    this.name = 'ActiveIssuePlanError';
    this.code = code;
    this.status = status;
  }
}

export function resolveActiveIssuePlanUpdate(
  projects: ReadonlyMap<string, ProjectRecord>,
  issuePlans: ReadonlyMap<string, VersionedIssuePlan>,
  projectId: string,
  planId: string,
): { updatedProject: ProjectRecord; plan: VersionedIssuePlan } {
  const project = projects.get(projectId);
  if (!project) {
    throw new ActiveIssuePlanError('PROJECT_NOT_FOUND', 404, 'Proje bulunamadı.');
  }
  if (project.isSampleData) {
    throw new ActiveIssuePlanError(
      'SAMPLE_PROJECT_READ_ONLY',
      409,
      'Örnek proje salt okunurdur; aktif sayı planı değiştirilemez.',
    );
  }
  const plan = issuePlans.get(planId);
  if (!plan) {
    throw new ActiveIssuePlanError('ISSUE_PLAN_NOT_FOUND', 404, 'Sayı planı bulunamadı.');
  }
  if (plan.projectId !== projectId) {
    throw new ActiveIssuePlanError(
      'ISSUE_PLAN_PROJECT_MISMATCH',
      409,
      'Belirtilen sayı planı bu projeye ait değil.',
    );
  }
  return {
    updatedProject: {
      ...project,
      activeIssuePlanId: plan.planId,
    },
    plan,
  };
}
