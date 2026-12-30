import {
  IssueCompositionRecord,
  IssueCompositionRecordSchema,
  IssueCompositionRecordV2Schema,
  IssuePlanTransitionAuditRecord,
  IssuePlanTransitionAuditRecordSchema,
  LegacyIssueCompositionRecordSchema,
  ProjectRecord,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
  VersionedIssuePlanSchema,
} from '../../../packages/contracts/src/index.ts';

export interface PlanStorageReadView {
  readonly projects: ReadonlyMap<string, ProjectRecord>;
  readonly files: ReadonlyMap<string, UploadedFileRecord>;
  readonly articles: ReadonlyMap<string, StructuredArticle>;
  readonly issuePlans: ReadonlyMap<string, VersionedIssuePlan>;
  readonly issueCompositions: ReadonlyMap<string, IssueCompositionRecord>;
}

export type ValidatedCompositionWrite =
  | { action: 'noop' }
  | { action: 'upsert'; record: IssueCompositionRecord };

export interface ValidatedIssuePlanWrite {
  plan: VersionedIssuePlan;
  transition?: IssuePlanTransitionAuditRecord;
}

type CompositionV2 = ReturnType<typeof IssueCompositionRecordV2Schema.parse>;

export function listProjectIssueCompositions(
  issueCompositions: ReadonlyMap<string, IssueCompositionRecord>,
  projectId: string,
): IssueCompositionRecord[] {
  return [...issueCompositions.values()].filter((record) => record.projectId === projectId);
}

export function findCompositionRecordByRequestDigest(
  issueCompositions: ReadonlyMap<string, IssueCompositionRecord>,
  projectId: string,
  requestDigest: string,
): IssueCompositionRecord | undefined {
  return [...issueCompositions.values()].find(
    (record) => record.projectId === projectId && record.requestDigest === requestDigest,
  );
}

export function findCompositionRecordByJobId(
  issueCompositions: ReadonlyMap<string, IssueCompositionRecord>,
  jobId: string,
): IssueCompositionRecord | undefined {
  return [...issueCompositions.values()].find((record) => record.jobId === jobId);
}

export function listPlanTransitionRecords(
  transitions: readonly IssuePlanTransitionAuditRecord[],
  planId: string,
): IssuePlanTransitionAuditRecord[] {
  return transitions.filter((record) => record.planId === planId);
}

function sameCompositionIdentity(a: CompositionV2, b: CompositionV2): boolean {
  return (
    a.compositionId === b.compositionId &&
    a.jobId === b.jobId &&
    a.projectId === b.projectId &&
    a.planId === b.planId &&
    a.planVersion === b.planVersion &&
    a.idmlSourceFileId === b.idmlSourceFileId &&
    a.idmlSourceSha256 === b.idmlSourceSha256 &&
    JSON.stringify(a.articles) === JSON.stringify(b.articles) &&
    a.requestDigest === b.requestDigest
  );
}

function canAdvanceComposition(
  from: CompositionV2['lifecycleStatus'],
  to: CompositionV2['lifecycleStatus'],
): boolean {
  if (from === to) return true;
  const transitions: Record<CompositionV2['lifecycleStatus'], readonly CompositionV2['lifecycleStatus'][]> = {
    queued: ['running', 'reconciliation-required', 'failed'],
    running: ['artifacts-published', 'reconciliation-required', 'failed'],
    'artifacts-published': ['completed', 'reconciliation-required'],
    'reconciliation-required': ['artifacts-published', 'completed', 'failed'],
    completed: [],
    failed: [],
  };
  return transitions[from].includes(to);
}

function validateV2CompositionSources(view: PlanStorageReadView, value: CompositionV2): void {
  const sourceLayout = view.files.get(value.idmlSourceFileId);
  const plan = view.issuePlans.get(value.planId);
  if (
    sourceLayout?.projectId !== value.projectId ||
    sourceLayout.kind !== 'idml' ||
    sourceLayout.sha256 !== value.idmlSourceSha256 ||
    plan?.projectId !== value.projectId ||
    plan.version !== value.planVersion
  ) {
    throw new Error('COMPOSITION_SOURCE_OR_PLAN_IDENTITY_MISMATCH');
  }
  for (const item of value.articles) {
    const sourceArticle = view.articles.get(item.articleId);
    const sourceDocx = view.files.get(item.docxFileId);
    if (
      !sourceArticle ||
      sourceArticle.sourceSha256 !== item.docxSha256 ||
      sourceArticle.sourceFileId !== item.docxFileId ||
      sourceDocx?.projectId !== value.projectId ||
      sourceDocx.kind !== 'docx' ||
      sourceDocx.sha256 !== item.docxSha256
    ) {
      throw new Error('COMPOSITION_SOURCE_IDENTITY_MISMATCH');
    }
  }
}

