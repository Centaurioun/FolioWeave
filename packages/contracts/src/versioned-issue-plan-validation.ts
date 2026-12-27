import { z } from 'zod';

export interface VersionedIssuePlanSectionConstraintInput {
  sectionId: string;
  sectionLabel: string;
  orderIndex?: number;
  minPageBudget?: number;
  maxPageBudget?: number;
  fixedPageCount?: number;
  lockedStartPage?: number;
  startPageParity?: 'any' | 'recto' | 'verso';
}

export interface VersionedIssuePlanArticleInput {
  articleId: string;
  sectionId?: string;
  sectionLabel: string;
}

export interface VersionedIssuePlanValidationInput {
  status: string;
  nativeLayoutVerified: boolean;
  targetPageBudget: number;
  articles: readonly VersionedIssuePlanArticleInput[];
  sectionConstraints?: readonly VersionedIssuePlanSectionConstraintInput[];
}

export function validateVersionedIssuePlan(
  plan: VersionedIssuePlanValidationInput,
  ctx: z.RefinementCtx
): void {
  if (plan.status === 'native-verified' && !plan.nativeLayoutVerified) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['status'],
      message: 'NATIVE_VERIFIED_REQUIRES_NATIVE_LAYOUT_VERIFIED',
    });
  }

  const constraints = plan.sectionConstraints;
  if (!constraints) {
    plan.articles.forEach((article, index) => {
      if (article.sectionId) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['articles', index, 'sectionId'], message: 'SECTION_CONSTRAINT_MISSING' });
      }
    });
    return;
  }

  const sectionsById = new Map<string, VersionedIssuePlanSectionConstraintInput>();
  const membership = new Map<string, string[]>();
  const sectionLabels = new Set(constraints.map((section) => section.sectionLabel));
  let minimumCommittedPages = 0;
  const orderIndexes = new Set<number>();

  constraints.forEach((section, index) => {
    if (sectionsById.has(section.sectionId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index, 'sectionId'], message: 'DUPLICATE_SECTION_ID' });
    } else {
      sectionsById.set(section.sectionId, section);
    }
    if (section.orderIndex !== undefined) {
      if (orderIndexes.has(section.orderIndex)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index, 'orderIndex'], message: 'DUPLICATE_SECTION_ORDER' });
      }
      orderIndexes.add(section.orderIndex);
    }
    if (section.minPageBudget !== undefined && section.maxPageBudget !== undefined && section.minPageBudget > section.maxPageBudget) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index], message: 'SECTION_MIN_EXCEEDS_MAX' });
    }
    if (section.fixedPageCount !== undefined &&
        ((section.minPageBudget !== undefined && section.fixedPageCount < section.minPageBudget) ||
         (section.maxPageBudget !== undefined && section.fixedPageCount > section.maxPageBudget))) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index], message: 'SECTION_FIXED_BUDGET_CONFLICT' });
    }
    const minimum = section.fixedPageCount ?? section.minPageBudget ?? 0;
    minimumCommittedPages += minimum;
    if (minimum > plan.targetPageBudget) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index], message: 'SECTION_MIN_EXCEEDS_ISSUE_BUDGET' });
    }
    if (section.lockedStartPage !== undefined) {
      if (section.lockedStartPage > plan.targetPageBudget) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index, 'lockedStartPage'], message: 'SECTION_START_EXCEEDS_ISSUE_BUDGET' });
      }
      // FolioWeave's issue planner uses one-based logical pages: odd=recto, even=verso.
      const parity = section.startPageParity;
      if ((parity === 'recto' && section.lockedStartPage % 2 === 0) ||
          (parity === 'verso' && section.lockedStartPage % 2 !== 0)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index, 'lockedStartPage'], message: 'SECTION_START_PARITY_CONFLICT' });
      }
    }
  });

  if (minimumCommittedPages > plan.targetPageBudget) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints'], message: 'SECTION_MINIMUMS_EXCEED_ISSUE_BUDGET' });
  }

  plan.articles.forEach((article, index) => {
    if (article.sectionId) {
      const section = sectionsById.get(article.sectionId);
      if (!section) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['articles', index, 'sectionId'], message: 'UNKNOWN_SECTION_ID' });
        return;
      }
      if (article.sectionLabel !== section.sectionLabel) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['articles', index, 'sectionLabel'], message: 'SECTION_LABEL_IDENTITY_MISMATCH' });
      }
      const members = membership.get(section.sectionId) ?? [];
      members.push(article.articleId);
      membership.set(section.sectionId, members);
    } else if (sectionLabels.has(article.sectionLabel)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['articles', index, 'sectionId'], message: 'SECTION_ID_REQUIRED_FOR_CONSTRAINED_LABEL' });
    }
  });

  constraints.forEach((section, index) => {
    if (!membership.has(section.sectionId)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints', index, 'sectionId'], message: 'SECTION_WITHOUT_MEMBERS' });
    }
  });

  const orderedSections = constraints
    .map((section, index) => ({ section, stableOrder: section.orderIndex ?? index }))
    .sort((a, b) => a.stableOrder - b.stableOrder);
  for (let index = 1; index < orderedSections.length; index++) {
    const previous = orderedSections[index - 1].section;
    const current = orderedSections[index].section;
    if (previous.lockedStartPage === undefined || current.lockedStartPage === undefined) continue;
    const earliestNextStart = previous.lockedStartPage + (previous.fixedPageCount ?? 1);
    if (current.lockedStartPage < earliestNextStart) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints'], message: 'SECTION_ORDER_START_CONFLICT' });
    }
  }
}
