import { z } from 'zod';
import { SCHEMA_VERSION } from './common.ts';
import { CompositionJobMetadataSchema } from './composition.ts';
import { IdmlStoryRecordSchema } from './idml.ts';
import { VersionedIssuePlanSchema } from './issue-plan.ts';

// ---------------------------------------------------------------------------
// 5. STRUCTURED EDIT OPERATION & SEMANTIC VALIDATOR (Section 6.4 & 6.5)
// ---------------------------------------------------------------------------

export const EditOperationSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  operationId: z.string().min(1),
  documentFingerprint: z.string().min(1),
  operation: z.enum([
    'replace_story_content',
    'assign_article_to_layout',
    'replace_linked_asset',
    'inspect_story_frames',
  ]),
  target: z.object({
    storyId: z.string().optional(),
    pageId: z.string().optional(),
    frameId: z.string().optional(),
    archetypeId: z.string().optional(),
  }),
  sourceArticleId: z.string().optional(),
  bindingState: z.enum(['inferred', 'confirmed']).optional(),
  preconditions: z.array(
    z.object({
      field: z.string().min(1),
      operator: z.enum(['equals', 'exists', 'unchanged-hash']),
      value: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    })
  ),
  preserve: z.array(z.string()),
  requiresApproval: z.boolean(),
});

export type EditOperation = z.infer<typeof EditOperationSchema>;

export interface SemanticDocumentContext {
  fingerprint: string;
  /** Current source bytes SHA-256, when available from the trusted repository. */
  sourceSha256?: string;
  /**
   * Values resolved by the server from the exact inspected source. Field names are still
   * checked against the closed allowlist below; this is not an arbitrary property-path API.
   */
  resolvedFieldSnapshot?: ReadonlyMap<string, string | number | boolean | null>;
  activeStoryIds: ReadonlySet<string>;
  orphanStoryIds: ReadonlySet<string>;
  masterOnlyStoryIds?: ReadonlySet<string>;
  hiddenStoryIds?: ReadonlySet<string>;
  unsupportedStoryIds?: ReadonlySet<string>;
  knownFrameIds: ReadonlySet<string>;
  knownArchetypeIds: ReadonlySet<string>;
  approvedOperationIds: ReadonlySet<string>;
}

type ResolvedFieldValue = string | number | boolean | null;
type OperationPrecondition = EditOperation['preconditions'][number];
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function resolveAllowedFieldKind(field: string): 'string' | 'boolean' | 'nullable-string' | 'sha256' | null {
  if (field === 'document.fingerprint') return 'string';
  if (field === 'document.sha256') return 'sha256';
  const match = /^(story|frame):([A-Za-z0-9][A-Za-z0-9._-]*)\.([A-Za-z][A-Za-z0-9]*)$/.exec(field);
  if (!match) return null;
  const [, kind, id, property] = match;
  if (['__proto__', 'constructor', 'prototype'].includes(id)) return null;
  if (kind === 'story' && property === 'active') return 'boolean';
  if (kind === 'story' && (property === 'storyContext' || property === 'editSafety')) return 'string';
  if (kind === 'frame' && property === 'parentStoryId') return 'nullable-string';
  if (kind === 'frame' && property === 'boundsHash') return 'sha256';
  return null;
}

