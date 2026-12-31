import {
  type IssueCompositionRecord,
  IssueCompositionRecordSchema,
  IssueCompositionRecordV2Schema,
  LegacyIssueCompositionRecordSchema,
} from '../../../packages/contracts/src/r14/issue-composition.ts';
import {
  type IssuePlanTransitionAuditRecord,
  IssuePlanTransitionAuditRecordSchema,
  type VersionedIssuePlan,
  VersionedIssuePlanSchema,
} from '../../../packages/contracts/src/r14/issue-plan.ts';
import type { ProjectRecord, UploadedFileRecord } from '../../../packages/contracts/src/r14/project-files-and-ai.ts';
import type { StructuredArticle } from '../../../packages/contracts/src/r14/docx-content.ts';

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

const COMPOSITION_IDENTITY_KEYS = [
  'compositionId',
  'jobId',
  'projectId',
  'planId',
  'planVersion',
  'idmlSourceFileId',
  'idmlSourceSha256',
  'requestDigest',
] as const;

const COMPOSITION_TRANSITIONS: Record<
  CompositionV2['lifecycleStatus'],
  readonly CompositionV2['lifecycleStatus'][]
> = {
  queued: ['running', 'reconciliation-required', 'failed'],
  running: ['artifacts-published', 'reconciliation-required', 'failed'],
  'artifacts-published': ['completed', 'reconciliation-required'],
  'reconciliation-required': ['artifacts-published', 'completed', 'failed'],
  completed: [],
  failed: [],
};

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
  const scalarsMatch = COMPOSITION_IDENTITY_KEYS.every((key) => a[key] === b[key]);
  return scalarsMatch && JSON.stringify(a.articles) === JSON.stringify(b.articles);
}

function canAdvanceComposition(
  from: CompositionV2['lifecycleStatus'],
  to: CompositionV2['lifecycleStatus'],
): boolean {
  return from === to || COMPOSITION_TRANSITIONS[from].includes(to);
}

function matchesProjectFile(
  file: UploadedFileRecord | undefined,
  projectId: string,
  sha256: string,
  kind?: UploadedFileRecord['kind'],
): boolean {
  if (!file || file.projectId !== projectId) return false;
  if (file.sha256 !== sha256) return false;
  return kind === undefined || file.kind === kind;
}

function matchesArticleSource(
  article: StructuredArticle | undefined,
  fileId: string,
  sha256: string,
): boolean {
  if (!article || article.sourceFileId !== fileId) return false;
  return article.sourceSha256 === sha256;
}

function matchesPlanVersion(
  plan: VersionedIssuePlan | undefined,
  projectId: string,
  planVersion: number,
): boolean {
  if (!plan || plan.projectId !== projectId) return false;
  return plan.version === planVersion;
}

function assertV2ArticleSourceMatches(
  view: PlanStorageReadView,
  projectId: string,
  item: CompositionV2['articles'][number],
): void {
  const validArticle = matchesArticleSource(view.articles.get(item.articleId), item.docxFileId, item.docxSha256);
  const validDocx = matchesProjectFile(view.files.get(item.docxFileId), projectId, item.docxSha256, 'docx');
  if (!validArticle || !validDocx) {
    throw new Error('COMPOSITION_SOURCE_IDENTITY_MISMATCH');
  }
}

function validateV2CompositionSources(view: PlanStorageReadView, value: CompositionV2): void {
  const sourceLayout = view.files.get(value.idmlSourceFileId);
  const plan = view.issuePlans.get(value.planId);
  const validLayout = matchesProjectFile(sourceLayout, value.projectId, value.idmlSourceSha256, 'idml');
  const validPlan = matchesPlanVersion(plan, value.projectId, value.planVersion);
  if (!validLayout || !validPlan) {
    throw new Error('COMPOSITION_SOURCE_OR_PLAN_IDENTITY_MISMATCH');
  }
  for (const item of value.articles) {
    assertV2ArticleSourceMatches(view, value.projectId, item);
  }
}

