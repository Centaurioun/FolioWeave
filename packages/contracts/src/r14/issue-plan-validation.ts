import { z } from 'zod';

export interface IssuePlanValidationArticle {
  articleId: string;
  sectionLabel: string;
  sectionId?: string;
  targetIssueFileId?: string | null;
}

export interface IssuePlanValidationSectionConstraint {
  sectionId: string;
  sectionLabel: string;
  orderIndex?: number;
  lockedStartPage?: number;
  startPageParity?: 'recto' | 'verso' | 'any';
  fixedPageCount?: number;
  minPageBudget?: number;
  maxPageBudget?: number;
}

export interface IssuePlanValidationInput {
  derivedFrom?: {
    purpose: 'manuscript-revision' | 'continuation' | 'profile-template';
  };
  publicationTemplate?: {
    layoutFileId: string;
    layoutSha256: string;
    referenceHashes: string[];
  };
  plannedImages?: ReadonlyArray<{
    layoutFileId: string;
    layoutSha256: string;
  }>;
  status: string;
  nativeLayoutVerified: boolean;
  targetPageBudget: number;
  articles: ReadonlyArray<IssuePlanValidationArticle>;
  sectionConstraints?: ReadonlyArray<IssuePlanValidationSectionConstraint>;
}

function validatePublicationTemplate(plan: IssuePlanValidationInput, ctx: z.RefinementCtx): void {
  const template = plan.publicationTemplate;
  if (plan.derivedFrom?.purpose === 'profile-template' && !template) {
    ctx.addIssue({ code: 'custom', path: ['publicationTemplate'], message: 'PROFILE_TEMPLATE_REQUIRED' });
  }
  if (!template) return;

  if (!template.referenceHashes.includes(template.layoutSha256) ||
      new Set(template.referenceHashes).size !== template.referenceHashes.length) {
    ctx.addIssue({ code: 'custom', path: ['publicationTemplate'], message: 'INVALID_PROFILE_REFERENCES' });
  }
  plan.articles.forEach((article, index) => {
    if (article.targetIssueFileId && article.targetIssueFileId !== template.layoutFileId) {
      ctx.addIssue({ code: 'custom', path: ['articles', index, 'targetIssueFileId'], message: 'PROFILE_LAYOUT_MISMATCH' });
    }
  });
  if (plan.plannedImages?.some((image) => image.layoutFileId !== template.layoutFileId ||
      image.layoutSha256 !== template.layoutSha256)) {
    ctx.addIssue({ code: 'custom', path: ['plannedImages'], message: 'PROFILE_IMAGE_LAYOUT_MISMATCH' });
  }
}

function validateSectionConstraintEntries(
  plan: IssuePlanValidationInput,
  constraints: ReadonlyArray<IssuePlanValidationSectionConstraint>,
  ctx: z.RefinementCtx,
): {
  sectionsById: Map<string, IssuePlanValidationSectionConstraint>;
  minimumCommittedPages: number;
} {
  const sectionsById = new Map<string, IssuePlanValidationSectionConstraint>();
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

  return { sectionsById, minimumCommittedPages };
}

function validateArticleSectionMembership(
  plan: IssuePlanValidationInput,
  constraints: ReadonlyArray<IssuePlanValidationSectionConstraint>,
  sectionsById: ReadonlyMap<string, IssuePlanValidationSectionConstraint>,
  sectionLabels: ReadonlySet<string>,
  ctx: z.RefinementCtx,
): void {
  const membership = new Map<string, string[]>();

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
}

function validateOrderedSectionStarts(
  constraints: ReadonlyArray<IssuePlanValidationSectionConstraint>,
  ctx: z.RefinementCtx,
): void {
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

export function validateVersionedIssuePlan(plan: IssuePlanValidationInput, ctx: z.RefinementCtx): void {
  if (plan.status === 'native-verified' && !plan.nativeLayoutVerified) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['status'],
      message: 'NATIVE_VERIFIED_REQUIRES_NATIVE_LAYOUT_VERIFIED',
    });
  }

  validatePublicationTemplate(plan, ctx);

  const constraints = plan.sectionConstraints;
  if (!constraints) {
    plan.articles.forEach((article, index) => {
      if (article.sectionId) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['articles', index, 'sectionId'], message: 'SECTION_CONSTRAINT_MISSING' });
      }
    });
    return;
  }

  const sectionLabels = new Set(constraints.map((section) => section.sectionLabel));
  const { sectionsById, minimumCommittedPages } = validateSectionConstraintEntries(plan, constraints, ctx);

  if (minimumCommittedPages > plan.targetPageBudget) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sectionConstraints'], message: 'SECTION_MINIMUMS_EXCEED_ISSUE_BUDGET' });
  }

  validateArticleSectionMembership(plan, constraints, sectionsById, sectionLabels, ctx);
  validateOrderedSectionStarts(constraints, ctx);
}
