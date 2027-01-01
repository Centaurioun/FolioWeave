import crypto from 'node:crypto';
import { z } from 'zod';
import {
  type AlternativeIssuePlanProposal,
  type BudgetValidationAndOptimizationReport,
  type IdmlInspectionReport,
  IssuePlanArticleItemSchema,
  IssueSectionConstraintSchema,
  type LockedArticleConstraint,
  type PlannedArticlePlacement,
  type PlannedSectionSummary,
  type StructuredArticle,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import type { DesignDnaRoleStyleMapping } from '../../packages/design-dna/src/index.ts';
import { inspectIdmlBuffer } from '../../packages/idml-core/src/index.ts';
import {
  UNASSIGNED_ARCHETYPE_ID,
  type ExistingArticleBinding,
  planWholeIssue,
  validateAndOptimizeIssueBudget,
} from '../../packages/issue-planner/src/index.ts';
import {
  createProjectDesignDnaPlanningContext,
  findCrossEraArchetypeViolation,
  type ProjectDesignDnaPlanningContext,
} from './design-dna-state.ts';
import type { ProjectRepository } from './repository.ts';

export const MAX_OPTIMIZE_PREVIEW_ARTICLES = 250;

export const IssuePlanOptimizePreviewRequestSchema = z.object({
  planId: z.string().min(1).optional(),
  expectedVersion: z.number().int().positive().optional(),
  targetDesignEraId: z.string().min(1).optional(),
  expectedDesignDnaBundleSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  issueTitle: z.string().min(1).optional(),
  issueNumber: z.string().min(1).optional(),
  targetPageBudget: z.number().int().positive(),
  articles: z.array(IssuePlanArticleItemSchema.strict()),
  sectionConstraints: z.array(IssueSectionConstraintSchema.strict()).optional(),
}).strict();

export type IssuePlanOptimizePreviewRequest = z.infer<typeof IssuePlanOptimizePreviewRequestSchema>;

export interface IssuePlanOptimizePreviewResult {
  dryRun: true;
  readOnlyPreview: true;
  evidenceClassification: 'heuristic-unmeasured';
  nativeLayoutVerified: false;
  humanApprovalRequired: true;
  planVersion: number | null;
  targetDesignEraId?: string;
  designDnaBundleSha256?: string | null;
  roleStyleMappings?: DesignDnaRoleStyleMapping[];
  placements: PlannedArticlePlacement[];
  sections: PlannedSectionSummary[];
  budgetReport: BudgetValidationAndOptimizationReport;
  candidatePlans: AlternativeIssuePlanProposal[];
}

export class IssuePlanOptimizePreviewError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'IssuePlanOptimizePreviewError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface PreviewIssuePlanOptimizationOptions {
  /** Optional IDML inspection seam for deterministic concurrency tests. */
  inspectIdml?: typeof inspectIdmlBuffer;
}

type WorkspaceSnapshot = NonNullable<ReturnType<ProjectRepository['getWorkspaceSnapshot']>>;

const digestBytes = (bytes: Buffer): string =>
  crypto.createHash('sha256').update(bytes).digest('hex');

function resolveTargetPlan(
  snapshot: WorkspaceSnapshot,
  projectId: string,
  planId: string | undefined,
): VersionedIssuePlan | undefined {
  if (!planId) return snapshot.issuePlans[0];
  const plan = snapshot.issuePlans.find((candidate) => candidate.planId === planId);
  if (!plan || plan.projectId !== projectId) {
    throw new IssuePlanOptimizePreviewError(
      404,
      'ISSUE_PLAN_NOT_FOUND',
      'Önizleme için belirtilen sayı planı bu projede bulunamadı.',
    );
  }
  return plan;
}

function assertExpectedPlanVersion(
  plan: VersionedIssuePlan | undefined,
  expectedVersion: number | undefined,
): void {
  if (plan && expectedVersion !== undefined && plan.version !== expectedVersion) {
    throw new IssuePlanOptimizePreviewError(
      409,
      'SURUM_CAKISMASI',
      `SURUM_CAKISMASI (VERSION_CONFLICT): Plan sürümü değişmiş (beklenen: v${expectedVersion}, mevcut: v${plan.version}).`,
    );
  }
}

