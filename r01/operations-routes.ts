import { types as nodeTypes } from 'node:util';
import type express from 'express';
import { z } from 'zod';
import {
  APPROVAL_CONSUMPTION_CONTRACT_ID,
  APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_CONTRACT_VERSION,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  assertNoDuplicateRawJsonKeys,
  CanonicalizationError,
  canonicalizeUtf8NfcJson,
  EditOperationSchema,
  validateStoryTarget,
} from '../packages/contracts/src/index.ts';
import {
  evaluateLiveNativeBridgeStatus,
  probeLiveNativeBridge,
  type LiveBridgeAuthorityContext,
} from '../packages/native-bridge/src/live-bridge-status.ts';
import { inspectAuthorityStorage } from '../src/server/execution-authority-files.ts';
import { admitApprovedNativeOperation } from '../src/server/approval-claim-journal.ts';
import { strictJsonPreflightMiddleware } from '../src/server/strict-json-preflight.ts';
import { isProjectWriterAuthorityError } from '../src/server/writer-authority.ts';
import { isKnownDomainValidationError } from './server-security-middleware.ts';
import {
  buildApprovalScope,
  resolveNativePublishingScope,
  type ResolvedNativePublishingScope,
} from './approval-scope.ts';
import {
  getCookie,
  getOperationContext,
  isMutatingOperation,
  type ServerRouteContext,
} from './server-context.ts';
import {
  ALLOWED_ADMISSION_BODY_KEYS,
  buildConsumedNativePublishPayload,
  isNativeCompositionScopeConsistent,
  resolveAdmissionCurrentState,
  sendAdmissionErrorResponse,
} from './neon106/operations-helpers.ts';

type DisabledNativeState = { nativeMutationEnabled: boolean; nativeCommandDispatches: 0 };

function buildBridgeAuthorityContext(ctx: ServerRouteContext, req: express.Request): LiveBridgeAuthorityContext {
  return {
    automaticLocal: Boolean(ctx.app.locals.automaticLocal),
    localPairingEnabled: ctx.localPairing.enabled,
    sessionAuthenticated: Boolean(ctx.localPairing.authenticate(getCookie(req, 'folio_local_session'))),
    executionAuthorityProvisioned: ctx.restoreQuarantine ? false : inspectAuthorityStorage(ctx.executionAuthorityRoot) === 'present',
    approvalKeyConfigured: Boolean(ctx.approvalHmacKey),
  };
}

async function resolveOperationsNativeMutationEnabled(
  ctx: ServerRouteContext,
  req: express.Request,
): Promise<boolean> {
  const status = await evaluateLiveNativeBridgeStatus(ctx.app, buildBridgeAuthorityContext(ctx, req));
  return status.nativeMutationEnabled;
}

async function resolveVerifiedNativeScope(params: {
  server: ServerRouteContext;
  nativePublish: unknown;
  compositionId: unknown;
  idempotencyKey: unknown;
  approvalOperation: ReturnType<typeof EditOperationSchema.parse>;
  projectId: string;
  planId: string;
  expectedVersion: number;
  fileId: string;
}): Promise<ResolvedNativePublishingScope | undefined> {
  const { server, nativePublish, compositionId, idempotencyKey, approvalOperation, projectId, planId, expectedVersion, fileId } = params;
  if (nativePublish !== true) return undefined;
  const nativeScope = await resolveNativePublishingScope(server, compositionId, approvalOperation, idempotencyKey);
  const consistent = isNativeCompositionScopeConsistent({
    nativeScope,
    projectId,
    planId,
    expectedVersion,
    fileId,
    storyId: approvalOperation.target.storyId,
  });
  if (!consistent) throw new Error('NATIVE_PUBLISH_COMPOSITION_SCOPE_MISMATCH');
  return nativeScope;
}

function hasValidApprovalIdentityParams(
  planId: unknown,
  expectedVersion: unknown,
  approvalId: unknown,
): boolean {
  return typeof planId === 'string' && Number.isSafeInteger(expectedVersion) && typeof approvalId === 'string';
}

