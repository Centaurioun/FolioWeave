import { inspectAuthorityStorage } from '../../src/server/execution-authority-files.ts';
import { inspectProofFonts } from '../../packages/native-bridge/src/r05/pdf-inspector.ts';
import { MeasuredOverflow } from '../../packages/native-bridge/src/controlled-fit.ts';
import crypto from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import type express from 'express';
import { z } from 'zod';
import {
  isIssueCompositionRecordComplete,
  type IssueCompositionRecordV2,
} from '../../packages/contracts/src/index.ts';
import { TailPages, tailPages } from '../../src/server/production/tail-pages.ts';
import { RetouchSelection, retouchedLayout } from '../../src/server/production/retouched-layout.ts';
import { nativeContents } from '../../src/server/production/native-contents.ts';
import { proofReview, proofSpreads } from '../../src/server/production/proof-review.ts';
import { shareProof, revokeProof, ProofGrant } from '../../src/server/production/proof-channel.ts';
import { isProjectRepositoryBound } from '../../src/server/writer-authority.ts';
import { nativeProofDependencies, renderProofPage } from '../../packages/native-bridge/src/pdf-proof-service.ts';
import { DEFAULT_HOST_RUNTIME_JSX_PATH as nativeRuntimePath } from '../../packages/native-bridge/src/appleevent-runner.ts';
import { readNativeDelivery } from '../../src/server/native-issue-delivery.ts';
import { sha256Utf8NfcJson } from '../../src/server/approval-claim-journal.ts';
import { strictJsonPreflightMiddleware } from '../../src/server/strict-json-preflight.ts';
import { openExecutionAuthority } from '../../src/server/execution-authority-store.ts';
import { DOWNLOAD_CSP_HEADER, getCookie, type ServerRouteContext } from '../server-context.ts';
import {
  editorNativeSelection,
  executionWorkspaceIdentity,
  type ExecutionProjection,
} from './execution-authority-scope.ts';

const proofAccessSchema = editorNativeSelection.extend({
  action: z.enum(['share', 'monitor']),
  runId: z.string().uuid(),
  allowPages: z.boolean(),
});

const deliveryRequestSchema = editorNativeSelection.extend({
  runId: z.string().uuid(),
  kind: z.enum(['summary', 'indd', 'pdf', 'package', 'page', 'contents']),
  page: z.number().int().positive().optional(),
  scale: z.union([z.literal(960), z.literal(1920)]).optional(),
});

type NativeDeliveryResult = Awaited<ReturnType<typeof readNativeDelivery>>;
type SharedProofQuery = Parameters<Parameters<typeof shareProof>[4]>[0];

function readRunStatus(
  executionAuthorityRoot: string,
  writerFenceToken: ServerRouteContext['writerFenceToken'],
  runId: string,
  actorId: string,
) {
  const authority = openExecutionAuthority({
    dataRoot: executionAuthorityRoot,
    ...(writerFenceToken ? { fenceToken: writerFenceToken } : {}),
  });
  try {
    return authority.getRunStatus(runId, actorId);
  } finally {
    authority.close();
  }
}

function authenticatePairedRequest(
  ctx: Pick<ServerRouteContext, 'localPairing' | 'isSameOriginLoopbackBrowserRequest'>,
  req: express.Request,
) {
  if (!ctx.isSameOriginLoopbackBrowserRequest(req)) return null;
  const session = getCookie(req, 'folio_local_session');
  const actor = ctx.localPairing.authenticate(session);
  if (!actor) return null;
  return { session, actor };
}

function sendIdmlAttachment(
  res: express.Response,
  prefix: string,
  result: { sha256: string; validationStatus: string; bytes: Buffer },
) {
  res.setHeader('X-Artifact-SHA256', result.sha256);
  res.setHeader('X-Validation-Status', result.validationStatus);
  res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', 'attachment; filename="' + prefix + result.sha256.slice(0, 16) + '.idml"');
  return res.type('application/octet-stream').send(result.bytes);
}

const ACTIVE_MONITOR_STATES = new Set(['dispatching', 'reserved', 'retiring']);