function revalidatePlanFreshness(
  repository: ProjectRepository,
  projectId: string,
  targetPlanId: string | undefined,
  expectedVersion: number | undefined,
): VersionedIssuePlan | undefined {
  const freshSnapshot = repository.getWorkspaceSnapshot(projectId);
  if (!freshSnapshot) {
    throw new IssuePlanOptimizePreviewError(404, 'PROJECT_NOT_FOUND', 'Proje bulunamadı.');
  }
  const freshPlan = resolveTargetPlan(freshSnapshot, projectId, targetPlanId);
  assertExpectedPlanVersion(freshPlan, expectedVersion);
  return freshPlan;
}

function validateAndCollectArticles(
  repository: ProjectRepository,
  snapshot: WorkspaceSnapshot,
  projectId: string,
  items: IssuePlanOptimizePreviewRequest['articles'],
): StructuredArticle[] {
  if (items.length === 0) {
    throw new IssuePlanOptimizePreviewError(
      422,
      'OPTIMIZE_PREVIEW_EMPTY_ARTICLES',
      'Optimizasyon önizlemesi için planda en az bir makale bulunmalıdır.',
    );
  }
  if (items.length > MAX_OPTIMIZE_PREVIEW_ARTICLES) {
    throw new IssuePlanOptimizePreviewError(
      422,
      'OPTIMIZE_PREVIEW_ARTICLE_LIMIT_EXCEEDED',
      `Optimizasyon önizlemesi en fazla ${MAX_OPTIMIZE_PREVIEW_ARTICLES} makale ile sınırlandırılmıştır.`,
    );
  }

  const seenArticleIds = new Set<string>();
  const articleById = new Map(snapshot.articles.map((article) => [article.articleId, article]));
  const orderedArticles: StructuredArticle[] = [];

  for (const item of items) {
    if (seenArticleIds.has(item.articleId)) {
      throw new IssuePlanOptimizePreviewError(
        422,
        'DUPLICATE_ARTICLE_ID',
        `TEKRARLANAN_MAKALE: "${item.articleId}" taslak makale listesinde birden fazla kez yer alıyor.`,
      );
    }
    seenArticleIds.add(item.articleId);
    const article = articleById.get(item.articleId);
    if (!article) {
      throw new IssuePlanOptimizePreviewError(
        422,
        'UNKNOWN_ARTICLE_ID',
        `BILINMEYEN_MAKALE_REFERANSI: "${item.articleId}" bu projede kayıtlı değil.`,
      );
    }
    const source = snapshot.files.find((file) => file.fileId === article.sourceFileId && file.kind === 'docx');
    const bytes = source ? repository.getFileBuffer(source.fileId) : undefined;
    const validDocx =
      source &&
      source.projectId === projectId &&
      bytes &&
      source.sha256 === article.sourceSha256 &&
      bytes.byteLength === source.sizeBytes &&
      digestBytes(bytes) === source.sha256;
    if (!validDocx) {
      throw new IssuePlanOptimizePreviewError(
        409,
        'OPTIMIZE_PREVIEW_DOCX_SOURCE_MISMATCH',
        `Makale "${article.articleId}" için DOCX kaynağı eksik veya proje kaydıyla uyuşmuyor.`,
      );
    }
    orderedArticles.push(article);
  }
  return orderedArticles;
}