async function verifyOperationApproval(ctx: {
  server: ServerRouteContext;
  req: express.Request;
  file: NonNullable<ReturnType<ServerRouteContext['repository']['getFile']>>;
  parsedOp: ReturnType<typeof EditOperationSchema.parse>;
  body: Record<string, unknown>;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const { server, req, file, parsedOp, body } = ctx;
  const { planId, expectedVersion, approvalId, nativePublish, compositionId, idempotencyKey } = body;
  if (!hasValidApprovalIdentityParams(planId, expectedVersion, approvalId)) {
    return { ok: false, error: 'ONAY_GEREKLI: Güncel sayı planına bağlı sunucu onayı gereklidir.' };
  }
  const approvalOperation = { ...parsedOp, requiresApproval: true };
  const storedApproval = await server.approvalStore.get(approvalId as string);
  const admissionBinding =
    storedApproval?.scope.sourceArtifactId !== undefined
      ? { sourceArtifactId: storedApproval.scope.sourceArtifactId }
      : undefined;
  const nativeScope = await resolveVerifiedNativeScope({
    server,
    nativePublish,
    compositionId,
    idempotencyKey,
    approvalOperation,
    projectId: file.projectId,
    planId: planId as string,
    expectedVersion: expectedVersion as number,
    fileId: file.fileId,
  });
  const { scope } = buildApprovalScope(
    server,
    file.fileId,
    planId as string,
    expectedVersion as number,
    approvalOperation,
    admissionBinding,
    nativePublish === true,
    nativeScope,
  );
  const identity = server.localPairing.authenticate(getCookie(req, 'folio_local_session'));
  const approvalVerified = identity ? await server.approvalStore.verify(approvalId as string, scope, identity.actorId) : false;
  if (!approvalVerified) {
    return { ok: false, error: 'ONAY_GEREKLI: Sunucu tarafından kaydedilen, güncel ve kullanılmamış bir onay bulunamadı.' };
  }
  return { ok: true };
}

function validateAdmitRecordConstraints(
  record: Record<string, unknown>,
  disabled: DisabledNativeState,
): { status: number; payload: Record<string, unknown> } | null {
  if (record.nativePublish !== undefined && typeof record.nativePublish !== 'boolean') {
    return { status: 400, payload: { error: 'INVALID_NATIVE_PUBLISH_SCOPE', ...disabled } };
  }
  if (Object.is(record.nativePublish, true)) {
    return { status: 409, payload: { error: 'EXECUTION_AUTHORITY_REQUIRED', ...disabled } };
  }
  if (Object.hasOwn(record, 'actorId')) {
    return {
      status: 403,
      payload: { error: 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', code: 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', ...disabled },
    };
  }
  return null;
}

function findUnrecognizedAdmissionKey(record: Record<string, unknown>): string | undefined {
  return Object.keys(record).find((key) => !ALLOWED_ADMISSION_BODY_KEYS.has(key));
}

function validateAdmitRequestEnvelope(
  ctx: ServerRouteContext,
  req: express.Request,
  disabled: DisabledNativeState,
): { status: number; payload: Record<string, unknown> } | { record: Record<string, unknown>; identity: NonNullable<ReturnType<ServerRouteContext['localPairing']['authenticate']>> } {
  if (!ctx.isSameOriginLoopbackBrowserRequest(req)) {
    return { status: 403, payload: { error: 'LOCAL_ADMISSION_ORIGIN_REQUIRED', ...disabled } };
  }
  const body = req.body;
  const isObjectBody = Boolean(body) && typeof body === 'object' && !Array.isArray(body);
  if (!isObjectBody) {
    return { status: 400, payload: { error: 'ERR_SCHEMA_FIELD_VIOLATION', code: 'ERR_SCHEMA_FIELD_VIOLATION', ...disabled } };
  }
  const record = body as Record<string, unknown>;
  const constraintError = validateAdmitRecordConstraints(record, disabled);
  if (constraintError) return constraintError;

  const identity = ctx.localPairing.authenticate(getCookie(req, 'folio_local_session'));
  if (!identity) {
    return {
      status: 401,
      payload: { error: 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', code: 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', ...disabled },
    };
  }
  const unknownKey = findUnrecognizedAdmissionKey(record);
  if (unknownKey !== undefined) {
    return {
      status: 422,
      payload: {
        error: 'ERR_SCHEMA_FIELD_VIOLATION',
        code: 'ERR_SCHEMA_FIELD_VIOLATION',
        message: `Unrecognized admission field: ${unknownKey}`,
        ...disabled,
      },
    };
  }
  return { record, identity };
}

function canonicalizeApprovalMetadata(fields: {
  operation: unknown;
  fileId: unknown;
  planId: unknown;
  compositionId: unknown;
  idempotencyKey: unknown;
}): void {
  canonicalizeUtf8NfcJson(fields.operation, { isProxy: nodeTypes.isProxy });
  const metadata: Record<string, unknown> = {
    fileId: fields.fileId ?? null,
    planId: fields.planId ?? null,
  };
  if (fields.compositionId !== undefined) metadata.compositionId = fields.compositionId;
  if (fields.idempotencyKey !== undefined) metadata.idempotencyKey = fields.idempotencyKey;
  canonicalizeUtf8NfcJson(metadata, { isProxy: nodeTypes.isProxy });
}

type ParsedApprovalRequestBody =
  | { ok: false; errorStatus: 400; errorBody: { error: 'INVALID_NATIVE_PUBLISH_SCOPE' } }
  | { ok: false; errorStatus: 409; errorBody: { error: 'EXECUTION_AUTHORITY_REQUIRED'; nativeMutationEnabled: boolean } }
  | {
      ok: true;
      fileId: unknown;
      operation: unknown;
      planId: unknown;
      expectedVersion: unknown;
      expiresInSeconds: unknown;
      nativePublish: false | undefined;
      compositionId: unknown;
      idempotencyKey: unknown;
    };

function parseApprovalRequestBody(req: express.Request, nativeMutationEnabled: boolean): ParsedApprovalRequestBody {
  const rawBodyText = (req as express.Request & { rawBodyText?: string }).rawBodyText;
  if (rawBodyText !== undefined) assertNoDuplicateRawJsonKeys(rawBodyText);
  if (req.body !== undefined) canonicalizeUtf8NfcJson(req.body, { isProxy: nodeTypes.isProxy });

  const { fileId, operation, planId, expectedVersion, expiresInSeconds, nativePublish, compositionId, idempotencyKey } =
    req.body ?? {};
  if (nativePublish !== undefined && typeof nativePublish !== 'boolean') {
    return { ok: false, errorStatus: 400, errorBody: { error: 'INVALID_NATIVE_PUBLISH_SCOPE' } };
  }
  if (nativePublish === true) {
    return { ok: false, errorStatus: 409, errorBody: { error: 'EXECUTION_AUTHORITY_REQUIRED', nativeMutationEnabled } };
  }
  canonicalizeApprovalMetadata({ operation, fileId, planId, compositionId, idempotencyKey });
  return {
    ok: true,
    fileId,
    operation,
    planId,
    expectedVersion,
    expiresInSeconds,
    nativePublish,
    compositionId,
    idempotencyKey,
  };
}

function isValidApprovalTtl(value: unknown): boolean {
  const ttl = Number(value ?? 300);
  return Number.isInteger(ttl) && ttl >= 1 && ttl <= 900;
}

async function buildApprovalScopeAndPreflight(
  ctx: ServerRouteContext,
  params: {
    fileId: string;
    planId: string;
    expectedVersion: number;
    parsedOperation: ReturnType<typeof EditOperationSchema.parse>;
    nativePublish: unknown;
    compositionId: unknown;
    idempotencyKey: unknown;
  },
) {
  const { fileId, planId, expectedVersion, parsedOperation, nativePublish, compositionId, idempotencyKey } = params;
  const targetFile = ctx.repository.getFile(fileId);
  if (!targetFile || targetFile.kind !== 'idml') throw new Error('IDML_DOCUMENT_NOT_FOUND');

  const sourceArtifact = await ctx.ensureSourceArtifactForFile(targetFile);
  const effectiveOperation = { ...parsedOperation, requiresApproval: true };
  const nativeScope = await resolveVerifiedNativeScope({
    server: ctx,
    nativePublish,
    compositionId,
    idempotencyKey,
    approvalOperation: effectiveOperation,
    projectId: targetFile.projectId,
    planId,
    expectedVersion,
    fileId,
  });

  const { scope, report } = buildApprovalScope(
    ctx,
    fileId,
    planId,
    expectedVersion,
    effectiveOperation,
    { sourceArtifactId: sourceArtifact.artifactId },
    nativePublish === true,
    nativeScope,
  );
  const archetypes = ctx.repository.getProjectArchetypes(targetFile.projectId);
  const semanticContext = getOperationContext(
    report,
    scope.sourceSha256,
    new Set(archetypes.map((archetype) => archetype.archetypeId)),
    new Set(),
  );
  // Approval recording follows a full preflight, but never executes a native mutation.
  validateStoryTarget({ ...effectiveOperation, requiresApproval: false }, semanticContext);
  return scope;
}

function sendApprovalCreationError(
  res: express.Response,
  next: express.NextFunction,
  error: unknown,
  nativeMutationEnabled: boolean,
) {
  if (isProjectWriterAuthorityError(error)) throw error;
  if (error instanceof CanonicalizationError) {
    return res.status(422).json({ error: error.code, detail: error.message, nativeMutationEnabled });
  }
  if (error instanceof z.ZodError) {
    return res.status(422).json({ error: 'INVALID_EDIT_OPERATION', details: error.issues, nativeMutationEnabled });
  }
  if (isKnownDomainValidationError(error)) {
    return res.status(422).json({ error: error.message, nativeMutationEnabled });
  }
  return next(error);
}

async function handleCreateApprovalRequest(
  ctx: ServerRouteContext,
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  res.setHeader('Cache-Control', 'no-store');
  const nativeMutationEnabled = await resolveOperationsNativeMutationEnabled(ctx, req);
  if (!ctx.isSameOriginLoopbackBrowserRequest(req)) {
    return res.status(403).json({ error: 'LOCAL_APPROVAL_ORIGIN_REQUIRED', nativeMutationEnabled });
  }
  const identity = ctx.localPairing.authenticate(getCookie(req, 'folio_local_session'));
  if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', nativeMutationEnabled });

  try {
    const parsed = parseApprovalRequestBody(req, nativeMutationEnabled);
    if (!parsed.ok) return res.status(parsed.errorStatus).json(parsed.errorBody);
    const { fileId, operation, planId, expectedVersion, expiresInSeconds, nativePublish, compositionId, idempotencyKey } = parsed;

    const parsedOperation = EditOperationSchema.parse(operation);
    if (!isMutatingOperation(parsedOperation.operation)) {
      return res.status(400).json({ error: 'READ_ONLY_OPERATION_DOES_NOT_NEED_APPROVAL' });
    }
    if (typeof planId !== 'string' || typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion)) {
      return res.status(400).json({ error: 'ISSUE_PLAN_VERSION_REQUIRED' });
    }
    const scope = await buildApprovalScopeAndPreflight(ctx, {
      fileId: String(fileId || ''),
      planId,
      expectedVersion,
      parsedOperation,
      nativePublish,
      compositionId,
      idempotencyKey,
    });
    if (!isValidApprovalTtl(expiresInSeconds)) {
      return res.status(400).json({ error: 'APPROVAL_TTL_OUT_OF_RANGE' });
    }
    const requestedTtl = Number(expiresInSeconds ?? 300);
    canonicalizeUtf8NfcJson(scope, { isProxy: nodeTypes.isProxy });
    ctx.assertWritable();
    const approval = await ctx.approvalStore.create(
      scope,
      identity.actorId,
      new Date((ctx.options.now ?? Date.now)() + requestedTtl * 1000).toISOString(),
    );
    return res.status(201).json({
      approval,
      contractRef: {
        contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
        contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
        schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
      },
      nativeMutationEnabled,
    });
  } catch (error) {
    return sendApprovalCreationError(res, next, error, nativeMutationEnabled);
  }
}