function isValueOfKind(value: ResolvedFieldValue, kind: ReturnType<typeof resolveAllowedFieldKind>): boolean {
  switch (kind) {
    case 'string':
      return typeof value === 'string';
    case 'sha256':
      return typeof value === 'string' && SHA256_PATTERN.test(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'nullable-string':
      return value === null || typeof value === 'string';
    default:
      return false;
  }
}

function assertPreconditionShape(condition: OperationPrecondition): void {
  if (condition.operator === 'exists' && condition.value !== undefined) {
    throw new Error(`ES_ON_KOSUL_SEMASI: exists işleci value kabul etmez (${condition.field}).`);
  }
  if (condition.operator !== 'exists' && condition.value === undefined) {
    throw new Error(`ES_ON_KOSUL_SEMASI: ${condition.operator} işleci için value gereklidir (${condition.field}).`);
  }
  if (condition.operator === 'unchanged-hash' &&
      (typeof condition.value !== 'string' || !SHA256_PATTERN.test(condition.value))) {
    throw new Error(`ES_ON_KOSUL_SEMASI: unchanged-hash için küçük harfli SHA-256 gerekir (${condition.field}).`);
  }
}

/** Evaluate preconditions against one server-resolved pre-operation snapshot. */
export function evaluateOperationPreconditions(
  op: EditOperation,
  resolvedFieldSnapshot: ReadonlyMap<string, ResolvedFieldValue>
): { valid: true; checked: number } {
  const byField = new Map<string, OperationPrecondition[]>();
  for (const condition of op.preconditions) {
    assertPreconditionShape(condition);
    const kind = resolveAllowedFieldKind(condition.field);
    if (!kind) {
      throw new Error(`ES_ON_KOSUL_ALANI_DESTEKLENMIYOR: Alan izinli alanlar listesinde yok (${condition.field}).`);
    }
    if (condition.operator === 'unchanged-hash' && kind !== 'sha256') {
      throw new Error(`ES_ON_KOSUL_ALANI_DESTEKLENMIYOR: unchanged-hash yalnızca hash alanlarında kullanılabilir (${condition.field}).`);
    }
    const fieldConditions = byField.get(condition.field) ?? [];
    fieldConditions.push(condition);
    byField.set(condition.field, fieldConditions);
  }

  for (const [field, conditions] of byField) {
    const values = conditions.filter((condition) => condition.operator === 'equals');
    const hashes = conditions.filter((condition) => condition.operator === 'unchanged-hash');
    const distinctValues = new Set(values.map((condition) => JSON.stringify(condition.value)));
    const distinctHashes = new Set(hashes.map((condition) => condition.value));
    if (distinctValues.size > 1 || distinctHashes.size > 1) {
      throw new Error(`ES_ON_KOSUL_CELISKISI: Aynı alan için birbiriyle çelişen koşullar var (${field}).`);
    }
    if (values.length > 0 && hashes.length > 0 && values[0]!.value !== hashes[0]!.value) {
      throw new Error(`ES_ON_KOSUL_CELISKISI: equals ve unchanged-hash aynı değer için çelişiyor (${field}).`);
    }

    if (!resolvedFieldSnapshot.has(field)) {
      throw new Error(`ES_ON_KOSUL_ALANI_YOK: Alan geçerli kaynak anlık görüntüsünde çözümlenemedi (${field}).`);
    }
    const actual = resolvedFieldSnapshot.get(field)!;
    const kind = resolveAllowedFieldKind(field);
    if (!isValueOfKind(actual, kind)) {
      throw new Error(`ES_ON_KOSUL_TIP_UYUSMAZ: Alanın çözümlenen değeri beklenen türde değil (${field}).`);
    }
    for (const condition of conditions) {
      if (condition.operator === 'exists') continue;
      if (condition.operator === 'equals') {
        if (!isValueOfKind(condition.value as ResolvedFieldValue, kind)) {
          throw new Error(`ES_ON_KOSUL_TIP_UYUSMAZ: Beklenen değer alan türüyle uyuşmuyor (${field}).`);
        }
        if (!Object.is(actual, condition.value)) {
          throw new Error(`ES_ON_KOSUL_UYUSMAZ: Alan beklenen değerle eşleşmiyor (${field}).`);
        }
      } else if (actual !== condition.value) {
        throw new Error(`ES_ON_KOSUL_HASH_UYUSMAZ: Alanın SHA-256 parmak izi değişmiş (${field}).`);
      }
    }
  }
  return { valid: true, checked: op.preconditions.length };
}

function assertSupportedPreserveField(field: string): void {
  if (resolveAllowedFieldKind(field) !== null && field.startsWith('frame:') &&
      (field.endsWith('.parentStoryId') || field.endsWith('.boundsHash'))) return;
  throw new Error(`KORUMA_KOSULU_DESTEKLENMIYOR: Bu koruma alanı desteklenmiyor (${field}).`);
}

/** Compare explicitly allowlisted values captured before and after a derivative operation. */
export function validatePreserveConstraints(
  preserve: readonly string[],
  before: ReadonlyMap<string, ResolvedFieldValue>,
  after?: ReadonlyMap<string, ResolvedFieldValue>
): { valid: true; status: 'pending' | 'verified' } {
  for (const field of preserve) {
    assertSupportedPreserveField(field);
    if (!before.has(field)) {
      throw new Error(`KORUMA_KOSULU_DOGRULANAMADI: Ön işlem değerini kaynak anlık görüntüsünden alamadım (${field}).`);
    }
    const kind = resolveAllowedFieldKind(field);
    if (!isValueOfKind(before.get(field)!, kind)) {
      throw new Error(`KORUMA_KOSULU_DOGRULANAMADI: Ön işlem değeri alan türüyle uyuşmuyor (${field}).`);
    }
    if (!after) continue;
    if (!after.has(field)) {
      throw new Error(`KORUMA_KOSULU_DOGRULANAMADI: Son işlem değerini türev anlık görüntüsünden alamadım (${field}).`);
    }
    if (!isValueOfKind(after.get(field)!, kind)) {
      throw new Error(`KORUMA_KOSULU_DOGRULANAMADI: Son işlem değeri alan türüyle uyuşmuyor (${field}).`);
    }
    if (!Object.is(before.get(field), after.get(field))) {
      throw new Error(`KORUMA_KOSULU_IHLALI: Korunması gereken değer değişti (${field}).`);
    }
  }
  return { valid: true, status: after ? 'verified' : 'pending' };
}

export function validateStoryTarget(
  op: EditOperation,
  document: SemanticDocumentContext
): { valid: true; preservationStatus: 'not-required' | 'pending' | 'verified' } {
  // 1. Zod schema check
  EditOperationSchema.parse(op);

  // 2. Document fingerprint check
  if (op.documentFingerprint !== document.fingerprint) {
    throw new Error(
      `BELGE_PARMAK_IZI_UYUSMAZLIGI: Kaynak belge bu öneriden sonra değişti (beklenen: ${op.documentFingerprint}, mevcut: ${document.fingerprint}).`
    );
  }

  const resolvedFields = document.resolvedFieldSnapshot ?? new Map<string, ResolvedFieldValue>();
  evaluateOperationPreconditions(op, resolvedFields);
  // This is pre-operation validation. Only a separate post-operation comparison may
  // report preservation as verified.
  const preservation = validatePreserveConstraints(op.preserve, resolvedFields);

  // 3. Active Story check (guarding against modifying orphan stories like Self="uc29" or master-only stories)
  if (op.operation === 'replace_story_content' || op.operation === 'assign_article_to_layout') {
    if (!op.target.storyId) {
      throw new Error(`HEDEF_OYKU_EKSIK: ${op.operation} işlemi için geçerli bir storyId gereklidir.`);
    }
    if (document.masterOnlyStoryIds?.has(op.target.storyId)) {
      throw new Error(
        `MASTER_SPREAD_OYKUSU_HEDEFLENDI: Hedeflenen öykü (${op.target.storyId}) yalnızca kalıp sayfada (MasterSpread) yer alıyor; belge makalesi olarak değiştirilemez.`
      );
    }
    if (document.hiddenStoryIds?.has(op.target.storyId)) {
      throw new Error(`GIZLI_OYKU_HEDEFLENDI: Hedeflenen öykü (${op.target.storyId}) yalnızca gizli çerçevelerde referans alınıyor.`);
    }
    if (document.orphanStoryIds.has(op.target.storyId)) {
      throw new Error(
        `YETIM_OYKU_HEDEFLENDI: Hedeflenen öykü (${op.target.storyId}) belge yayılımında hiçbir TextFrame tarafından referans alınmıyor (yetim öykü).`
      );
    }
    if (!document.activeStoryIds.has(op.target.storyId)) {
      throw new Error(
        `AKTIF_OLMAYAN_OYKU: Hedeflenen öykü (${op.target.storyId}) bu belgede aktif değil.`
      );
    }
    if (document.unsupportedStoryIds?.has(op.target.storyId)) {
      throw new Error(
        `DESTEKLENMEYEN_YAPI_KORUMASI: Hedeflenen öykü (${op.target.storyId}) desteklenmeyen veya bozuk zincir yapıları içerdiği için güvenli düzenlenebilir (safe-editable) değil.`
      );
    }
    if (op.bindingState !== 'confirmed') {
      throw new Error(
        'DOGRULANMAMIS_BAGLANTI: Yıkıcı/değiştirici öykü işlemleri için onaylanmış (confirmed) bağlantı zorunludur.'
      );
    }
    if (op.target.frameId) {
      const frameBindingField = `frame:${op.target.frameId}.parentStoryId`;
      if (!document.knownFrameIds.has(op.target.frameId) ||
          !resolvedFields.has(frameBindingField) ||
          resolvedFields.get(frameBindingField) !== op.target.storyId) {
        throw new Error(`HEDEF_CERCEVE_OYKU_ESLESMIYOR: Hedef çerçeve öykü bağlantısıyla uyuşmuyor (${op.target.frameId}).`);
      }
    }
  }

  if (op.operation === 'replace_linked_asset' &&
      (!op.target.frameId || !document.knownFrameIds.has(op.target.frameId))) {
    throw new Error(`HEDEF_CERCEVE_GECERSIZ: replace_linked_asset işlemi için bilinen bir frameId gereklidir.`);
  }

  // 4. Archetype validation
  if (op.operation === 'assign_article_to_layout') {
    if (!op.target.archetypeId || !document.knownArchetypeIds.has(op.target.archetypeId)) {
      throw new Error(
        `BILINMEYEN_ARKETIP: Hedeflenen mizanpaj arketipi (${op.target.archetypeId ?? 'boş'}) kayıtlı değil.`
      );
    }
  }

  // 5. Server-side approval verification
  if (op.requiresApproval && !document.approvedOperationIds.has(op.operationId)) {
    throw new Error(
      `ONAY_GEREKLI: İşlem (${op.operationId}) sunucu tarafında imzalı/kayıtlı kullanıcı onayı gerektiriyor.`
    );
  }

  return {
    valid: true,
    preservationStatus: op.preserve.length === 0 ? 'not-required' : preservation.status,
  };
}

// ---------------------------------------------------------------------------
// 6. RENDERER ADAPTER CONTRACTS (Section 4)
// ---------------------------------------------------------------------------

export type RenderStatus =
  | 'not-configured'
  | 'queued'
  | 'running'
  | 'structurally-validated'
  | 'visually-verified'
  | 'failed';

export interface RenderJobRequest {
  projectId: string;
  issuePlanId: string;
  designProfileVersion: string;
  approvedOperations: ReadonlyArray<EditOperation>;
  outputDirectoryId: string;
}

export interface RenderArtifact {
  kind: 'idml' | 'indd' | 'pdf-proof' | 'png-proof' | 'report';
  fileId: string;
  sha256: string;
  validationStatus: 'unverified' | 'structural' | 'native-app-verified';
}

export interface RendererAdapter {
  id: string;
  label: string;
  capabilities(): Promise<ReadonlyArray<string>>;
  render(request: RenderJobRequest): Promise<{
    jobId: string;
    status: RenderStatus;
    artifacts: ReadonlyArray<RenderArtifact>;
    warnings: ReadonlyArray<string>;
  }>;
}

// ---------------------------------------------------------------------------
// 6.1 DURABLE LOCAL JOB AND ARTIFACT RECORDS (G0-STATE)
// ---------------------------------------------------------------------------

export const NativeJobStateSchema = z.enum([
  'queued', 'running', 'succeeded', 'failed', 'unknown-outcome', 'reconciliation-required',
]);
export type NativeJobState = z.infer<typeof NativeJobStateSchema>;

export const NativeHostChannelSessionSchema = z.object({
  sessionId: z.string().regex(/^[a-f0-9]{32}$/),
  requestId: z.string().min(1).max(128),
  credentialDigest: z.string().regex(/^[a-f0-9]{64}$/),
  nonceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  targetScopeDigest: z.string().regex(/^[a-f0-9]{64}$/),
  activationScopeDigest: z.string().regex(/^[a-f0-9]{64}$/),
  expectedHostVersion: z.string().min(1).max(32).regex(/^\d+\.\d+(?:\.\d+){0,2}$/),
  expectedUxpVersion: z.string().min(1).max(32).regex(/^\d+\.\d+(?:\.\d+){0,2}$/),
  pluginSha256: z.string().regex(/^[a-f0-9]{64}$/),
  phase: z.enum(['pairing-active', 'request-dispatched', 'response-received', 'revoked', 'expired', 'refused', 'unknown-outcome', 'reconciliation-required']),
  issuedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  responseDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict().superRefine((session, ctx) => {
  if (Date.parse(session.expiresAt) <= Date.parse(session.issuedAt)) {
    ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'Channel session expiry must follow issue time.' });
  }
  if (Date.parse(session.expiresAt) - Date.parse(session.issuedAt) > 60_000) {
    ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'Channel session lifetime exceeds the one-minute bound.' });
  }
});
export type NativeHostChannelSession = z.infer<typeof NativeHostChannelSessionSchema>;

const LineageIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/);
const LineageSha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const LineagePathSchema = z.string().min(1).max(4096).refine((value) => value.startsWith('/') && !value.includes('\0'), 'Path must be an absolute local path.');
const LineageFileIdentitySchema = z.object({
  device: z.number().int().safe().nonnegative(),
  inode: z.number().int().safe().positive(),
  linkCount: z.literal(1),
}).strict();

/** Exact scope approved for a future IDML import / new INDD derivative operation. */
export const IdmlInddLineageScopeSchema = z.object({
  projectId: LineageIdSchema,
  sourceArtifactId: LineageIdSchema,
  sourceSha256: LineageSha256Schema,
  sourceSizeBytes: z.number().int().safe().nonnegative().max(512 * 1024 * 1024),
  sourcePath: LineagePathSchema,
  sourceDevice: z.number().int().safe().nonnegative(),
  sourceInode: z.number().int().safe().positive(),
  derivativeArtifactId: LineageIdSchema,
  derivativeSha256: LineageSha256Schema,
  derivativeSizeBytes: z.number().int().safe().nonnegative().max(512 * 1024 * 1024),
  materializationId: z.string().regex(/^mat_[a-f0-9-]{36}$/),
  materializedPath: LineagePathSchema,
  materializedDevice: z.number().int().safe().nonnegative(),
  materializedInode: z.number().int().safe().positive(),
  issuePlanId: LineageIdSchema,
  issuePlanVersion: z.number().int().positive().max(1_000_000),
  issuePlanDigest: LineageSha256Schema,
  operationDigest: LineageSha256Schema,
  outputArtifactId: LineageIdSchema,
  outputRoot: LineagePathSchema,
  outputPath: LineagePathSchema,
}).strict();
export type IdmlInddLineageScope = z.infer<typeof IdmlInddLineageScopeSchema>;