function areConsentDigestsMatching(
  scope: ExecutionProjection,
  input: z.infer<typeof editorNativeSelection>,
): boolean {
  const expectedTracking = sha256Utf8NfcJson(scope.descriptor.trackingConsent ?? null);
  const actualTracking = sha256Utf8NfcJson(input.trackingConsent ?? null);
  if (expectedTracking !== actualTracking) return false;
  const expectedImage = sha256Utf8NfcJson(scope.descriptor.imageConsent ?? null);
  const actualImage = sha256Utf8NfcJson(input.imageConsent ?? null);
  return expectedImage === actualImage;
}

function isScopeMatchingNativeInput(
  scope: ExecutionProjection,
  executionAuthorityRoot: string,
  input: z.infer<typeof editorNativeSelection>,
): boolean {
  if (scope.workspaceIdentity !== executionWorkspaceIdentity(executionAuthorityRoot)) return false;
  if (scope.descriptor.compositionId !== input.compositionId) return false;
  if (scope.descriptor.planId !== input.planId) return false;
  if (scope.descriptor.expectedVersion !== input.expectedVersion) return false;
  if (scope.approvalScope.nativeComposedIdmlSha256 !== input.derivativeSha256) return false;
  return areConsentDigestsMatching(scope, input);
}

function classifyFailedMonitorNextStep(failure: string | undefined): string {
  if (failure === 'NATIVE_OVERSET_DETECTED') return 'plan_controlled_fit';
  if (failure === 'NATIVE_MISSING_FONTS' || failure === 'NATIVE_LINKS') return 'inspect_layout_dependencies';
  return 'inspect-failure-in-editor';
}

function classifyMonitorNextStep(state: string, failure: string | undefined): string {
  if (state === 'succeeded') return 'request-separate-proof-access';
  if (state === 'failed') return classifyFailedMonitorNextStep(failure);
  if (state === 'unknown') return 'reconcile-in-editor';
  if (ACTIVE_MONITOR_STATES.has(state)) return 'wait-for-terminal-status';
  return 'paired-editor-decision';
}

function isArticleBindingInvalid(
  repository: ServerRouteContext['repository'],
  plan: ReturnType<ServerRouteContext['repository']['getIssuePlan']>,
  record: IssueCompositionRecordV2,
  binding: IssueCompositionRecordV2['articles'][number],
): boolean {
  const item = plan?.articles.find((a) => a.articleId === binding.articleId);
  const source = repository.getFile(binding.docxFileId);
  if (!item || item.bindingStatus !== 'confirmed') return true;
  if (item.targetStoryId !== binding.targetStoryId || item.targetIssueFileId !== record.idmlSourceFileId) return true;
  if (!source || source.status !== 'parsed') return true;
  return source.sha256 !== binding.docxSha256 || source.projectId !== record.projectId;
}

async function handleTailPagesRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  const auth = authenticatePairedRequest(ctx, req);
  if (!auth) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
  try {
    const result = await tailPages(ctx.dataRoot, ctx.repository, TailPages.parse(req.body));
    if (ctx.localPairing.authenticate(auth.session)?.actorId !== auth.actor.actorId) throw new Error();
    if (result.kind === 'preview') return res.json(result);
    return sendIdmlAttachment(res, 'continuation-', result);
  } catch {
    return res.status(409).json({ error: 'MANUAL_CONTINUATION_REQUIRED' });
  }
}

async function handleRetouchedRevisionRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  const auth = authenticatePairedRequest(ctx, req);
  if (!auth) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
  try {
    const result = await retouchedLayout(ctx.repository, RetouchSelection.parse(req.body), true);
    if (ctx.localPairing.authenticate(auth.session)?.actorId !== auth.actor.actorId) throw new Error();
    if (result.kind === 'preview') return res.json(result);
    return sendIdmlAttachment(res, 'revision-', result);
  } catch (e) {
    const error =
      e instanceof Error && /^MANUAL_REVISION_REQUIRED_[0-9]+_[0-9]+$/.test(e.message)
        ? e.message
        : 'REVISION_REVIEW_REQUIRED';
    return res.status(409).json({ error });
  }
}