async function handleRevokeApprovalRequest(
  ctx: ServerRouteContext,
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  res.setHeader('Cache-Control', 'no-store');
  const nativeMutationEnabled = await resolveOperationsNativeMutationEnabled(ctx, req);
  if (!ctx.isSameOriginLoopbackBrowserRequest(req)) {
    return res.status(403).json({ error: 'LOCAL_APPROVAL_ORIGIN_REQUIRED', nativeMutationEnabled });
  }
  const identity = ctx.localPairing.authenticate(getCookie(req, 'folio_local_session'));
  if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', nativeMutationEnabled });
  try {
    ctx.assertWritable();
    const revoked = await ctx.approvalStore.revoke(req.params.approvalId, identity.actorId);
    return res.json({ approval: revoked, nativeMutationEnabled });
  } catch (error) {
    if (isProjectWriterAuthorityError(error)) throw error;
    if (isKnownDomainValidationError(error)) {
      return res.status(422).json({ error: error.message, nativeMutationEnabled });
    }
    return next(error);
  }
}

function hasValidIdmlAuditTarget(
  file: ReturnType<ServerRouteContext['repository']['getFile']>,
  report: ReturnType<ServerRouteContext['repository']['getIdmlReport']>,
): file is NonNullable<ReturnType<ServerRouteContext['repository']['getFile']>> {
  if (!file || file.kind !== 'idml') return false;
  return Boolean(report);
}