export const IdmlInddLineageFileSnapshotSchema = z.object({
  path: LineagePathSchema,
  sha256: LineageSha256Schema,
  sizeBytes: z.number().int().safe().nonnegative().max(512 * 1024 * 1024),
  device: LineageFileIdentitySchema.shape.device,
  inode: LineageFileIdentitySchema.shape.inode,
  linkCount: z.literal(1),
  capturedAt: z.string().datetime(),
}).strict();

export const IdmlInddLineageApprovalScopeSchema = z.object({
  projectId: LineageIdSchema,
  documentId: LineageIdSchema,
  sourceSha256: LineageSha256Schema,
  documentFingerprint: z.string().min(1).max(512),
  operationDigest: LineageSha256Schema,
  planId: LineageIdSchema,
  planVersion: z.number().int().positive().max(1_000_000),
  capabilities: z.array(z.string().min(1).max(128)).min(1).max(64)
    .refine((values) => new Set(values).size === values.length),
  idmlInddLineageScopeDigest: LineageSha256Schema,
}).strict();
export type IdmlInddLineageApprovalScope = z.infer<typeof IdmlInddLineageApprovalScopeSchema>;

export const IdmlInddLineageRecordSchema = z.object({
  schemaVersion: z.literal(1),
  classification: z.literal('idml-to-indd-lineage-host-reported-untrusted-v1'),
  jobId: LineageIdSchema,
  scope: IdmlInddLineageScopeSchema,
  approval: z.object({
    approvalId: LineageIdSchema,
    actorId: LineageIdSchema,
    scope: IdmlInddLineageApprovalScopeSchema,
    approvalScopeDigest: LineageSha256Schema,
    scopeDigest: LineageSha256Schema,
    approvedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    consumedAt: z.string().datetime(),
  }).strict(),
  startedAt: z.string().datetime(),
  hostObservation: z.object({
    classification: z.literal('host-reported-untrusted'),
    host: z.literal('InDesign'),
    hostVersion: z.string().min(1).max(64),
    hostDocumentId: z.union([LineageIdSchema, z.number().int().safe().positive()]),
    openedPath: LineagePathSchema,
    openedAt: z.string().datetime(),
    savedAsPath: LineagePathSchema,
    saveObservedAt: z.string().datetime(),
  }).strict(),
  integrity: z.object({
    sourceBefore: IdmlInddLineageFileSnapshotSchema,
    sourceAfter: IdmlInddLineageFileSnapshotSchema,
    materializedIdmlBefore: IdmlInddLineageFileSnapshotSchema,
    materializedIdmlAfter: IdmlInddLineageFileSnapshotSchema,
    outputBefore: z.object({ path: LineagePathSchema, exists: z.boolean(), capturedAt: z.string().datetime() }).strict(),
    outputAfter: IdmlInddLineageFileSnapshotSchema,
  }).strict(),
  output: z.object({
    artifactId: LineageIdSchema,
    path: LineagePathSchema,
    format: z.literal('indd'),
    sha256: LineageSha256Schema,
    sizeBytes: z.number().int().safe().nonnegative().max(512 * 1024 * 1024),
  }).strict(),
}).strict();
export type IdmlInddLineageRecord = z.infer<typeof IdmlInddLineageRecordSchema>;