export function registerTailAndRetouchRoutes(ctx: ServerRouteContext): void {
  ctx.app.post('/api/tail-pages', strictJsonPreflightMiddleware, ctx.wrapWriterRoute((req, res) =>
    handleTailPagesRequest(ctx, req, res),
  ));
  ctx.app.post('/api/retouched-revision', strictJsonPreflightMiddleware, ctx.wrapWriterRoute((req, res) =>
    handleRetouchedRevisionRequest(ctx, req, res),
  ));
}

function isCompositionScopeMatchingSelection(
  record: ReturnType<ServerRouteContext['repository']['getIssueComposition']>,
  selection: z.infer<typeof editorNativeSelection>,
): record is IssueCompositionRecordV2 {
  if (!isIssueCompositionRecordComplete(record)) return false;
  if (record.planId !== selection.planId || record.planVersion !== selection.expectedVersion) return false;
  return record.derivativeSha256 === selection.derivativeSha256;
}

function areNativeSourcesReady(params: {
  repository: ServerRouteContext['repository'];
  record: IssueCompositionRecordV2;
  hasImageConsent: boolean;
  plan: ReturnType<ServerRouteContext['repository']['getIssuePlan']>;
  layout: ReturnType<ServerRouteContext['repository']['getIdmlReport']>;
}): boolean {
  const { repository, record, hasImageConsent, plan, layout } = params;
  if (!plan || !layout) return false;
  if (plan.version !== record.planVersion || record.articles.length !== plan.articles.length) return false;
  if (Boolean(plan.plannedImages?.length) !== hasImageConsent) return false;
  if (layout.sha256 !== record.idmlSourceSha256 || layout.status !== 'parsed') return false;
  return !record.articles.some((b) => isArticleBindingInvalid(repository, plan, record, b));
}

function isSafeRuntimeFile(runtime: Stats | null): boolean {
  if (!runtime || !runtime.isFile()) return false;
  return (runtime.mode & 0o002) === 0;
}

function hasMinimumReadinessPages(
  record: IssueCompositionRecordV2,
  layout: ReturnType<ServerRouteContext['repository']['getIdmlReport']>,
): boolean {
  if (record.producer === 'overflow-safe-v1') return true;
  return (layout?.counts.pages ?? 0) >= 2;
}

async function handleNativeReadinessRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!authenticatePairedRequest(ctx, req)) {
    return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
  }
  const input = editorNativeSelection.safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: 'INVALID_SELECTION' });
  const record = ctx.repository.getIssueComposition(input.data.compositionId);
  if (!isCompositionScopeMatchingSelection(record, input.data)) {
    return res.status(409).json({ error: 'NATIVE_SCOPE_CHANGED' });
  }

  const plan = ctx.repository.getIssuePlan(record.planId);
  const layout = ctx.repository.getIdmlReport(record.idmlSourceFileId);
  const proof = await nativeProofDependencies();
  const runtime = await lstat(nativeRuntimePath).catch(() => null);
  const sourcesReady = areNativeSourcesReady({
    repository: ctx.repository,
    record,
    hasImageConsent: Boolean(input.data.imageConsent),
    plan,
    layout,
  });

  return res.json({
    mac: process.platform === 'darwin',
    runtime: isSafeRuntimeFile(runtime),
    authorityStorage: inspectAuthorityStorage(ctx.executionAuthorityRoot) === 'present',
    key: Boolean(ctx.approvalHmacKey),
    ...proof,
    sources: sourcesReady,
    pageMinimum: hasMinimumReadinessPages(record, layout),
  });
}

export function registerNativeReadinessRoute(ctx: ServerRouteContext): void {
  ctx.app.post('/api/native-issue-readiness', strictJsonPreflightMiddleware, ctx.wrapWriterRoute((req, res) =>
    handleNativeReadinessRequest(ctx, req, res),
  ));
}

function isSharedProofQueryValid(
  query: SharedProofQuery,
  input: z.infer<typeof editorNativeSelection>,
  scope: ExecutionProjection,
  executionAuthorityRoot: string,
): boolean {
  if (query.planId !== input.planId || query.expectedVersion !== input.expectedVersion) return false;
  if (query.compositionId !== input.compositionId || query.derivativeSha256 !== input.derivativeSha256) return false;
  return scope.workspaceIdentity === executionWorkspaceIdentity(executionAuthorityRoot);
}