async function handleValidateOperationRequest(
  ctx: ServerRouteContext,
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  const nativeMutationEnabled = await resolveOperationsNativeMutationEnabled(ctx, req);
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const fileId = String(body.fileId || '');
    const file = ctx.repository.getFile(fileId);
    const report = ctx.repository.getIdmlReport(fileId);
    if (!hasValidIdmlAuditTarget(file, report) || !report) {
      return res.status(404).json({ error: 'Hedef IDML denetim raporu bulunamadı.' });
    }
    const parsedOp = EditOperationSchema.parse(body.operation);
    const requiresApproval = isMutatingOperation(parsedOp.operation) || parsedOp.requiresApproval;
    const archetypes = ctx.repository.getProjectArchetypes(file.projectId);
    let authorizationStatus: 'not-required' | 'approval-required' | 'recorded-approval-verified' = 'not-required';

    // Complete the read-only semantic preflight before reporting any authorization success.
    const result = validateStoryTarget(
      { ...parsedOp, requiresApproval: false },
      getOperationContext(report, file.sha256, new Set(archetypes.map((a) => a.archetypeId)), new Set()),
    );

    if (requiresApproval) {
      authorizationStatus = 'approval-required';
      const verified = await verifyOperationApproval({ server: ctx, req, file, parsedOp, body });
      if (!verified.ok) {
        return res.status(422).json({
          valid: false,
          authorizationStatus,
          nativeMutationEnabled,
          error: verified.error,
        });
      }
      authorizationStatus = 'recorded-approval-verified';
    }

    return res.json({
      valid: result.valid,
      authorizationStatus,
      nativeMutationEnabled,
      preservationStatus: result.preservationStatus,
      message: nativeMutationEnabled
        ? `İşlem (${parsedOp.operationId}) salt okunur anlamsal ön kontrolden geçti; koordineli yerel yürütme için /api/operations/execution-authority kullanılabilir.`
        : `İşlem (${parsedOp.operationId}) salt okunur anlamsal ön kontrolden geçti; yerel belge değişikliği devre dışıdır.`,
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return res.status(422).json({
        valid: false,
        authorizationStatus: 'denied',
        nativeMutationEnabled,
        error: 'INVALID_EDIT_OPERATION',
        details: err.issues,
      });
    }
    if (err instanceof CanonicalizationError) {
      return res.status(422).json({
        valid: false,
        authorizationStatus: 'denied',
        nativeMutationEnabled,
        error: err.code,
      });
    }
    if (isKnownDomainValidationError(err)) {
      return res.status(422).json({
        valid: false,
        authorizationStatus: 'denied',
        nativeMutationEnabled,
        error: err.message,
      });
    }
    return next(err);
  }
}