async function inspectReferencedIdmlFiles(
  repository: ProjectRepository,
  snapshot: WorkspaceSnapshot,
  projectId: string,
  items: IssuePlanOptimizePreviewRequest['articles'],
  inspectIdml: typeof inspectIdmlBuffer,
): Promise<Map<string, IdmlInspectionReport>> {
  const inspectedIdmlByFileId = new Map<string, IdmlInspectionReport>();
  for (const item of items) {
    if (!item.targetIssueFileId || inspectedIdmlByFileId.has(item.targetIssueFileId)) continue;
    const file = snapshot.files.find((c) => c.fileId === item.targetIssueFileId && c.kind === 'idml');
    const stored = snapshot.idmlReports[item.targetIssueFileId];
    const bytes = file ? repository.getFileBuffer(file.fileId) : undefined;
    const recordMatches =
      file &&
      file.projectId === projectId &&
      stored &&
      bytes &&
      stored.fileId === file.fileId &&
      stored.sha256 === file.sha256 &&
      bytes.byteLength === file.sizeBytes &&
      digestBytes(bytes) === file.sha256;
    if (!recordMatches) {
      throw new IssuePlanOptimizePreviewError(
        409,
        'OPTIMIZE_PREVIEW_IDML_SOURCE_MISMATCH',
        `Plana bağlı IDML kaynağı ("${item.targetIssueFileId}") veya inceleme raporu güncel değil.`,
      );
    }
    try {
      const fresh = await inspectIdml(bytes, {
        fileId: file.fileId,
        fileName: file.sanitizedName,
        isSampleData: file.isSampleData,
      });
      if (fresh.sha256 !== file.sha256) {
        throw new IssuePlanOptimizePreviewError(
          409,
          'OPTIMIZE_PREVIEW_IDML_SOURCE_MISMATCH',
          'Plana bağlı IDML raporu mevcut kaynak baytlarıyla uyuşmuyor.',
        );
      }
      inspectedIdmlByFileId.set(file.fileId, fresh);
    } catch (error) {
      if (error instanceof IssuePlanOptimizePreviewError) throw error;
      throw new IssuePlanOptimizePreviewError(
        422,
        'OPTIMIZE_PREVIEW_IDML_INSPECTION_FAILED',
        'Plana bağlı IDML kaynağı güvenli şekilde incelenemedi.',
      );
    }
  }
  return inspectedIdmlByFileId;
}

function validateSectionConstraintsInput(
  payload: IssuePlanOptimizePreviewRequest,
): { sectionConstraints: NonNullable<IssuePlanOptimizePreviewRequest['sectionConstraints']>; hasSectionConstraints: boolean; sectionIdByArticleId: Map<string, string> | undefined } {
  const sectionConstraints = payload.sectionConstraints ?? [];
  if (sectionConstraints.length === 0) {
    for (const item of payload.articles) {
      if (item.sectionId) {
        throw new IssuePlanOptimizePreviewError(
          422,
          'UNKNOWN_SECTION_MEMBERSHIP',
          `Makale "${item.articleId}" tanımsız bölüm kimliğine ("${item.sectionId}") referans veriyor.`,
        );
      }
    }
    return { sectionConstraints, hasSectionConstraints: false, sectionIdByArticleId: undefined };
  }

  const constraintIds = new Set<string>();
  for (const constraint of sectionConstraints) {
    if (constraintIds.has(constraint.sectionId)) {
      throw new IssuePlanOptimizePreviewError(
        422,
        'DUPLICATE_SECTION_ID',
        `Bölüm kimliği tekrar ediyor: ${constraint.sectionId}`,
      );
    }
    constraintIds.add(constraint.sectionId);
  }

  const sectionIdByArticleId = new Map<string, string>();
  for (const item of payload.articles) {
    if (!item.sectionId) continue;
    if (!constraintIds.has(item.sectionId)) {
      throw new IssuePlanOptimizePreviewError(
        422,
        'UNKNOWN_SECTION_MEMBERSHIP',
        `Makale "${item.articleId}" tanımsız bölüm kimliğine ("${item.sectionId}") referans veriyor.`,
      );
    }
    sectionIdByArticleId.set(item.articleId, item.sectionId);
  }

  for (const constraint of sectionConstraints) {
    if (!payload.articles.some((item) => item.sectionId === constraint.sectionId)) {
      throw new IssuePlanOptimizePreviewError(
        422,
        'EMPTY_SECTION_CONSTRAINT',
        `"${constraint.sectionLabel}" bölüm kısıtına atanmış en az bir makale bulunmalıdır.`,
      );
    }
  }
  return { sectionConstraints, hasSectionConstraints: true, sectionIdByArticleId };
}