async function buildProofPageResponse(
  file: NativeDeliveryResult['file'],
  receipt: NativeDeliveryResult['receipt'],
  page: number | undefined,
) {
  if (!file) throw new Error();
  if (!page || page > receipt.pages) throw new Error();
  const png = await renderProofPage(file.bytes, page, receipt.pages, 960);
  return {
    page,
    pdfSha256: receipt.pdf.sha256,
    sha256: crypto.createHash('sha256').update(png).digest('hex'),
    png: png.toString('base64'),
  };
}

function buildProofPackageResponse(file: NativeDeliveryResult['file'], receipt: NativeDeliveryResult['receipt']) {
  if (!file) throw new Error();
  return {
    sha256: file.sha256,
    sizeBytes: file.bytes.length,
    indd: receipt.indd,
    pdf: receipt.pdf,
    approvedLinks: receipt.images.length,
    distinctApprovedFiles: new Set(receipt.images.map(image => image.sha256 + '.' + image.ext)).size,
    linkRepairs: receipt.linkRepairs,
    reopenedLinkRoots: receipt.reopenedLinkRoots ?? null,
    coverage: 'approved-images-only',
    inventory: 'extracted-and-rehashed',
    relocationVerified: false,
    fontsIncluded: false,
    download: 'paired-editor-only',
    printReady: false,
  };
}

function buildProofPaginationResponse(receipt: NativeDeliveryResult['receipt']) {
  return {
    pageLabels: receipt.pageLabels,
    pdfSha256: receipt.pdf.sha256,
    pages: receipt.pages,
    articles: receipt.articles,
    imagePageIndices: receipt.images.map((image) => image.pageIndex),
  };
}

function buildProofSummaryResponse(
  input: z.infer<typeof editorNativeSelection>,
  receipt: NativeDeliveryResult['receipt'],
  offset: number,
) {
  const end = offset + 12;
  return {
    planId: input.planId,
    expectedVersion: input.expectedVersion,
    compositionId: input.compositionId,
    derivativeSha256: input.derivativeSha256,
    pages: receipt.pages,
    proof: 'native-app-verified',
    overset: false,
    inddReopened: true,
    reopenedLinkRoots: receipt.reopenedLinkRoots ?? null,
    indd: receipt.indd,
    pdf: receipt.pdf,
    articles: receipt.articles.slice(offset, end).map(({ occupiedPageIndices, ...article }) => ({
      ...article,
      occupiedPageCount: occupiedPageIndices?.length,
    })),
    total: receipt.articles.length,
    nextOffset: end < receipt.articles.length ? end : null,
    images: receipt.images.length,
    graphics: receipt.graphicReview,
    linkRepairs: receipt.linkRepairs,
    flowAdjustments: receipt.flowAdjustments,
    fitChanges: receipt.fitChanges,
    printReady: false,
    publicationApproved: false,
  };
}

function resolveProofDeliveryKind({action, offset}: SharedProofQuery): 'summary' | 'package' | 'pdf' {
  if (action === 'page' || (action === 'review' && offset === 0)) return 'pdf';
  if (action === 'package') return 'package';
  return 'summary';
}

function assertProofReceiptMatches(
  receipt: NativeDeliveryResult['receipt'],
  initial: NativeDeliveryResult['receipt'],
): void {
  if (receipt.pdf.sha256 !== initial.pdf.sha256 || receipt.indd.sha256 !== initial.indd.sha256) {
    throw new Error();
  }
}

async function formatSharedProofAction(params: {
  query: SharedProofQuery;
  input: z.infer<typeof editorNativeSelection>;
  file: NativeDeliveryResult['file'];
  receipt: NativeDeliveryResult['receipt'];
}) {
  const { query, input, file, receipt } = params;
  switch (query.action) {
    case 'page':
      return buildProofPageResponse(file, receipt, query.page);
    case 'package':
      return buildProofPackageResponse(file, receipt);
    case 'pagination':
      return buildProofPaginationResponse(receipt);
    case 'review':
      return {
        ...proofReview(receipt, query.offset, query.minimumPpi ?? 300),
        fontResources: file ? await inspectProofFonts(file.bytes) : undefined,
      };
    case 'spreads':
      return proofSpreads(receipt, query.offset);
    default:
      return buildProofSummaryResponse(input, receipt, query.offset);
  }
}