function validateLegacyCompositionSources(
  view: PlanStorageReadView,
  parsed: IssueCompositionRecord,
): void {
  const legacy = LegacyIssueCompositionRecordSchema.parse(parsed);
  const validLayout = matchesProjectFile(view.files.get(legacy.sourceIdmlFileId), legacy.projectId, legacy.sourceIdmlSha256);
  if (!validLayout) {
    throw new Error('COMPOSITION_SOURCE_IDENTITY_MISMATCH');
  }
  const validArticle = matchesArticleSource(view.articles.get(legacy.articleId), legacy.sourceDocxFileId, legacy.sourceDocxSha256);
  const validDocx = matchesProjectFile(view.files.get(legacy.sourceDocxFileId), legacy.projectId, legacy.sourceDocxSha256);
  if (!validArticle || !validDocx) {
    throw new Error('COMPOSITION_SOURCE_IDENTITY_MISMATCH');
  }
}

function differsInDigestOrJob(existing: IssueCompositionRecord, parsed: IssueCompositionRecord): boolean {
  return existing.requestDigest !== parsed.requestDigest || existing.jobId !== parsed.jobId;
}

function differsInJobOrComposition(existing: IssueCompositionRecord, parsed: IssueCompositionRecord): boolean {
  return existing.jobId !== parsed.jobId || existing.compositionId !== parsed.compositionId;
}

function hasCompositionIdempotencyConflict(
  view: PlanStorageReadView,
  parsed: IssueCompositionRecord,
  existing: IssueCompositionRecord | undefined,
): boolean {
  if (existing && differsInDigestOrJob(existing, parsed)) return true;
  const byJob = findCompositionRecordByJobId(view.issueCompositions, parsed.jobId);
  if (byJob && byJob.compositionId !== parsed.compositionId) return true;
  const byDigest = findCompositionRecordByRequestDigest(view.issueCompositions, parsed.projectId, parsed.requestDigest);
  return Boolean(byDigest && differsInJobOrComposition(byDigest, parsed));
}

function assertImmutableBindingFields(existing: CompositionV2, next: CompositionV2): void {
  const producerChanged =
    Boolean(existing.producerBinding) &&
    JSON.stringify(existing.producerBinding) !== JSON.stringify(next.producerBinding);
  const refusalChanged = Boolean(existing.refusalCode) && existing.refusalCode !== next.refusalCode;
  if (producerChanged || refusalChanged) {
    throw new Error('COMPOSITION_PRODUCER_OR_REFUSAL_BINDING_IMMUTABLE');
  }
}

function hasImmutableFieldChanged(existingValue: string | undefined, nextValue: string | undefined): boolean {
  return Boolean(existingValue) && existingValue !== nextValue;
}

function assertImmutableArtifactFields(existing: CompositionV2, next: CompositionV2): void {
  const fields: ReadonlyArray<readonly [string | undefined, string | undefined]> = [
    [existing.derivativeArtifactId, next.derivativeArtifactId],
    [existing.qcArtifactId, next.qcArtifactId],
    [existing.derivativeSha256, next.derivativeSha256],
  ];
  if (fields.some(([prev, curr]) => hasImmutableFieldChanged(prev, curr))) {
    throw new Error('COMPOSITION_ARTIFACT_IDENTITY_CHANGED');
  }
}

function assertValidV2Transition(existing: CompositionV2, next: CompositionV2): void {
  if (!sameCompositionIdentity(existing, next) || !canAdvanceComposition(existing.lifecycleStatus, next.lifecycleStatus)) {
    throw new Error('COMPOSITION_LIFECYCLE_TRANSITION_INVALID');
  }
  assertImmutableBindingFields(existing, next);
  assertImmutableArtifactFields(existing, next);
}

function validateExistingCompositionUpdate(
  existing: IssueCompositionRecord,
  parsed: IssueCompositionRecord,
  v2: ReturnType<typeof IssueCompositionRecordV2Schema.safeParse>,
): ValidatedCompositionWrite {
  if (!v2.success) {
    if (JSON.stringify(existing) !== JSON.stringify(parsed)) {
      throw new Error('LEGACY_COMPOSITION_RECORD_IMMUTABLE');
    }
    return { action: 'noop' };
  }
  const existingV2 = IssueCompositionRecordV2Schema.safeParse(existing);
  if (existingV2.success) {
    assertValidV2Transition(existingV2.data, v2.data);
  }
  return { action: 'upsert', record: parsed };
}