function isAdmitCompositionIdentityValid(params: {
  candidate: ResolvedNativePublishingScope['nativeComposition'];
  projectId: string;
  planId: unknown;
  expectedVersion: unknown;
  fileId: string;
  resolvedFileSha256: string | undefined;
}): boolean {
  const { candidate, projectId, planId, expectedVersion, fileId, resolvedFileSha256 } = params;
  if (candidate.projectId !== projectId || candidate.planId !== planId) return false;
  if (candidate.planVersion !== expectedVersion) return false;
  return candidate.idmlSourceFileId === fileId && candidate.idmlSourceSha256 === resolvedFileSha256;
}

async function resolveAdmitNativeScope(params: {
  ctx: ServerRouteContext;
  record: Record<string, unknown>;
  projectId: string;
  fileId: string;
  resolvedFile: ReturnType<ServerRouteContext['repository']['getFile']>;
}): Promise<ResolvedNativePublishingScope | undefined> {
  const { ctx, record, projectId, fileId, resolvedFile } = params;
  if (record.nativePublish !== true) return undefined;
  if (!ctx.approvalHmacKey) throw new Error('NATIVE_APPROVAL_ISSUANCE_DISABLED_KEY_NOT_CONFIGURED');
  const nativeScope = await resolveNativePublishingScope(ctx, record.compositionId, record.operation, record.idempotencyKey);
  const valid = isAdmitCompositionIdentityValid({
    candidate: nativeScope.nativeComposition,
    projectId,
    planId: record.planId,
    expectedVersion: record.expectedVersion,
    fileId,
    resolvedFileSha256: resolvedFile?.sha256,
  });
  if (!valid) throw new Error('NATIVE_PUBLISH_COMPOSITION_IDENTITY_MISMATCH');
  return nativeScope;
}