async function resolveSharedProofQuery(ctx: {
  query: SharedProofQuery;
  input: z.infer<typeof editorNativeSelection>;
  scope: ExecutionProjection;
  executionAuthorityRoot: string;
  initial: NativeDeliveryResult['receipt'];
  load: (kind: 'summary' | 'package' | 'pdf') => Promise<NativeDeliveryResult>;
}) {
  const { query, input, scope, executionAuthorityRoot, initial, load } = ctx;
  if (!isSharedProofQueryValid(query, input, scope, executionAuthorityRoot)) throw new Error();
  if (query.action === 'status') throw new Error('MONITOR_GRANT_REQUIRED');

  const { receipt, file } = await load(resolveProofDeliveryKind(query));
  assertProofReceiptMatches(receipt, initial);
  return formatSharedProofAction({ query, input, file, receipt });
}

function createMonitorProofAccess(
  ctx: ServerRouteContext,
  productionFailures: Map<string, string | MeasuredOverflow>,
  params: {
    actorId: string;
    valid: () => boolean;
    input: z.infer<typeof proofAccessSchema>;
    scope: ExecutionProjection;
    scopeDigest: string;
  },
) {
  const { actorId, valid, input, scope, scopeDigest } = params;
  return shareProof(ctx.dataRoot, actorId, false, valid, async (query) => {
    if (query.action !== 'status' || !isSharedProofQueryValid(query, input, scope, ctx.executionAuthorityRoot)) {
      throw new Error('STATUS_SCOPE_CHANGED');
    }
    const current = readRunStatus(ctx.executionAuthorityRoot, ctx.writerFenceToken, input.runId, actorId);
    if (current.scopeDigest !== scopeDigest) throw new Error('STATUS_SCOPE_CHANGED');
    const observed = ['unknown', 'failed'].includes(current.state) ? productionFailures.get(input.runId) : undefined;
    const failure = observed instanceof MeasuredOverflow ? observed.code : observed;
    return {
      state: current.state,
      next: classifyMonitorNextStep(current.state, failure),
      ...(observed instanceof MeasuredOverflow ? {
        measuredOverset: {positions:observed.positions,trackingRestored:observed.trackingRestored},
        reviewTool:'review_measured_overflow',reconciliationRequired:current.state==='unknown',
      } : {}),
      failure,
      automaticRetry: false,
      launchAuthorized: false,
      proofShared: false,
      publicationApproved: false,
    };
  });
}

function isProofRunAuthorized(params: {
  status: ReturnType<typeof readRunStatus>;
  monitoring: boolean;
  valid: () => boolean;
  scope: ExecutionProjection;
  executionAuthorityRoot: string;
  input: z.infer<typeof proofAccessSchema>;
}): boolean {
  const { status, monitoring, valid, scope, executionAuthorityRoot, input } = params;
  if (!valid()) return false;
  if (!monitoring) {
    if (status.state !== 'succeeded' || !status.jobId) return false;
  }
  return isScopeMatchingNativeInput(scope, executionAuthorityRoot, input);
}