function buildDnaPlanningContextWithGuard(
  snapshot: WorkspaceSnapshot,
  projectId: string,
  payload: IssuePlanOptimizePreviewRequest,
): ProjectDesignDnaPlanningContext {
  const dnaContext = createProjectDesignDnaPlanningContext({
    projectId,
    publicationName: snapshot.project.publicationTitle,
    state: snapshot.designDna,
    targetDesignEraId: payload.targetDesignEraId ?? snapshot.designDna?.activeEraId,
    idmlReports: Object.values(snapshot.idmlReports),
  });

  if (
    payload.expectedDesignDnaBundleSha256 &&
    dnaContext.designDnaBundleSha256?.toLowerCase() !== payload.expectedDesignDnaBundleSha256.toLowerCase()
  ) {
    throw new IssuePlanOptimizePreviewError(
      409,
      'DESIGN_DNA_BUNDLE_STALE',
      'Design DNA kısıt paketi değişmiş; önizleme güncel dönem özetiyle yeniden başlatılmalıdır.',
    );
  }

  const crossEraViolation = findCrossEraArchetypeViolation(
    dnaContext.targetDesignEraId,
    payload.articles.flatMap((a) => a.archetypeCandidates),
    dnaContext.allArchetypes,
  );
  if (crossEraViolation) {
    throw new IssuePlanOptimizePreviewError(
      422,
      'CROSS_ERA_CONTAMINATION_PREVENTED',
      `CROSS_ERA_CONTAMINATION_PREVENTED: "${crossEraViolation.archetypeId}" arketipi "${crossEraViolation.actualEraId}" dönemine ait; hedef dönem ("${crossEraViolation.targetEraId}") ile karıştırılamaz.`,
      crossEraViolation,
    );
  }
  return dnaContext;
}