function buildNativePublishScopeInput(nativeScope: ResolvedNativePublishingScope) {
  return {
    compositionId: nativeScope.nativeCompositionId,
    producer: nativeScope.nativeProducer,
    sourceDocxSha256: nativeScope.nativeSourceDocxSha256,
    composedIdmlSha256: nativeScope.nativeComposedIdmlSha256,
    ...(nativeScope.nativeProducerBindingSha256
      ? { producerBindingSha256: nativeScope.nativeProducerBindingSha256 }
      : {}),
    runId: nativeScope.nativeRunId,
    pdfExportPreset: nativeScope.nativePdfExportPreset,
    nativeAuthorityContract: {
      contractId: NATIVE_AUTHORITY_CONTRACT_ID,
      contractVersion: NATIVE_AUTHORITY_CONTRACT_VERSION,
      schemaFingerprint: NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
    },
  };
}

function readStringOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function buildAdmitOperationInput(params: {
  ctx: ServerRouteContext;
  record: Record<string, unknown>;
  identity: NonNullable<ReturnType<ServerRouteContext['localPairing']['authenticate']>>;
  projectId: string;
  fileId: string;
  planId: string;
  rawBodyJson: string | undefined;
  nativeScope: ResolvedNativePublishingScope | undefined;
}): Parameters<typeof admitApprovedNativeOperation>[0] {
  const { ctx, record, identity, projectId, fileId, planId, rawBodyJson, nativeScope } = params;
  return {
    claimJournal: ctx.claimJournal,
    approvalStore: ctx.approvalStore,
    jobStore: ctx.jobStore,
    sessionIdentity: identity,
    callerSuppliedActorId: record.actorId,
    contractId: record.contractId,
    contractVersion: record.contractVersion,
    schemaFingerprint: record.schemaFingerprint,
    projectId,
    fileId,
    planId,
    expectedVersion: record.expectedVersion as number,
    approvalId: readStringOrEmpty(record.approvalId),
    idempotencyKey: readStringOrEmpty(record.idempotencyKey),
    mode: (record.mode as 'mutate' | 'inspect' | 'compose-idml' | undefined) ?? 'mutate',
    operation: record.operation,
    rawBodyJson,
    expectedBindingDigest: record.bindingDigest,
    expectedOperationDigest: record.operationDigest,
    expectedResolvedTargetDigest: record.resolvedTargetDigest,
    expectedSourceSha256: record.sourceSha256,
    expectedSourceArtifactId: record.sourceArtifactId,
    expectedDocumentFingerprint: record.documentFingerprint,
    hostObservation: record.hostObservation,
    allowSyntheticHostClaimPromotion: record.allowSyntheticHostClaimPromotion,
    nativePublish: record.nativePublish === true,
    ...(nativeScope ? { nativePublishScope: buildNativePublishScopeInput(nativeScope) } : {}),
    now: ctx.options.now,
    resolveCurrentState: () => resolveAdmissionCurrentState(ctx, fileId, planId),
  };
}

async function resolveConsumedNativePayload(params: {
  ctx: ServerRouteContext;
  record: Record<string, unknown>;
  actorId: string;
  nativeScope: ResolvedNativePublishingScope | undefined;
  result: Awaited<ReturnType<typeof admitApprovedNativeOperation>>;
}) {
  const { ctx, record, actorId, nativeScope, result } = params;
  if (record.nativePublish !== true || !nativeScope) return undefined;
  if (!result.job || !result.claim) return undefined;
  return buildConsumedNativePublishPayload({
    approvalStore: ctx.approvalStore,
    approvalHmacKey: ctx.approvalHmacKey!,
    actorId,
    rawOperation: record.operation,
    nativeScope,
    job: result.job,
    claim: result.claim,
  });
}