async function openProofAccessForRun(
  ctx: ServerRouteContext,
  productionFailures: Map<string, string | MeasuredOverflow>,
  params: {
    actorId: string;
    key: NonNullable<ServerRouteContext['approvalHmacKey']>;
    valid: () => boolean;
    input: z.infer<typeof proofAccessSchema>;
  },
) {
  const { actorId, key, valid, input } = params;
  const status = readRunStatus(ctx.executionAuthorityRoot, ctx.writerFenceToken, input.runId, actorId);
  const scope = status.scope as ExecutionProjection;
  const monitoring = input.action === 'monitor';
  if (!isProofRunAuthorized({ status, monitoring, valid, scope, executionAuthorityRoot: ctx.executionAuthorityRoot, input })) {
    throw new Error();
  }
  if (monitoring) {
    return createMonitorProofAccess(ctx, productionFailures, {
      actorId,
      valid,
      input,
      scope,
      scopeDigest: status.scopeDigest,
    });
  }
  const jobId = status.jobId;
  if (!jobId) throw new Error('MISSING_JOB');
  const load = (kind: 'summary' | 'package' | 'pdf') =>
    readNativeDelivery(ctx.executionAuthorityRoot, key, scope.productionRunId, jobId, input.derivativeSha256, kind);
  const initial = (await load('summary')).receipt;
  return shareProof(ctx.dataRoot, actorId, input.allowPages, valid, (query) =>
    resolveSharedProofQuery({ query, input, scope, executionAuthorityRoot: ctx.executionAuthorityRoot, initial, load }),
  );
}

export function isProofGrantAuthorityValid(
  ctx: Pick<ServerRouteContext, 'readOnly' | 'repository' | 'localPairing'>,
  session: string | undefined,
  actorId: string,
  plan: { readonly planId: string; readonly expectedVersion: number },
): boolean {
  if (!ctx.readOnly && !isProjectRepositoryBound(ctx.repository)) return false;
  if (ctx.localPairing.authenticate(session)?.actorId !== actorId) return false;
  return ctx.repository.getIssuePlan(plan.planId)?.version === plan.expectedVersion;
}

async function handleNativeProofAccessRequest(
  ctx: ServerRouteContext,
  productionFailures: Map<string, string | MeasuredOverflow>,
  req: express.Request,
  res: express.Response,
) {
  res.setHeader('Cache-Control', 'private, no-store');
  const auth = authenticatePairedRequest(ctx, req);
  if (!auth) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });

  const revoke = z.strictObject({ action: z.literal('revoke'), grant: ProofGrant }).safeParse(req.body);
  if (revoke.success) {
    revokeProof(auth.actor.actorId, revoke.data.grant);
    return res.json({ closed: true });
  }
  const parsed = proofAccessSchema.safeParse(req.body);
  const key = ctx.approvalHmacKey;
  if (!parsed.success || !key) return res.status(400).json({ error: 'INVALID_PROOF_SHARE' });

  const input = parsed.data;
  const valid = () => isProofGrantAuthorityValid(ctx, auth.session, auth.actor.actorId, input);
  try {
    const access = await openProofAccessForRun(ctx, productionFailures, {
      actorId: auth.actor.actorId,
      key,
      valid,
      input,
    });
    return res.json(access);
  } catch {
    return res.status(409).json({ error: 'PROOF_SHARE_UNAVAILABLE' });
  }
}

function sendDeliveryContents(
  res: express.Response,
  repository: ServerRouteContext['repository'],
  compositionId: string,
  receipt: NativeDeliveryResult['receipt'],
) {
  const contents = nativeContents(repository, compositionId, receipt);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Validation-Status', 'editor-review-required');
  res.setHeader('X-Artifact-SHA256', contents.sha256);
  res.setHeader('X-Proof-SHA256', contents.pdfSha256);
  res.setHeader('Content-Disposition', 'attachment; filename="contents-' + contents.sha256.slice(0, 16) + '.rtf"');
  return res.type('application/rtf').send(contents.bytes);
}

async function sendDeliveryPage(params: {
  res: express.Response;
  file: NonNullable<NativeDeliveryResult['file']>;
  receipt: NativeDeliveryResult['receipt'];
  page: number;
  scale: 960 | 1920 | undefined;
  sessionStillValid: () => boolean;
}) {
  const { res, file, receipt, page, scale, sessionStillValid } = params;
  const png = await renderProofPage(file.bytes, page, receipt.pages, scale ?? 960);
  if (!sessionStillValid()) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Proof-SHA256', file.sha256);
  res.setHeader('X-Proof-Page', String(page));
  res.setHeader('X-Artifact-SHA256', crypto.createHash('sha256').update(png).digest('hex'));
  return res.type('image/png').send(png);
}

