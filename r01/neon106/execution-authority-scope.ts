import crypto from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { types as nodeTypes } from 'node:util';
import { z } from 'zod';
import { CanonicalizationError, canonicalizeUtf8NfcJson } from '../../packages/contracts/src/r14/canonical-json.ts';
import { EditOperationSchema, validateStoryTarget } from '../../packages/contracts/src/r14/edit-operations.ts';
import { isIssueCompositionRecordComplete, type IssueCompositionRecordV2 } from '../../packages/contracts/src/r14/issue-composition.ts';
import { productionOperationId, TrackingConsent } from '../../packages/native-bridge/src/controlled-fit.ts';
import { validateOverflowLayoutBinding } from '../../packages/idml-core/src/composer/multi-frame.ts';
import { nativeImageSelection } from '../../src/server/native-image-selection.ts';
import { sha256Utf8NfcJson } from '../../src/server/approval-claim-journal.ts';
import { buildApprovalScope, resolveNativePublishingScope } from '../approval-scope.ts';
import { getOperationContext, type ServerRouteContext } from '../server-context.ts';

// The HTTP request names application objects only. All hashes, paths, actor
// identities and native approval material are resolved by the server.
export const nativeImageConsent = z.strictObject({
  localUseConfirmed: z.literal(true),
  items: z
    .array(
      z.strictObject({
        frameRef: z.string().regex(/^[a-f0-9]{64}$/),
        sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
        fit: z.enum(['contain', 'cover']),
      }),
    )
    .min(1)
    .max(100),
});

export const executionDescriptorSchema = z.strictObject({
  imageConsent: nativeImageConsent.optional(),
  trackingConsent: TrackingConsent.optional(),
  compositionId: z.string().min(1).max(200),
  fileId: z.string().min(1).max(200),
  planId: z.string().min(1).max(200),
  expectedVersion: z.number().int().positive(),
  operation: EditOperationSchema,
  // Preserve the producer's JSON bytes because its digest uses JSON.stringify.
  overflowLayoutJson: z.string().max(800_000).optional(),
});