async function handleAdmitOperationRequest(
  ctx: ServerRouteContext,
  req: express.Request,
  res: express.Response,
  next: express.NextFunction,
) {
  res.setHeader('Cache-Control', 'no-store');
  const nativeMutationEnabled = await resolveOperationsNativeMutationEnabled(ctx, req);
  const disabled: DisabledNativeState = { nativeMutationEnabled, nativeCommandDispatches: 0 };
  const validated = validateAdmitRequestEnvelope(ctx, req, disabled);
  if ('status' in validated) return res.status(validated.status).json(validated.payload);
  const { record, identity } = validated;

  try {
    const fileId = readStringOrEmpty(record.fileId);
    const resolvedFile = fileId ? ctx.repository.getFile(fileId) : undefined;
    const projectId = typeof record.projectId === 'string' ? record.projectId : resolvedFile?.projectId ?? '';
    const rawBodyJson = (req as express.Request & { rawBodyText?: string }).rawBodyText;
    const nativeScope = await resolveAdmitNativeScope({ ctx, record, projectId, fileId, resolvedFile });

    ctx.assertWritable();
    const planId = readStringOrEmpty(record.planId);
    const result = await admitApprovedNativeOperation(
      buildAdmitOperationInput({ ctx, record, identity, projectId, fileId, planId, rawBodyJson, nativeScope }),
    );
    if (result.outcome === 'reconciled-aborted') {
      return res.status(409).json({
        error: 'RECONCILED_ABORTED_APPROVAL_EXHAUSTED',
        code: 'RECONCILED_ABORTED_APPROVAL_EXHAUSTED',
        status: result.outcome,
        claim: result.claim,
        digests: result.digests,
        ...disabled,
      });
    }
    const nativePayload = await resolveConsumedNativePayload({
      ctx,
      record,
      actorId: identity.actorId,
      nativeScope,
      result,
    });
    return res.status(result.outcome === 'admitted' ? 201 : 200).json({
      status: result.outcome,
      jobId: result.job?.jobId,
      job: result.job,
      claim: result.claim,
      digests: result.digests,
      ...(nativePayload ?? {}),
      ...disabled,
    });
  } catch (err) {
    return sendAdmissionErrorResponse(res, next, err, disabled as { nativeMutationEnabled: false; nativeCommandDispatches: 0 });
  }
}

export function registerOperationsRoutes(ctx: ServerRouteContext): void {
  ctx.app.post('/api/operations/approvals', strictJsonPreflightMiddleware, ctx.wrapWriterRoute((req, res, next) =>
    handleCreateApprovalRequest(ctx, req, res, next),
  ));
  ctx.app.post('/api/operations/approvals/:approvalId/revoke', ctx.wrapWriterRoute((req, res, next) =>
    handleRevokeApprovalRequest(ctx, req, res, next),
  ));
  // Semantic preflight and approval verification are read-only; no route in G0-POLICY performs native writes.
  ctx.app.post('/api/operations/validate', (req, res, next) => handleValidateOperationRequest(ctx, req, res, next));
  // Atomic single-use approval consumption + durable queued job admission (Option B).
  // Preserves nativeCommandDispatches: 0 and never dispatches directly without ExecutionCoordinator.
  ctx.app.post('/api/operations/admit', ctx.wrapWriterRoute((req, res, next) =>
    handleAdmitOperationRequest(ctx, req, res, next),
  ));

  ctx.app.get('/api/operations/native-bridge/status', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!ctx.isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_NATIVE_BRIDGE_ORIGIN_REQUIRED' });
    }
    const evaluation = await evaluateLiveNativeBridgeStatus(ctx.app, buildBridgeAuthorityContext(ctx, req));
    return res.json(evaluation);
  });

  ctx.app.post('/api/operations/native-bridge/probe', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!ctx.isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_NATIVE_BRIDGE_ORIGIN_REQUIRED' });
    }
    const authCtx = buildBridgeAuthorityContext(ctx, req);
    if (!authCtx.automaticLocal && !authCtx.sessionAuthenticated) {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    }
    const allowLaunch = req.body?.allowLaunch === true;
    const evaluation = await probeLiveNativeBridge(ctx.app, authCtx, { allowLaunch });
    return res.json({ ok: true, ...evaluation });
  });
}