function validateLegacyCompositionSources(
  view: PlanStorageReadView,
  parsed: IssueCompositionRecord,
): void {
  const legacy = LegacyIssueCompositionRecordSchema.parse(parsed);
  const sourceLayout = view.files.get(legacy.sourceIdmlFileId);
  const sourceArticle = view.articles.get(legacy.articleId);
  const sourceDocx = view.files.get(legacy.sourceDocxFileId);
  if (
    sourceLayout?.projectId !== legacy.projectId ||
    sourceLayout.sha256 !== legacy.sourceIdmlSha256 ||
    sourceArticle?.sourceSha256 !== legacy.sourceDocxSha256 ||
    sourceArticle.sourceFileId !== legacy.sourceDocxFileId ||
    sourceDocx?.projectId !== legacy.projectId ||
    sourceDocx.sha256 !== legacy.sourceDocxSha256
  ) {
    throw new Error('COMPOSITION_SOURCE_IDENTITY_MISMATCH');
  }
}

export function validateIssueCompositionWrite(
  view: PlanStorageReadView,
  record: IssueCompositionRecord,
): ValidatedCompositionWrite {
  const parsed = IssueCompositionRecordSchema.parse(record);
  const project = view.projects.get(parsed.projectId);
  if (!project || project.isSampleData) throw new Error('COMPOSITION_PROJECT_NOT_WRITABLE');

  const v2 = IssueCompositionRecordV2Schema.safeParse(parsed);
  if (v2.success) {
    validateV2CompositionSources(view, v2.data);
  } else {
    validateLegacyCompositionSources(view, parsed);
  }

  const existing = view.issueCompositions.get(parsed.compositionId);
  const byJob = [...view.issueCompositions.values()].find((entry) => entry.jobId === parsed.jobId);
  const byDigest = [...view.issueCompositions.values()].find(
    (entry) => entry.projectId === parsed.projectId && entry.requestDigest === parsed.requestDigest,
  );
  if (
    (existing && (existing.requestDigest !== parsed.requestDigest || existing.jobId !== parsed.jobId)) ||
    (byJob && byJob.compositionId !== parsed.compositionId) ||
    (byDigest && (byDigest.jobId !== parsed.jobId || byDigest.compositionId !== parsed.compositionId))
  ) {
    throw new Error('COMPOSITION_IDEMPOTENCY_RECORD_CONFLICT');
  }

  const existingV2 = existing ? IssueCompositionRecordV2Schema.safeParse(existing) : undefined;
  if (existing && existingV2?.success && v2.success) {
    if (
      !sameCompositionIdentity(existingV2.data, v2.data) ||
      !canAdvanceComposition(existingV2.data.lifecycleStatus, v2.data.lifecycleStatus)
    ) {
      throw new Error('COMPOSITION_LIFECYCLE_TRANSITION_INVALID');
    }
    if (
      (existingV2.data.producerBinding &&
        JSON.stringify(existingV2.data.producerBinding) !== JSON.stringify(v2.data.producerBinding)) ||
      (existingV2.data.refusalCode && existingV2.data.refusalCode !== v2.data.refusalCode)
    ) {
      throw new Error('COMPOSITION_PRODUCER_OR_REFUSAL_BINDING_IMMUTABLE');
    }
    if (
      (existingV2.data.derivativeArtifactId &&
        existingV2.data.derivativeArtifactId !== v2.data.derivativeArtifactId) ||
      (existingV2.data.qcArtifactId && existingV2.data.qcArtifactId !== v2.data.qcArtifactId) ||
      (existingV2.data.derivativeSha256 &&
        existingV2.data.derivativeSha256 !== v2.data.derivativeSha256)
    ) {
      throw new Error('COMPOSITION_ARTIFACT_IDENTITY_CHANGED');
    }
  } else if (existing && !v2.success) {
    if (JSON.stringify(existing) !== JSON.stringify(parsed)) {
      throw new Error('LEGACY_COMPOSITION_RECORD_IMMUTABLE');
    }
    return { action: 'noop' };
  }

  return { action: 'upsert', record: parsed };
}

export function validateIssuePlanWrite(
  view: Pick<PlanStorageReadView, 'files' | 'issuePlans'>,
  plan: VersionedIssuePlan,
  transitionRecord?: IssuePlanTransitionAuditRecord,
): ValidatedIssuePlanWrite {
  // Validate the persisted contract before mutating repository state. In particular,
  // section identity and membership must survive both the in-memory and manifest paths.
  const parsed = VersionedIssuePlanSchema.parse(plan);
  const existing = view.issuePlans.get(parsed.planId);
  if (existing && existing.projectId !== parsed.projectId) {
    throw new Error('SAYI_PLANI_PROJE_KIMLIGI_DEGISIMI_REDDEDILDI');
  }
  if (
    existing &&
    JSON.stringify(existing.publicationTemplate) !== JSON.stringify(parsed.publicationTemplate)
  ) {
    throw new Error('PROFILE_TEMPLATE_IMMUTABLE');
  }
  if (parsed.publicationTemplate) {
    const template = parsed.publicationTemplate;
    const file = view.files.get(template.layoutFileId);
    if (
      !file ||
      file.projectId !== parsed.projectId ||
      file.kind !== 'idml' ||
      file.isSampleData ||
      file.sha256 !== template.layoutSha256 ||
      file.status !== 'parsed'
    ) {
      throw new Error('PROFILE_SOURCE_UNAVAILABLE');
    }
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
  return { plan: parsed, transition: parsedTransition };
}