function sendDeliveryFile(res: express.Response, file: NonNullable<NativeDeliveryResult['file']>) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
  res.setHeader('X-Artifact-SHA256', file.sha256);
  res.setHeader('X-Validation-Status', 'native-app-verified');
  res.setHeader('Content-Disposition', 'attachment; filename="' + file.name + '"');
  return res.type('application/octet-stream').send(file.bytes);
}

function isDeliveryRunReady(
  status: ReturnType<typeof readRunStatus>,
  scope: ExecutionProjection,
  executionAuthorityRoot: string,
  input: z.infer<typeof deliveryRequestSchema>,
): boolean {
  if (status.state !== 'succeeded' || !status.jobId) return false;
  return isScopeMatchingNativeInput(scope, executionAuthorityRoot, input);
}

function resolveNativeDeliveryKind(
  kind: z.infer<typeof deliveryRequestSchema>['kind'],
): 'summary' | 'indd' | 'pdf' | 'package' {
  if (kind === 'page' || kind === 'contents') return 'pdf';
  return kind;
}

async function dispatchNativeDeliveryResponse(params: {
  res: express.Response;
  repository: ServerRouteContext['repository'];
  input: z.infer<typeof deliveryRequestSchema>;
  result: NativeDeliveryResult;
  sessionStillValid: () => boolean;
}) {
  const { res, repository, input, result, sessionStillValid } = params;
  if (input.kind === 'contents') {
    if (!result.file || !sessionStillValid()) throw new Error('LOCAL_PAIRING_REQUIRED');
    return sendDeliveryContents(res, repository, input.compositionId, result.receipt);
  }
  if (input.kind === 'page') return respondWithProofPage(params);
  if (!sessionStillValid()) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
  if (!result.file) return res.json(result.receipt);
  return sendDeliveryFile(res, result.file);
}

function respondWithProofPage(params: Parameters<typeof dispatchNativeDeliveryResponse>[0]) {
  const { input, result, sessionStillValid, res } = params;
  if (!result.file || !input.page) return res.status(400).json({ error: 'INVALID_PROOF_PAGE' });
  return sendDeliveryPage({
    res,
    file: result.file,
    receipt: result.receipt,
    page: input.page,
    scale: input.scale,
    sessionStillValid,
  });
}

async function handleNativeDeliveryRequest(ctx: ServerRouteContext, req: express.Request, res: express.Response) {
  res.setHeader('Cache-Control', 'private, no-store');
  const auth = authenticatePairedRequest(ctx, req);
  if (!auth || !ctx.approvalHmacKey) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
  const parsed = deliveryRequestSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'INVALID_DELIVERY_REQUEST' });

  try {
    const input = parsed.data;
    const status = readRunStatus(ctx.executionAuthorityRoot, ctx.writerFenceToken, input.runId, auth.actor.actorId);
    const scope = status.scope as ExecutionProjection;
    if (!isDeliveryRunReady(status, scope, ctx.executionAuthorityRoot, input) || !status.jobId) {
      throw new Error('DELIVERY_CHANGED');
    }
    const result = await readNativeDelivery(
      ctx.executionAuthorityRoot,
      ctx.approvalHmacKey,
      scope.productionRunId,
      status.jobId,
      input.derivativeSha256,
      resolveNativeDeliveryKind(input.kind),
    );
    const sessionStillValid = () =>
      ctx.localPairing.authenticate(getCookie(req, 'folio_local_session'))?.actorId === auth.actor.actorId;
    return await dispatchNativeDeliveryResponse({ res, repository: ctx.repository, input, result, sessionStillValid });
  } catch {
    return res.status(409).json({ error: 'NATIVE_DELIVERY_UNAVAILABLE' });
  }
}

export function registerNativeProofAndDeliveryRoutes(
  ctx: ServerRouteContext,
  productionFailures: Map<string, string | MeasuredOverflow>,
): void {
  ctx.app.post('/api/native-proof-access', strictJsonPreflightMiddleware, ctx.wrapWriterRoute((req, res) =>
    handleNativeProofAccessRequest(ctx, productionFailures, req, res),
  ));
  ctx.app.post('/api/native-issue-delivery', strictJsonPreflightMiddleware, ctx.wrapWriterRoute((req, res) =>
    handleNativeDeliveryRequest(ctx, req, res),
  ));
}