export function validateIssueCompositionWrite(
  view: PlanStorageReadView,
  record: IssueCompositionRecord,
): ValidatedCompositionWrite {
  const parsed = IssueCompositionRecordSchema.parse(record);
  const project = view.projects.get(parsed.projectId);
  if (!project || project.isSampleData) throw new Error('COMPOSITION_PROJECT_NOT_WRITABLE');

  const v2 = IssueCompositionRecordV2Schema.safeParse(parsed);
  if (v2.success) validateV2CompositionSources(view, v2.data);
  else validateLegacyCompositionSources(view, parsed);

  const existing = view.issueCompositions.get(parsed.compositionId);
  if (hasCompositionIdempotencyConflict(view, parsed, existing)) {
    throw new Error('COMPOSITION_IDEMPOTENCY_RECORD_CONFLICT');
  }
  if (existing) {
    return validateExistingCompositionUpdate(existing, parsed, v2);
  }
  return { action: 'upsert', record: parsed };
}

function assertValidPublicationTemplateSource(
  files: ReadonlyMap<string, UploadedFileRecord>,
  parsed: VersionedIssuePlan,
): void {
  const template = parsed.publicationTemplate;
  if (!template) return;
  const file = files.get(template.layoutFileId);
  const isValidSource =
    matchesProjectFile(file, parsed.projectId, template.layoutSha256, 'idml') &&
    !file!.isSampleData &&
    file!.status === 'parsed';
  if (!isValidSource) {
    throw new Error('PROFILE_SOURCE_UNAVAILABLE');
  }
}

function assertValidPlanVersion(
  existing: VersionedIssuePlan | undefined,
  parsed: VersionedIssuePlan,
): void {
  if (existing && parsed.version !== existing.version + 1) {
    throw new Error('SAYI_PLANI_SURUM_ARTISI_GECERSIZ');
  }
  if (!existing && parsed.version !== 1) {
    throw new Error('SAYI_PLANI_ILK_SURUMU_GECERSIZ');
  }
}

function assertValidPlanSectionReferences(parsed: VersionedIssuePlan): void {
  const sectionIds = new Set((parsed.sectionConstraints ?? []).map((section) => section.sectionId));
  for (const item of parsed.articles) {
    if (item.sectionId !== undefined && !sectionIds.has(item.sectionId)) {
      throw new Error(`SAYI_PLANI_BOLUM_KIMLIGI_BULUNAMADI:${item.sectionId}`);
    }
  }
}

function parseAndVerifyTransitionAudit(
  parsed: VersionedIssuePlan,
  transitionRecord: IssuePlanTransitionAuditRecord | undefined,
): IssuePlanTransitionAuditRecord | undefined {
  if (!transitionRecord) return undefined;
  const parsedTransition = IssuePlanTransitionAuditRecordSchema.parse(transitionRecord);
  const matchesPlan =
    parsedTransition.planId === parsed.planId &&
    parsedTransition.projectId === parsed.projectId &&
    parsedTransition.nextVersion === parsed.version;
  if (!matchesPlan) {
    throw new Error('SAYI_PLANI_GECIS_KAYDI_KIMLIK_UYUSMAZLIGI');
  }
  return parsedTransition;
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
  if (existing && JSON.stringify(existing.publicationTemplate) !== JSON.stringify(parsed.publicationTemplate)) {
    throw new Error('PROFILE_TEMPLATE_IMMUTABLE');
  }
  assertValidPublicationTemplateSource(view.files, parsed);
  assertValidPlanVersion(existing, parsed);
  assertValidPlanSectionReferences(parsed);
  const parsedTransition = parseAndVerifyTransitionAudit(parsed, transitionRecord);
  return { plan: parsed, transition: parsedTransition };
}