export async function previewIssuePlanOptimization(
  repository: ProjectRepository,
  projectId: string,
  rawBody: unknown,
  options?: PreviewIssuePlanOptimizationOptions,
): Promise<IssuePlanOptimizePreviewResult> {
  const inspectIdml = options?.inspectIdml ?? inspectIdmlBuffer;
  const snapshot = repository.getWorkspaceSnapshot(projectId);
  if (!snapshot) {
    throw new IssuePlanOptimizePreviewError(404, 'PROJECT_NOT_FOUND', 'Proje bulunamadı.');
  }

  const parsed = IssuePlanOptimizePreviewRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new IssuePlanOptimizePreviewError(
      400,
      'INVALID_OPTIMIZE_PREVIEW_REQUEST',
      'Geçersiz optimizasyon önizleme isteği.',
      parsed.error.issues,
    );
  }
  const payload = parsed.data;
  const existingPlan = resolveTargetPlan(snapshot, projectId, payload.planId);
  assertExpectedPlanVersion(existingPlan, payload.expectedVersion);

  const orderedArticles = validateAndCollectArticles(repository, snapshot, projectId, payload.articles);
  const inspectedIdmlByFileId = await inspectReferencedIdmlFiles(
    repository,
    snapshot,
    projectId,
    payload.articles,
    inspectIdml,
  );

  const targetPlanId = payload.planId ?? existingPlan?.planId;
  const expectedVersionForFreshness = payload.expectedVersion ?? existingPlan?.version;
  revalidatePlanFreshness(repository, projectId, targetPlanId, expectedVersionForFreshness);

  const { sectionConstraints, hasSectionConstraints, sectionIdByArticleId } =
    validateSectionConstraintsInput(payload);
  const dnaContext = buildDnaPlanningContextWithGuard(snapshot, projectId, payload);
  const liveDnaContext =
    !snapshot.project.isSampleData && dnaContext.bundle
      ? createProjectDesignDnaPlanningContext(dnaContext.bundle)
      : null;
  const effectiveDesignDnaProvider = liveDnaContext?.designDnaProvider ?? dnaContext.designDnaProvider;

  const lockedArticles: LockedArticleConstraint[] = payload.articles
    .filter((item) => item.locked)
    .map((item) => {
      const primaryArchetypeId = item.archetypeCandidates[0];
      return {
        articleId: item.articleId,
        lockedPosition: item.position,
        lockedSectionLabel: item.sectionLabel,
        ...(liveDnaContext && primaryArchetypeId && primaryArchetypeId !== UNASSIGNED_ARCHETYPE_ID
          ? { lockedArchetypeId: primaryArchetypeId }
          : {}),
        ...(item.targetIssueFileId ? { targetIssueFileId: item.targetIssueFileId } : {}),
        ...(item.targetStoryId ? { targetStoryId: item.targetStoryId } : {}),
      };
    });

  const existingBindingsByArticleId = new Map<string, ExistingArticleBinding>();
  for (const item of payload.articles) {
    existingBindingsByArticleId.set(item.articleId, {
      ...(item.targetIssueFileId !== undefined ? { targetIssueFileId: item.targetIssueFileId } : {}),
      ...(item.targetStoryId !== undefined ? { targetStoryId: item.targetStoryId } : {}),
      bindingStatus: item.bindingStatus,
      ...(item.notes !== undefined ? { notes: item.notes } : {}),
    });
  }

  const knownArticleIds = new Set(snapshot.articles.map((article) => article.articleId));
  const knownArchetypeIds = new Set(snapshot.archetypes.map((archetype) => archetype.archetypeId));
  const currentVersion = existingPlan?.version ?? 1;

  try {
    const planned = planWholeIssue({
      planId: existingPlan?.planId ?? payload.planId ?? `preview-${projectId}`,
      projectId,
      publicationId: existingPlan?.publicationId ?? snapshot.project.publicationTitle,
      issueTitle: payload.issueTitle ?? existingPlan?.issueTitle ?? snapshot.project.name,
      issueNumber: payload.issueNumber ?? existingPlan?.issueNumber ?? '1',
      targetPageBudget: payload.targetPageBudget,
      articles: orderedArticles,
      version: currentVersion,
      updatedAt: existingPlan?.updatedAt ?? '2026-10-27T00:00:00.000Z',
      isSampleData: existingPlan?.isSampleData ?? snapshot.project.isSampleData,
      targetDesignEraId: dnaContext.targetDesignEraId,
      designDnaProvider: effectiveDesignDnaProvider,
      fallbackArchetypes: snapshot.archetypes,
      knownArticleIds,
      requireAllKnownArticles: false,
      knownArchetypeIds,
      inspectedIdmlByFileId,
      lockedArticles,
      existingBindingsByArticleId,
      ...(hasSectionConstraints ? { sectionConstraints, sectionIdByArticleId } : {}),
    });

    const budgetReport = validateAndOptimizeIssueBudget({
      plan: planned.plan,
      placements: planned.placements,
      sectionConstraints: hasSectionConstraints ? sectionConstraints : undefined,
      sectionConstraintsUseStableIds: hasSectionConstraints,
      lockedArticles,
      existingBindingsByArticleId,
      knownArticleIds,
      requireAllKnownArticles: false,
      knownArchetypeIds,
      inspectedIdmlByFileId,
      designDnaProvider: effectiveDesignDnaProvider,
      targetDesignEraId: dnaContext.targetDesignEraId,
      ...(payload.expectedVersion !== undefined ? { expectedVersion: payload.expectedVersion } : {}),
    });

    const finalPlan = revalidatePlanFreshness(
      repository,
      projectId,
      targetPlanId,
      expectedVersionForFreshness,
    );

    return {
      dryRun: true,
      readOnlyPreview: true,
      evidenceClassification: 'heuristic-unmeasured',
      nativeLayoutVerified: false,
      humanApprovalRequired: true,
      planVersion: finalPlan?.version ?? null,
      targetDesignEraId: dnaContext.targetDesignEraId,
      designDnaBundleSha256: dnaContext.designDnaBundleSha256,
      roleStyleMappings: dnaContext.roleStyleMappings,
      placements: planned.placements,
      sections: planned.sections,
      budgetReport,
      candidatePlans: planned.candidatePlans,
    };
  } catch (error) {
    if (error instanceof IssuePlanOptimizePreviewError) throw error;
    throw new IssuePlanOptimizePreviewError(
      422,
      'OPTIMIZE_PREVIEW_FAILED',
      (error as Error).message || 'Optimizasyon önizlemesi hesaplanamadı.',
    );
  }
}