export const editorNativeSelection = z.strictObject({
  imageConsent: nativeImageConsent.optional(),
  trackingConsent: TrackingConsent.optional(),
  compositionId: z.string().min(1).max(200),
  planId: z.string().min(1).max(200),
  expectedVersion: z.number().int().positive(),
  derivativeSha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export function executionWorkspaceIdentity(executionAuthorityRoot: string): string {
  const root = realpathSync(executionAuthorityRoot);
  const stat = statSync(root, { bigint: true });
  return crypto.createHash('sha256').update(JSON.stringify([root, String(stat.dev), String(stat.ino)])).digest('hex');
}

function canonicalizeOrInvalidScope(value: unknown): string {
  try {
    return canonicalizeUtf8NfcJson(value, { isProxy: nodeTypes.isProxy });
  } catch (error) {
    if (error instanceof CanonicalizationError) {
      throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
    }
    throw error;
  }
}

function deriveProductionRunId(parsed: z.infer<typeof executionDescriptorSchema>): string {
  try {
    return (
      'r59-' +
      sha256Utf8NfcJson([
        parsed.compositionId,
        parsed.operation.sourceArticleId ?? null,
        parsed.operation.target.storyId ?? null,
      ])
    );
  } catch (error) {
    if (error instanceof CanonicalizationError) {
      throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
    }
    throw error;
  }
}

function hasLockedPlanLayout(plan: NonNullable<ReturnType<ServerRouteContext['repository']['getIssuePlan']>>): boolean {
  if (plan.compositionProfileRef) return true;
  return plan.articles.some(
    (item) =>
      item.locked ||
      Boolean(plan.sectionConstraints?.some((section) => section.sectionId === item.sectionId && section.locked)),
  );
}

function isOverflowBindingMatching(
  validated: ReturnType<typeof validateOverflowLayoutBinding>,
  binding: NonNullable<IssueCompositionRecordV2['producerBinding']>,
): boolean {
  const expectedFrames = canonicalizeUtf8NfcJson(binding.orderedFrameIds, { isProxy: nodeTypes.isProxy });
  const actualFrames = canonicalizeUtf8NfcJson(validated.binding.orderedFrameIds, { isProxy: nodeTypes.isProxy });
  if (actualFrames !== expectedFrames) return false;
  if (validated.binding.typographyHash !== binding.typographyHash) return false;
  return (
    validated.layout.totalPagesUsed === binding.totalPagesUsed &&
    validated.layout.totalFramesUsed === binding.totalFramesUsed
  );
}

function resolveOverflowLayout(
  native: Awaited<ReturnType<typeof resolveNativePublishingScope>>,
  descriptor: z.infer<typeof executionDescriptorSchema>,
): ReturnType<typeof validateOverflowLayoutBinding>['layout'] | undefined {
  if (native.nativeProducer !== 'overflow-safe-v1') {
    if (descriptor.overflowLayoutJson !== undefined) {
      throw new Error('EXECUTION_AUTHORITY_UNEXPECTED_OVERFLOW_LAYOUT');
    }
    return undefined;
  }
  const binding = native.nativeComposition.producerBinding;
  const json = descriptor.overflowLayoutJson;
  if (!binding || !json) {
    throw new Error('EXECUTION_AUTHORITY_OVERFLOW_LAYOUT_MISMATCH');
  }
  if (crypto.createHash('sha256').update(json, 'utf8').digest('hex') !== binding.overflowLayoutSha256) {
    throw new Error('EXECUTION_AUTHORITY_OVERFLOW_LAYOUT_MISMATCH');
  }
  const validated = validateOverflowLayoutBinding(JSON.parse(json), {
    expectedStoryId: native.nativeStoryId,
    expectedSourceTextHash: binding.sourceTextHash,
    expectedPlanRevision: descriptor.expectedVersion,
    expectedSourceDocumentSha256: native.nativeComposition.idmlSourceSha256,
    expectedFrameAssignmentsHash: binding.frameAssignmentsHash,
  });
  if (!isOverflowBindingMatching(validated, binding)) {
    throw new Error('EXECUTION_AUTHORITY_OVERFLOW_BINDING_MISMATCH');
  }
  return validated.layout;
}

function isExecutionSourceConsistent(
  file: ReturnType<ServerRouteContext['repository']['getFile']>,
  native: Awaited<ReturnType<typeof resolveNativePublishingScope>>,
  descriptor: z.infer<typeof executionDescriptorSchema>,
  storyId: string,
): file is NonNullable<ReturnType<ServerRouteContext['repository']['getFile']>> {
  if (!file || file.kind !== 'idml') return false;
  const comp = native.nativeComposition;
  if (comp.idmlSourceFileId !== file.fileId || comp.projectId !== file.projectId) return false;
  if (comp.planId !== descriptor.planId || comp.planVersion !== descriptor.expectedVersion) return false;
  return native.nativeStoryId === storyId;
}

function assertTrackingAndOperationId(params: {
  imagePlan: NonNullable<ReturnType<ServerRouteContext['repository']['getIssuePlan']>>;
  descriptor: z.infer<typeof executionDescriptorSchema>;
  nativeComposedIdmlSha256: string;
  operationId: string;
  issueImages: Awaited<ReturnType<typeof nativeImageSelection>> | undefined;
}): void {
  const { imagePlan, descriptor, nativeComposedIdmlSha256, operationId, issueImages } = params;
  if (descriptor.trackingConsent && hasLockedPlanLayout(imagePlan)) {
    throw new Error('FIT_LOCKED_LAYOUT');
  }
  const hasFitModifiers = Boolean(issueImages) || Boolean(descriptor.trackingConsent);
  const needsOperationIdCheck = hasFitModifiers || operationId.startsWith('fit-');
  if (!needsOperationIdCheck) return;
  if (productionOperationId(nativeComposedIdmlSha256, issueImages, descriptor.trackingConsent) !== operationId) {
    throw new Error('EXECUTION_AUTHORITY_IMAGE_SELECTION_CHANGED');
  }
}

async function resolveImageAndTrackingConsent(
  ctx: Pick<ServerRouteContext, 'repository' | 'artifactStore'>,
  descriptor: z.infer<typeof executionDescriptorSchema>,
  native: Awaited<ReturnType<typeof resolveNativePublishingScope>>,
  operationId: string,
) {
  const imagePlan = ctx.repository.getIssuePlan(descriptor.planId);
  if (!imagePlan || Boolean(imagePlan.plannedImages?.length) !== Boolean(descriptor.imageConsent)) {
    throw new Error('EXECUTION_AUTHORITY_IMAGE_SELECTION_REQUIRED');
  }
  const issueImages = descriptor.imageConsent
    ? await nativeImageSelection(
        ctx.repository,
        imagePlan,
        native.nativeComposition.idmlSourceFileId,
        await ctx.artifactStore.read(native.nativeComposition.derivativeArtifactId!),
        descriptor.imageConsent.items,
      )
    : undefined;
  assertTrackingAndOperationId({
    imagePlan,
    descriptor,
    nativeComposedIdmlSha256: native.nativeComposedIdmlSha256,
    operationId,
    issueImages,
  });
  return issueImages;
}

async function resolveUniqueSourceArtifact(
  artifactStore: ServerRouteContext['artifactStore'],
  file: NonNullable<ReturnType<ServerRouteContext['repository']['getFile']>>,
) {
  const matches = (await artifactStore.list()).filter(
    (a) => a.kind === 'source' && a.projectId === file.projectId && a.sha256 === file.sha256,
  );
  if (matches.length !== 1) throw new Error('EXECUTION_AUTHORITY_SOURCE_AMBIGUOUS');
  return matches[0]!;
}

function buildCanonicalApprovalScope(params: {
  ctx: ServerRouteContext;
  fileId: string;
  descriptor: z.infer<typeof executionDescriptorSchema>;
  operation: ReturnType<typeof EditOperationSchema.parse>;
  sourceArtifactId: string;
  native: Awaited<ReturnType<typeof resolveNativePublishingScope>>;
}) {
  const { ctx, fileId, descriptor, operation, sourceArtifactId, native } = params;
  try {
    const built = buildApprovalScope(
      ctx,
      fileId,
      descriptor.planId,
      descriptor.expectedVersion,
      operation,
      { sourceArtifactId },
      true,
      native,
    );
    canonicalizeUtf8NfcJson(built.scope, { isProxy: nodeTypes.isProxy });
    return built;
  } catch (error) {
    if (error instanceof CanonicalizationError) throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
    throw error;
  }
}

export async function resolveExecutionDescriptor(ctx: ServerRouteContext, value: unknown) {
  const { repository, artifactStore } = ctx;
  canonicalizeOrInvalidScope(value);
  const descriptor = executionDescriptorSchema.parse(value);
  // The server derives the stable production identity; callers cannot mint
  // another run for the same composition, source article and target story.
  const productionRunId = deriveProductionRunId(descriptor);
  const operation = { ...descriptor.operation, requiresApproval: true };
  if (operation.operation !== 'replace_story_content' || !operation.target.storyId) {
    throw new Error('EXECUTION_AUTHORITY_UNSUPPORTED_OPERATION');
  }
  const native = await resolveNativePublishingScope(ctx, descriptor.compositionId, operation, productionRunId);
  const issueImages = await resolveImageAndTrackingConsent(ctx, descriptor, native, operation.operationId);
  const overflowLayout = resolveOverflowLayout(native, descriptor);
  const file = repository.getFile(descriptor.fileId);
  if (!isExecutionSourceConsistent(file, native, descriptor, operation.target.storyId)) {
    throw new Error('EXECUTION_AUTHORITY_SOURCE_MISMATCH');
  }
  const sourceArtifact = await resolveUniqueSourceArtifact(artifactStore, file);
  const built = buildCanonicalApprovalScope({
    ctx,
    fileId: file.fileId,
    descriptor,
    operation,
    sourceArtifactId: sourceArtifact.artifactId,
    native,
  });

  const archetypes = repository.getProjectArchetypes(file.projectId);
  const semanticContext = getOperationContext(
    built.report,
    file.sha256,
    new Set(archetypes.map((a) => a.archetypeId)),
    new Set(),
  );
  validateStoryTarget({ ...operation, requiresApproval: false }, semanticContext);
  // Persist only JSON data; the same projection is recomputed before dispatch.
  return {
    descriptor,
    productionRunId,
    scope: built.scope,
    operation,
    native,
    semanticContext,
    sourceArtifact,
    overflowLayout,
    issueImages,
  };
}

export type ResolvedExecutionDescriptor = Awaited<ReturnType<typeof resolveExecutionDescriptor>>;

export function executionProjection(executionAuthorityRoot: string, resolved: ResolvedExecutionDescriptor) {
  return {
    productionRunId: resolved.productionRunId,
    workspaceIdentity: executionWorkspaceIdentity(executionAuthorityRoot),
    descriptor: resolved.descriptor,
    approvalScope: resolved.scope,
  };
}

export type ExecutionProjection = ReturnType<typeof executionProjection>;

function isEditorSelectionRecordValid(
  approvalHmacKey: string | undefined,
  record: ReturnType<ServerRouteContext['repository']['getIssueComposition']>,
  value: z.infer<typeof editorNativeSelection>,
): record is IssueCompositionRecordV2 {
  if (!approvalHmacKey || !isIssueCompositionRecordComplete(record)) return false;
  if (record.planId !== value.planId || record.planVersion !== value.expectedVersion) return false;
  return record.derivativeSha256 === value.derivativeSha256;
}

function isEditorSourceReportValid(
  file: NonNullable<ReturnType<ServerRouteContext['repository']['getFile']>>,
  report: NonNullable<ReturnType<ServerRouteContext['repository']['getIdmlReport']>>,
  record: IssueCompositionRecordV2,
): boolean {
  if (report.status !== 'parsed') return false;
  return file.sha256 === record.idmlSourceSha256 && report.sha256 === file.sha256;
}

function isEditorScopeConsistent(ctx: {
  plan: NonNullable<ReturnType<ServerRouteContext['repository']['getIssuePlan']>>;
  file: NonNullable<ReturnType<ServerRouteContext['repository']['getFile']>>;
  report: NonNullable<ReturnType<ServerRouteContext['repository']['getIdmlReport']>>;
  record: IssueCompositionRecordV2;
  hasImageConsent: boolean;
}): boolean {
  const { plan, file, report, record, hasImageConsent } = ctx;
  if (plan.isSampleData || file.isSampleData) return false;
  if (file.projectId !== plan.projectId || plan.projectId !== record.projectId) return false;
  if (plan.version !== record.planVersion || plan.articles.length !== record.articles.length) return false;
  if (Boolean(plan.plannedImages?.length) !== hasImageConsent) return false;
  return isEditorSourceReportValid(file, report, record);
}

function resolveValidatedEditorEntities(
  repository: ServerRouteContext['repository'],
  record: IssueCompositionRecordV2,
  hasImageConsent: boolean,
) {
  const plan = repository.getIssuePlan(record.planId);
  const file = repository.getFile(record.idmlSourceFileId);
  const report = repository.getIdmlReport(record.idmlSourceFileId);
  const first = record.articles[0];
  if (!first || !plan) {
    throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
  }
  if (!file || !report) {
    throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
  }
  if (!isEditorScopeConsistent({ plan, file, report, record, hasImageConsent })) {
    throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
  }
  return { plan, file, report, first };
}

async function loadEditorOverflowLayoutJson(
  artifactStore: ServerRouteContext['artifactStore'],
  record: IssueCompositionRecordV2,
): Promise<string | undefined> {
  if (record.producer !== 'overflow-safe-v1') return undefined;
  const qc = JSON.parse((await artifactStore.read(record.qcArtifactId!)).toString('utf8'));
  return z.string().min(1).max(800000).parse(qc.overflowLayoutJson);
}

export async function editorNativeScope(
  ctx: ServerRouteContext,
  value: z.infer<typeof editorNativeSelection>,
): Promise<ExecutionProjection> {
  const { repository, artifactStore, issueCompositionService, approvalHmacKey, executionAuthorityRoot, ensureSourceArtifactForFile } = ctx;
  const record = repository.getIssueComposition(value.compositionId);
  if (!isEditorSelectionRecordValid(approvalHmacKey, record, value)) {
    throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
  }
  const { plan, file, report, first } = resolveValidatedEditorEntities(repository, record, Boolean(value.imageConsent));
  await issueCompositionService.verifyCompletedRecord(record);

  const overflowLayoutJson = await loadEditorOverflowLayoutJson(artifactStore, record);
  const approvedImages = value.imageConsent
    ? await nativeImageSelection(
        repository,
        plan,
        file.fileId,
        await artifactStore.read(record.derivativeArtifactId!),
        value.imageConsent.items,
      )
    : undefined;
  await ensureSourceArtifactForFile(file);
  const resolved = await resolveExecutionDescriptor(ctx, {
    compositionId: record.compositionId,
    fileId: file.fileId,
    planId: plan.planId,
    expectedVersion: plan.version,
    ...(overflowLayoutJson ? { overflowLayoutJson } : {}),
    ...(value.imageConsent ? { imageConsent: value.imageConsent } : {}),
    ...(value.trackingConsent ? { trackingConsent: value.trackingConsent } : {}),
    operation: {
      schemaVersion: '1.0.0',
      operationId: productionOperationId(value.derivativeSha256, approvedImages, value.trackingConsent),
      documentFingerprint: report.documentFingerprint,
      operation: 'replace_story_content',
      target: { storyId: first.targetStoryId },
      sourceArticleId: first.articleId,
      bindingState: 'confirmed',
      preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: file.sha256 }],
      preserve: [],
      requiresApproval: true,
    },
  });
  return executionProjection(executionAuthorityRoot, resolved);
}