export const NativeJobRecordSchema = z.object({
  schemaVersion: z.literal(1),
  jobId: z.string().min(1).max(128),
  projectId: z.string().min(1).max(128),
  idempotencyKey: z.string().min(1).max(256),
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  mode: z.enum(['inspect', 'mutate', 'compose-idml']),
  documentId: z.string().min(1).max(128),
  sourceArtifactId: z.string().min(1).max(128),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  issuePlanId: z.string().min(1).max(128),
  issuePlanVersion: z.number().int().positive(),
  operationDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  approvalId: z.string().min(1).max(128).optional(),
  compositionMetadata: z.lazy(() => CompositionJobMetadataSchema).optional(),
  idmlInddLineage: IdmlInddLineageRecordSchema.optional(),
  hostChannelSession: NativeHostChannelSessionSchema.optional(),
  workerSession: z.object({
    workerKind: z.literal('synthetic-readiness'),
    sessionId: z.string().regex(/^[a-f0-9]{32,128}$/),
    childPid: z.number().int().positive().optional(),
    requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
    nonceDigest: z.string().regex(/^[a-f0-9]{64}$/),
    phase: z.enum(['starting', 'ready', 'dispatched', 'cancellation-requested', 'termination-acknowledged', 'worker-exited', 'worker-exited-unexpectedly', 'response-received', 'unknown-outcome', 'reconciliation-required']),
    deadlineAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    hostContacted: z.literal(false),
    terminationAcknowledged: z.boolean().optional(),
    exitCode: z.number().int().optional(),
    exitSignal: z.string().regex(/^SIG[A-Z]+$/).max(16).optional(),
    responseDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }).strict().optional(),
  state: NativeJobStateSchema,
  jobVersion: z.number().int().positive(),
  resultArtifactIds: z.array(z.string().min(1).max(128)).max(128).optional(),
  failureCode: z.string().min(1).max(128).optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).strict();
export type NativeJobRecord = z.infer<typeof NativeJobRecordSchema>;

export const NativeJobEventSchema = z.object({
  schemaVersion: z.literal(1),
  sequence: z.number().int().positive(),
  eventId: z.string().min(1).max(128),
  eventType: z.enum(['job-created', 'job-transitioned', 'job-recovered', 'worker-lifecycle', 'host-channel-session', 'idml-indd-lineage']),
  jobId: z.string().min(1).max(128),
  jobVersion: z.number().int().positive(),
  state: NativeJobStateSchema,
  occurredAt: z.string().datetime(),
  previousDigest: z.string().regex(/^[a-f0-9]{64}$/),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type NativeJobEvent = z.infer<typeof NativeJobEventSchema>;

export const NativeArtifactMetadataSchema = z.object({
  schemaVersion: z.literal(1),
  artifactId: z.string().min(1).max(128),
  kind: z.enum(['source', 'derivative', 'proof', 'report']),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sizeBytes: z.number().int().nonnegative(),
  createdAt: z.string().datetime(),
  projectId: z.string().min(1).max(128),
  sourceArtifactId: z.string().min(1).max(128).optional(),
  jobId: z.string().min(1).max(128).optional(),
  validationStatus: z.enum(['unverified', 'structural', 'native-app-verified']),
  // `pending` is a durable cleanup tombstone. Older manifests without this field
  // remain valid and are treated as active by the artifact store.
  cleanupState: z.enum(['active', 'pending']).optional(),
  cleanupEligible: z.boolean().default(false),
  materializations: z.array(z.object({
    materializationId: z.string().regex(/^mat_[a-f0-9-]{36}$/),
    projectId: z.string().min(1).max(128),
    sourceArtifactId: z.string().min(1).max(128),
    derivativeArtifactId: z.string().min(1).max(128),
    jobId: z.string().min(1).max(128),
    fileName: z.string().regex(/^[a-f0-9-]{36}\.idml$/),
    format: z.literal('idml'),
    sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    sizeBytes: z.number().int().nonnegative(),
    device: z.number().int().nonnegative(),
    inode: z.number().int().nonnegative(),
    linkCount: z.literal(1),
    createdAt: z.string().datetime(),
    state: z.enum(['ready', 'worker-held', 'retained', 'reconciliation-required', 'removed']),
    cleanupEligible: z.literal(false),
  }).strict()).max(128).optional(),
}).strict();
export type NativeArtifactMetadata = z.infer<typeof NativeArtifactMetadataSchema>;

const NATIVE_JOB_TRANSITIONS: Readonly<Record<NativeJobState, readonly NativeJobState[]>> = {
  queued: ['running', 'failed', 'unknown-outcome'],
  running: ['succeeded', 'failed', 'unknown-outcome', 'reconciliation-required'],
  succeeded: [],
  failed: [],
  'unknown-outcome': ['reconciliation-required', 'succeeded', 'failed'],
  'reconciliation-required': ['succeeded', 'failed'],
};

export function isAllowedNativeJobTransition(from: NativeJobState, to: NativeJobState): boolean {
  return NATIVE_JOB_TRANSITIONS[from]?.includes(to) ?? false;
}
