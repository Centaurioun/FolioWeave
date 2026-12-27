import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import { types as nodeTypes } from 'node:util';
import { lstatSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { mkdir, lstat, readFile, writeFile } from 'node:fs/promises';
import express from 'express';
import multer from 'multer';
import { z } from 'zod';
import {
  CompositionProfileRefSchema,
  APPROVAL_CONSUMPTION_CONTRACT_ID,
  APPROVAL_CONSUMPTION_CONTRACT_VERSION,
  APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_CONTRACT_VERSION,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  assertNoDuplicateRawJsonKeys,
  buildResolvedTargetProjection,
  CanonicalizationError,
  canonicalizeIssueCompositionProposal,
  canonicalizeUtf8NfcJson,
  EditOperation,
  EditOperationSchema,
  IssuePlanArticleItemSchema,
  IssuePlanTransitionAuditRecord,
  IssueSectionConstraintSchema,
  IssueCompositionRequestSchema,
  type IssueCompositionRecordV2,
  isIssueCompositionRecordComplete,
  ReviewedSectionTransitionSchema,
  SAFE_ISSUE_PLAN_ID_PATTERN,
  SafeIssuePlanIdSchema,
  SCHEMA_VERSION,
  type StructuredArticle,
  validateStoryTarget,
  VersionedIssuePlan,
  VersionedIssuePlanSchema,
} from './packages/contracts/src/index.ts';
import {
  applyIssuePlanUpdate,
  validateIssuePlanProposal,
} from './packages/issue-planner/src/index.ts';
import {
  AdobeInDesignUxpRendererAdapter,
  DryRunStructuralRendererAdapter,
} from './packages/renderer-contracts/src/index.ts';
import {
  getAIProviderStatus,
  suggestArticleArchetypeWithGemini,
} from './packages/ai-provider/src/index.ts';
import {
  signNativePublishingApproval,
  verifyNativePublishingApprovalWithKey,
  type NativePublishingApproval,
  type NativePublishingRequest,
  type AdmissionClaimBinding,
  type VerifyNativePublishingApproval,
} from './packages/native-bridge/src/native-publishing-engine.ts';
import { initializeNativeApprovalKey, loadNativeApprovalKey } from './src/server/native-approval-key.ts';
import {
  buildNonIdmlZipBuffer,
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from './packages/fixtures/src/index.ts';
import { PaginationValidationError, ProjectRepository, projectRepository, sanitizeFilename } from './src/server/repository.ts';
import { CompositionRefusalError, composeOverflowSafeV1, resolveOverflowSafeProfile } from './src/server/overflow-composition-profile.ts';
import { LocalApprovalStore, ApprovalScope, assertApprovalStoreWriterFenceBinding, bindApprovalStoreWriterFence } from './src/server/approval-store.ts';
import {
  admitApprovedNativeOperation,
  ApprovalAdmissionError,
  ApprovalClaimJournal,
  bindApprovalClaimJournalWriterFence,
  assertApprovalClaimJournalWriterFenceBinding,
  computeTargetSafetyFacts,
  sha256Utf8NfcJson,
} from './src/server/approval-claim-journal.ts';
import { LocalPairing } from './src/server/local-pairing.ts';
import { LocalArtifactStore, assertArtifactStoreWriterFenceBinding, bindArtifactStoreWriterFence } from './src/server/artifact-store.ts';
import { acquireProjectWriterLease, assertProjectRepositoryWritable, bindProjectRepository, getProjectWriterFenceToken, isProjectRepositoryBound, isProjectWriterAuthorityError, withProjectWriterOperation } from './src/server/writer-authority.ts';
import { closeServerAndDrainWriter, ServerShutdownPhaseError } from './src/server/graceful-shutdown.ts';
import { IdempotencyConflictError, NativeJobStore, assertNativeJobStoreWriterFenceBinding, bindNativeJobStoreWriterFence } from './src/server/native-job-store.ts';
import { inspectIdmlBuffer } from './packages/idml-core/src/index.ts';
import { NativeDerivativeMaterializer } from './src/server/native-derivative-materializer.ts';
import { TrustedNativeCatalog } from './src/server/trusted-native-catalog.ts';
import { runSyntheticReadinessWorker } from './packages/native-bridge/src/synthetic-readiness-worker.ts';
import { NativeHostChannelService, MAX_CHANNEL_REPORT_BYTES } from './src/server/native-channel-service.ts';
import { NativeDiscoverySessionStore } from './src/server/native-discovery-session.ts';
import { UxpRuntimeVersionSchema } from './packages/native-bridge/src/host-discovery-protocol.ts';
import { captureRawBodyText, strictJsonPreflightMiddleware } from './src/server/strict-json-preflight.ts';
import { isSafeLocalLoopbackRequest, parseCanonicalLoopbackOrigin } from './src/server/request-origin.ts';
import {
  buildLocalApiTokenCookieHeader,
  countRawHeaderOccurrences,
  generateLocalApiToken,
  injectLocalApiTokenIntoHtml,
  isValidLocalApiToken,
  isWellFormedLocalApiToken,
  LOCAL_API_TOKEN_COOKIE,
  LOCAL_API_TOKEN_HEADER_LOWER,
} from './src/server/local-api-token.ts';
import { buildIssueProductionOutput } from './src/server/production-output.ts';
import { IssueCompositionService } from './src/server/issue-composition-service.ts';
import {
  compileArticleForComposition,
  validateAndResolveCompiledArticle,
} from './src/server/compiled-manuscript-composition.ts';
import {
  IssuePlanOptimizePreviewError,
  previewIssuePlanOptimization,
  type PreviewIssuePlanOptimizationOptions,
} from './src/server/issue-plan-optimizer-preview.ts';
import { composeIdmlStoriesWithSessions } from './packages/idml-core/src/composer/index.ts';
import { validateIssueCompositionOutput } from './src/server/issue-composition-qc.ts';
import { AIConsentGrants, AI_CONSENT_PURPOSE, AI_CONSENT_RETENTION, AI_CONSENT_SCOPE } from './src/server/ai-consent.ts';
import { StoryFlowReviewService, StoryFlowServiceError } from './src/server/story-flow-service.ts';
import { openExecutionAuthority } from './src/server/execution-authority-store.ts';
import { registerExecutionAuthorityRoutes } from './src/server/execution-authority-routes.ts';
import { ExecutionCoordinator } from './src/server/execution-coordinator.ts';
import { createCoordinatedNativeWorker } from './src/server/coordinated-native-worker.ts';
import { materializeExecutionInput } from './src/server/execution-input-materializer.ts';
import { createExecutionDispatchFence } from './src/server/execution-dispatch-fence.ts';
import { createCoordinatedRecoveryReceipts } from './src/server/coordinated-recovery-verifier.ts';
import { validateOverflowLayoutBinding } from './packages/idml-core/src/composer/multi-frame.ts';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024, // 25 MB max upload size
    files: 5,
  },
});

const dryRunAdapter = new DryRunStructuralRendererAdapter();
const indesignAdapter = new AdobeInDesignUxpRendererAdapter();

const DOWNLOAD_CSP_HEADER = "default-src 'none'; sandbox";

function sanitizeExportPlanIdToken(planId: string): string {
  const sanitized = planId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 80);
  return sanitized || 'plan';
}

const IssuePlanCreateRequestSchema = z.object({
  projectId: z.string().min(1),
  planId: z.preprocess(
    (value) => (typeof value === 'string' ? value.trim() : value),
    z.union([z.literal(''), SafeIssuePlanIdSchema]).optional(),
  ),
  publicationId: z.string().optional(),
  issueTitle: z.string().optional(),
  issueNumber: z.string().optional(),
  targetPageBudget: z.number().int().positive().optional(),
  articles: z.array(IssuePlanArticleItemSchema.strict()).optional(),
  sectionConstraints: z.array(IssueSectionConstraintSchema.strict()).optional(),
  compositionProfileRef: CompositionProfileRefSchema.optional(),
  isSampleData: z.boolean().optional(),
}).strict();

const IssuePlanPatchRequestSchema = z.object({
  expectedVersion: z.number().int().positive(),
  issueTitle: z.string().optional(),
  issueNumber: z.string().optional(),
  targetPageBudget: z.number().int().positive().optional(),
  status: VersionedIssuePlanSchema.shape.status.optional(),
  articles: z.array(IssuePlanArticleItemSchema.strict()).optional(),
  sectionConstraints: z.array(IssueSectionConstraintSchema.strict()).optional(),
  compositionProfileRef: CompositionProfileRefSchema.nullable().optional(),
  reviewedTransition: ReviewedSectionTransitionSchema.optional(),
}).strict();

const DesignDnaExtractRequestSchema = z.object({
  eraId: z.string().trim().min(1).max(80).optional(),
  eraLabel: z.string().trim().min(1).max(120).optional(),
}).strict();

const DesignDnaReviewRequestSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  actorId: z.string().trim().min(1).max(120),
  reason: z.string().trim().min(1).max(500),
  expectedEraId: z.string().trim().min(1).max(80).optional(),
  expectedStateVersion: z.number().int().positive(),
}).strict();

const DesignDnaOverrideRequestSchema = z.object({
  articleId: z.string().trim().min(1).max(120).optional(),
  targetDesignEraId: z.string().trim().min(1).max(80),
  selectedDesignEraId: z.string().trim().min(1).max(80),
  selectedArchetypeId: z.string().trim().min(1).max(160),
  actorId: z.string().trim().min(1).max(120),
  reason: z.string().trim().min(1).max(500),
  overrideKind: z.enum(['re-rank-selection', 'manual-replacement', 'reject-recommendation']).optional(),
  expectedStateVersion: z.number().int().positive(),
}).strict();

function acceptsGzip(acceptEncoding: string | undefined): boolean {
  if (!acceptEncoding) return false;
  for (const part of acceptEncoding.split(',')) {
    const [encoding, ...params] = part.trim().toLowerCase().split(';');
    if (encoding?.trim() !== 'gzip') continue;
    const qParam = params.find((param) => param.trim().startsWith('q='));
    if (qParam) {
      const q = Number.parseFloat(qParam.trim().slice(2));
      if (Number.isNaN(q) || q <= 0) return false;
    }
    return true;
  }
  return false;
}

function normalizeEtagToken(token: string): string {
  const trimmed = token.trim();
  return trimmed.startsWith('W/') || trimmed.startsWith('w/') ? trimmed.slice(2).trim() : trimmed;
}

function etagMatchesIfNoneMatch(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const target = normalizeEtagToken(etag);
  for (const rawCandidate of ifNoneMatch.split(',')) {
    const candidate = rawCandidate.trim();
    if (candidate === '*') return true;
    if (normalizeEtagToken(candidate) === target) return true;
  }
  return false;
}

function sendJsonWithEtagAndGzip(
  req: express.Request,
  res: express.Response,
  payload: unknown,
  etagPrefix: string,
): void {
  const jsonBuffer = Buffer.from(JSON.stringify(payload), 'utf8');
  const contentHash = crypto.createHash('sha256').update(jsonBuffer).digest('hex').slice(0, 16);
  const etag = `"${etagPrefix}-${contentHash}"`;
  res.setHeader('Vary', 'Accept-Encoding');
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'private, no-cache');

  if (etagMatchesIfNoneMatch(req.header('if-none-match'), etag)) {
    res.status(304).end();
    return;
  }

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (acceptsGzip(req.header('accept-encoding'))) {
    res.setHeader('Content-Encoding', 'gzip');
    res.status(200);
    const gzip = createGzip();
    const source = Readable.from([jsonBuffer]);
    const handleStreamError = () => {
      if (!res.headersSent) {
        res.status(500).end();
      } else if (!res.writableEnded) {
        res.end();
      }
    };
    source.on('error', handleStreamError);
    gzip.on('error', handleStreamError);
    source.pipe(gzip).pipe(res);
    return;
  }

  res.setHeader('Content-Length', String(jsonBuffer.byteLength));
  res.status(200).end(jsonBuffer);
}

function parsePaginationQuery(
  query: express.Request['query'],
  options: { allowFields?: boolean } = {},
): { limit?: number; cursor?: string; fields?: 'summary' | 'full' } {
  let limit: number | undefined;
  if (query.limit !== undefined && query.limit !== '') {
    if (typeof query.limit !== 'string' || !/^\d+$/.test(query.limit.trim())) {
      throw new PaginationValidationError('INVALID_PAGE_LIMIT', 'limit parametresi pozitif bir tam sayı olmalıdır.');
    }
    limit = Number.parseInt(query.limit.trim(), 10);
  }

  let cursor: string | undefined;
  if (query.cursor !== undefined && query.cursor !== '') {
    if (typeof query.cursor !== 'string') {
      throw new PaginationValidationError('INVALID_CURSOR', 'Geçersiz sayfalama imleci (cursor).');
    }
    cursor = query.cursor;
  }

  let fields: 'summary' | 'full' | undefined;
  if (options.allowFields && query.fields !== undefined && query.fields !== '') {
    if (query.fields !== 'summary' && query.fields !== 'full') {
      throw new PaginationValidationError('INVALID_FIELDS', 'fields parametresi "summary" veya "full" olmalıdır.');
    }
    fields = query.fields;
  }

  return { limit, cursor, fields };
}

export interface AppServerOptions {
  approvalStore?: LocalApprovalStore;
  claimJournal?: ApprovalClaimJournal;
  artifactStore?: LocalArtifactStore;
  jobStore?: NativeJobStore;
  pairingSecret?: string;
  approvalHmacKey?: string;
  materializationWorkspace?: string;
  dataRoot?: string;
  /** Existing, explicitly provisioned private authority directory. Never initialized by HTTP. */
  executionAuthorityRoot?: string;
  readinessSnapshotLookup?: typeof projectRepository.getWorkspaceSnapshot;
  projectRepository?: ProjectRepository;
  /** Explicitly construct only the documented read API; auxiliary stores stay unloaded. */
  readOnly?: boolean;
  now?: () => number;
  nativeDiscoveryEnabled?: boolean;
  /** Bound loopback port for host and discovery origin validation (defaults to 3000 in startServer). */
  port?: number;
  /** Optional explicit per-boot capability token (defaults to a random 256-bit token). */
  localApiToken?: string;
  /** Canonical loopback origin (`http://127.0.0.1:<port>`) matching the active listening port; defaults to `http://127.0.0.1:<port|3000>` when omitted. */
  nativeDiscoveryEndpointOrigin?: string;
  /** Test seam; never configured by production callers. */
  aiSuggestionProvider?: typeof suggestArticleArchetypeWithGemini;
  /** Test seam; never configured by production callers. */
  inspectIdmlForPreview?: PreviewIssuePlanOptimizationOptions['inspectIdml'];
}

function getDefaultDataRoot(): string {
  return path.resolve(process.env.FOLIOWEAVE_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'folioweave'));
}

const LOCAL_SERVER_HOST = '127.0.0.1' as const;

export function listenLocalOnly(app: express.Express, port: number, callback?: () => void) {
  return app.listen(port, LOCAL_SERVER_HOST, callback);
}

const mutatingOperationCapabilities: Partial<Record<EditOperation['operation'], string>> = {
  replace_story_content: 'replace-story-content',
  assign_article_to_layout: 'assign-article-to-layout',
  replace_linked_asset: 'replace-linked-asset',
};

function isMutatingOperation(operation: EditOperation['operation']): boolean {
  return operation !== 'inspect_story_frames';
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function getOperationContext(
  report: NonNullable<ReturnType<typeof projectRepository.getIdmlReport>>,
  sourceSha256: string,
  knownArchetypeIds: ReadonlySet<string>,
  approvedOperationIds: ReadonlySet<string>
) {
  const resolvedFieldSnapshot = new Map<string, string | number | boolean | null>([
    ['document.fingerprint', report.documentFingerprint],
    ['document.sha256', sourceSha256],
  ]);
  for (const story of report.stories) {
    resolvedFieldSnapshot.set(`story:${story.storyId}.active`, story.isActive);
    resolvedFieldSnapshot.set(`story:${story.storyId}.storyContext`, story.storyContext);
    resolvedFieldSnapshot.set(`story:${story.storyId}.editSafety`, story.editSafety);
  }
  for (const frame of report.textFrames) {
    resolvedFieldSnapshot.set(`frame:${frame.frameId}.parentStoryId`, frame.parentStoryId);
    if (frame.bounds) {
      const boundsHash = crypto.createHash('sha256').update(canonicalJson(frame.bounds)).digest('hex');
      resolvedFieldSnapshot.set(`frame:${frame.frameId}.boundsHash`, boundsHash);
    }
  }
  return {
    fingerprint: report.documentFingerprint,
    sourceSha256,
    activeStoryIds: new Set(report.stories.filter((story) => story.isActive).map((story) => story.storyId)),
    orphanStoryIds: new Set(report.stories.filter((story) => story.storyContext === 'orphan').map((story) => story.storyId)),
    masterOnlyStoryIds: new Set(report.stories.filter((story) => story.storyContext === 'master-spread-only').map((story) => story.storyId)),
    hiddenStoryIds: new Set(report.stories.filter((story) => story.storyContext === 'hidden-only').map((story) => story.storyId)),
    unsupportedStoryIds: new Set(report.stories.filter((story) => story.editSafety === 'unsupported-read-only').map((story) => story.storyId)),
    knownFrameIds: new Set([
      ...report.textFrames.filter((frame) => frame.spreadType === 'document-spread' && frame.isVisible).map((frame) => frame.frameId),
      ...report.imageFrames.filter((frame) => frame.spreadType === 'document-spread' && frame.isVisible).map((frame) => frame.frameId),
    ]),
    knownArchetypeIds,
    approvedOperationIds,
    resolvedFieldSnapshot,
  };
}

function getCookie(req: express.Request, name: string): string | undefined {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) {
      try {
        return decodeURIComponent(value.join('='));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function expectedSourceMimeType(kind: string): string | undefined {
  switch (kind) {
    case 'pdf': return 'application/pdf';
    case 'image': return undefined;
    case 'docx': return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'idml': return 'application/vnd.adobe.indesign-idml-package';
    default: return undefined;
  }
}
const APPLICATION_RESTORE_STATE = 'application-restore-state-v1.json';

export function resolveApprovalStorePath(dataRoot: string, configuredPath?: string): string {
  const root = path.resolve(dataRoot);
  const restoreMarker = path.join(root, APPLICATION_RESTORE_STATE);
  try {
    const metadata = lstatSync(restoreMarker);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1 || (metadata.mode & 0o077) !== 0 ||
        (typeof process.getuid === 'function' && metadata.uid !== process.getuid())) throw new Error('Restored application authorization marker is unsafe');
    let marker: unknown;
    try { marker = JSON.parse(readFileSync(restoreMarker, 'utf8')); }
    catch { throw new Error('Restored application authorization marker is corrupt'); }
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) throw new Error('Restored application authorization marker is invalid');
    const value = marker as Record<string, unknown>;
    const keys = Object.keys(value).sort();
    if (keys.join('|') !== 'approvalStoreId|authorizationResetRequired|format|schemaVersion' || value.schemaVersion !== 1 ||
        value.format !== 'folioweave-restore-state-v1' || value.authorizationResetRequired !== true ||
        typeof value.approvalStoreId !== 'string' || !/^[a-f0-9-]{36}$/.test(value.approvalStoreId)) {
      throw new Error('Restored application authorization marker is invalid');
    }
    // This persistent marker intentionally overrides external paths until an operator
    // explicitly clears it after choosing a fresh, reviewed approval store.
    return path.join(root, `approval-records-restored-${value.approvalStoreId}.json`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return path.resolve(configuredPath || path.join(root, 'approval-records-v1.json'));
}

function getDefaultApprovalStorePath(dataRoot = getDefaultDataRoot()): string {
  return resolveApprovalStorePath(dataRoot, process.env.FOLIOWEAVE_APPROVAL_STORE_PATH);
}

export async function createAppServer(options: AppServerOptions = {}) {
  const repository = options.projectRepository ?? projectRepository;
  if (options.readOnly === true) return createAppServerWithRepository(options, repository);
  return withProjectWriterOperation(repository, () => createAppServerWithRepository(options, repository));
}

async function createAppServerWithRepository(options: AppServerOptions, repository: ProjectRepository) {
  const readOnly = options.readOnly === true;
  // Several auxiliary-store load/recovery paths can create or repair files. Fail
  // before any startup I/O unless this is the explicit project read-only mode or
  // this exact repository was bound by a live server lease.
  if (readOnly ? !repository.isReadOnly : !isProjectRepositoryBound(repository)) {
    throw new Error(readOnly
      ? 'PROJECT_READ_ONLY_REPOSITORY_REQUIRED'
      : 'PROJECT_WRITER_AUTHORITY_REQUIRED: createAppServer requires a leased repository');
  }
  if (!readOnly && !isProjectRepositoryBound(repository)) {
    throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED: createAppServer requires a leased repository');
  }
  const storyFlowReviewService = new StoryFlowReviewService(repository);
  const aiConsentGrants = new AIConsentGrants(options.now);
  const dataRoot = path.resolve(options.dataRoot ?? getDefaultDataRoot());
  const approvalHmacKey = readOnly ? undefined : await loadNativeApprovalKey({ envKey: options.approvalHmacKey, dataRoot });
  if (!readOnly) assertProjectRepositoryWritable(repository);
  await repository.ensureInitialized();
  if (!readOnly) assertProjectRepositoryWritable(repository);
  const writerFenceToken = readOnly ? undefined : getProjectWriterFenceToken(repository);
  const jobStore = options.jobStore ?? new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'), {
    ...(options.now ? { now: options.now } : {}),
    ...(writerFenceToken ? { fenceToken: writerFenceToken } : {}),
  });
  const artifactStore = options.artifactStore ?? new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'), {
    jobStateLookup: async (jobId) => (await jobStore.get(jobId))?.state ?? null,
    ...(writerFenceToken ? { fenceToken: writerFenceToken } : {}),
  });
  const approvalStore = options.approvalStore ?? new LocalApprovalStore(getDefaultApprovalStorePath(dataRoot), {
    now: options.now,
    ...(writerFenceToken ? { fenceToken: writerFenceToken } : {}),
  });
  const claimJournal = options.claimJournal ?? new ApprovalClaimJournal(path.join(dataRoot, 'approval-claims-v1'), {
    ...(options.now ? { now: options.now } : {}),
    approvalStorePath: approvalStore.getStoragePath(),
    ...(writerFenceToken ? { fenceToken: writerFenceToken } : {}),
  });
  // Validate every injected persistence dependency before mutating any instance's
  // binding. A late mismatch must not strand earlier stores on a partial setup.
  if (writerFenceToken) {
    assertNativeJobStoreWriterFenceBinding(jobStore, writerFenceToken);
    assertArtifactStoreWriterFenceBinding(artifactStore, writerFenceToken);
    assertApprovalStoreWriterFenceBinding(approvalStore, writerFenceToken);
    assertApprovalClaimJournalWriterFenceBinding(claimJournal, writerFenceToken);
    bindNativeJobStoreWriterFence(jobStore, writerFenceToken);
    bindArtifactStoreWriterFence(artifactStore, writerFenceToken);
    bindApprovalStoreWriterFence(approvalStore, writerFenceToken);
    bindApprovalClaimJournalWriterFence(claimJournal, writerFenceToken);
  }
  if (!readOnly) {
    await Promise.all([artifactStore.load(), jobStore.load()]);
    assertProjectRepositoryWritable(repository);
    await jobStore.recover();
    assertProjectRepositoryWritable(repository);
  }
  if (!readOnly) {
    await approvalStore.load();
    assertProjectRepositoryWritable(repository);
    await claimJournal.load();
    assertProjectRepositoryWritable(repository);
    await claimJournal.reconcileApprovalClaims({ approvalStore, jobStore });
    assertProjectRepositoryWritable(repository);
  }
  const localPairing = new LocalPairing(options.pairingSecret ?? process.env.FOLIOWEAVE_LOCAL_PAIRING_SECRET, {
    now: options.now,
  });
  const materializationWorkspace = path.resolve(options.materializationWorkspace ?? path.join(dataRoot, 'native-materializations'));
  const materializer = new NativeDerivativeMaterializer(materializationWorkspace, artifactStore, jobStore, artifactStore);
  const nativeChannel = new NativeHostChannelService({
    artifacts: artifactStore,
    jobs: jobStore,
    lookupCurrent: async (projectId) => {
      const snapshot = (options.readinessSnapshotLookup ?? repository.getWorkspaceSnapshot.bind(repository))(projectId);
      return snapshot ? { project: snapshot.project, files: snapshot.files, plans: snapshot.issuePlans } : null;
    },
    materializationWorkspace,
    now: options.now,
  });
  const nativeDiscovery = new NativeDiscoverySessionStore(path.join(dataRoot, 'native-discovery-v1', 'journal.json'), {
    now: options.now,
    enabled: options.nativeDiscoveryEnabled ?? process.env.FOLIOWEAVE_ENABLE_NATIVE_DISCOVERY === '1',
  });
  if (!readOnly) {
    await nativeDiscovery.load();
    assertProjectRepositoryWritable(repository);
  }
  const issueCompositionService = new IssueCompositionService({
    repository: {
      resolve: (request) => {
        const project = repository.getProject(request.projectId);
        const rawSourceIdml = repository.getFile(request.idmlSourceFileId);
        const sourceIdml = rawSourceIdml?.projectId === request.projectId ? rawSourceIdml : undefined;
        const sourceIdmlBytes = repository.getFileBuffer(request.idmlSourceFileId);
        const plan = repository.getIssuePlan(request.planId);
        if (!project || !sourceIdml || !sourceIdmlBytes || !plan) return undefined;
        const articles = request.articles.map((item) => {
          const rawSourceDocx = repository.getFile(item.docxFileId);
          const sourceDocx = rawSourceDocx?.projectId === request.projectId ? rawSourceDocx : undefined;
          const article = repository.getArticle(item.articleId);
          const sourceDocxBytes = repository.getFileBuffer(item.docxFileId);
          return sourceDocx && article && sourceDocxBytes ? { article, sourceDocx, sourceDocxBytes } : undefined;
        });
        const resolvedArticles = articles.filter((item): item is NonNullable<typeof item> => item !== undefined);
        if (resolvedArticles.length !== articles.length) return undefined;
        return { project, sourceIdml, sourceIdmlBytes, articles: resolvedArticles, plan };
      },
      findCompositionByRequestDigest: (projectId, requestDigest) => repository.findCompositionByRequestDigest(projectId, requestDigest),
      findCompositionByJobId: (jobId) => repository.findCompositionByJobId(jobId),
      saveIssueComposition: (record) => repository.saveIssueComposition(record),
    },
    artifacts: artifactStore,
    jobs: jobStore,
    compose: async ({ request, sourceIdmlBytes, articles, compiledArticles }) => {
      if (request.producer === 'overflow-safe-v1') {
        if (articles.length !== 1) throw new Error('OVERFLOW_PROFILE_SINGLE_ARTICLE_ONLY');
        const result = await composeOverflowSafeV1({ request, sourceIdmlBytes,
          article: articles[0]!.article, sourceDocxBytes: articles[0]!.sourceDocxBytes });
        return {
          bytes: result.buffer, warnings: result.warnings, overset: 'not-measured',
          nativeLayoutVerified: false, classification: 'structurally-composed',
          structuralValidationReport: result.structuralValidationReport,
          producerBinding: result.producerBinding,
        };
      }
      const resolvedCompiled = compiledArticles ?? await Promise.all(
        articles.map(({ article, sourceDocxBytes }, index) =>
          validateAndResolveCompiledArticle({
            article,
            sourceDocxBytes,
            requested: request.articles[index]!,
            capabilities: request.capabilities,
          }),
        ),
      );
      const replacements = resolvedCompiled.map((item) => ({
        storyId: item.targetStoryId,
        paragraphs: item.paragraphs,
      }));
      const { result, sourceSession, outputSession } = await composeIdmlStoriesWithSessions({ source: sourceIdmlBytes, replacements });
      const qc = await validateIssueCompositionOutput(sourceIdmlBytes, result.buffer, replacements, { sourceSession, outputSession });
      return {
        bytes: result.buffer, warnings: result.warnings, overset: result.overset,
        nativeLayoutVerified: result.nativeLayoutVerified, classification: qc.status === 'passed' ? 'structurally-composed' : 'composition-incomplete',
        structuralValidationReport: qc,
      };
    },
    now: options.now ? () => new Date(options.now!()) : undefined,
  });

  if (options.port !== undefined && (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535)) {
    throw new Error('Server port must be an integer between 1 and 65535');
  }
  const localApiToken = options.localApiToken ?? generateLocalApiToken();
  if (!isWellFormedLocalApiToken(localApiToken)) {
    throw new Error('localApiToken must be a high-entropy URL-safe capability token');
  }
  const discoveryDisabled = { nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false } as const;
  const parsedConfiguredLoopbackOrigin = options.nativeDiscoveryEndpointOrigin !== undefined
    ? parseCanonicalLoopbackOrigin(options.nativeDiscoveryEndpointOrigin)
    : null;
  if (options.nativeDiscoveryEndpointOrigin !== undefined && !parsedConfiguredLoopbackOrigin) {
    throw new Error('native discovery endpoint must be an explicit numeric-loopback origin');
  }
  const explicitPortOrigin = options.port !== undefined ? `http://${LOCAL_SERVER_HOST}:${options.port}` : undefined;
  const configuredLoopbackOrigin = parsedConfiguredLoopbackOrigin?.origin ?? explicitPortOrigin;
  const discoveryEndpointOrigin = configuredLoopbackOrigin ?? 'http://127.0.0.1:3000';
  const resolveExpectedOrigin = (req: express.Request): string | undefined => {
    if (configuredLoopbackOrigin) return configuredLoopbackOrigin;
    if (req.path.startsWith('/api/native-discovery/') || req.path === '/api/local-identity/status') {
      return discoveryEndpointOrigin;
    }
    const socketPort = req.socket?.localPort;
    return typeof socketPort === 'number' && Number.isInteger(socketPort) && socketPort >= 1 && socketPort <= 65_535
      ? `http://${LOCAL_SERVER_HOST}:${socketPort}`
      : undefined;
  };
  const isBearerNativeCallbackRoute = (req: express.Request): boolean =>
    (req.path.toLowerCase() === '/api/native-channel/report' && req.method === 'POST') ||
    (req.path.toLowerCase() === '/api/native-discovery/report' && (req.method === 'POST' || req.method === 'OPTIONS'));
  const isBrowserNavigableDownloadRoute = (req: express.Request): boolean =>
    req.method === 'GET' && (
      /^\/api\/files\/[^/]+\/download$/i.test(req.path) ||
      /^\/api\/artifacts\/[^/]+\/download$/i.test(req.path) ||
      /^\/api\/issue-plans\/[^/]+\/export$/i.test(req.path)
    );
  const isStandardLoopbackApiRequest = (req: express.Request): boolean => {
    const expectedOrigin = resolveExpectedOrigin(req);
    return isSafeLocalLoopbackRequest(req, {
      policy: 'standard-api',
      requireHost: true,
      ...(expectedOrigin ? { expectedOrigin } : {}),
    });
  };
  const isSameOriginLoopbackBrowserRequest = (req: express.Request): boolean => {
    const expectedOrigin = resolveExpectedOrigin(req);
    return isSafeLocalLoopbackRequest(req, {
      policy: 'same-origin-browser',
      ...(expectedOrigin ? { expectedOrigin } : {}),
    });
  };
  const isSupportedDownloadRequest = (req: express.Request): boolean => {
    const expectedOrigin = resolveExpectedOrigin(req);
    return isSafeLocalLoopbackRequest(req, {
      policy: 'source-download',
      ...(expectedOrigin ? { expectedOrigin } : {}),
    });
  };
  const isDiscoveryRequest = (req: express.Request): boolean =>
    isSafeLocalLoopbackRequest(req, {
      policy: 'discovery-mutation',
      expectedOrigin: discoveryEndpointOrigin,
    });
  const isDiscoveryStatusReadRequest = (req: express.Request): boolean =>
    isSafeLocalLoopbackRequest(req, {
      policy: 'discovery-status-read',
      expectedOrigin: discoveryEndpointOrigin,
    });

  const app = express();
  app.locals.localApiToken = localApiToken;
  app.locals.resolveExpectedOrigin = resolveExpectedOrigin;
  app.locals.readOnly = readOnly;
  const assertWritable = () => {
    if (!readOnly) assertProjectRepositoryWritable(repository);
  };
  const wrappedWriterHandlers = new WeakSet<express.RequestHandler>();
  const wrapWriterRoute = (handler: express.RequestHandler): express.RequestHandler => {
    if (readOnly || wrappedWriterHandlers.has(handler)) return handler;
    const wrapped: express.RequestHandler = (req, res, next) => {
      void withProjectWriterOperation(repository, async () => {
        await handler(req, res, next);
      }).catch((error: unknown) => {
        if (res.headersSent || res.destroyed) return;
        if (isProjectWriterAuthorityError(error)) {
          res.status(503).json({ error: error.message });
          return;
        }
        next(error);
      });
    };
    wrappedWriterHandlers.add(wrapped);
    return wrapped;
  };
  if (!readOnly) {
    const routeMethods = ['get', 'post', 'put', 'patch', 'delete', 'options', 'all'] as const;
    for (const method of routeMethods) {
      const original = app[method].bind(app) as (...args: unknown[]) => express.Express;
      (app as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
        if (method === 'get' && args.length === 1) {
          return original(...args);
        }
        if (args.length >= 2) {
          const lastIndex = args.length - 1;
          const last = args[lastIndex];
          if (typeof last === 'function' && !wrappedWriterHandlers.has(last as express.RequestHandler)) {
            const wrappedArgs = [...args];
            wrappedArgs[lastIndex] = wrapWriterRoute(last as express.RequestHandler);
            return original(...wrappedArgs);
          }
        }
        return original(...args);
      };
    }
  }
  app.use((req, res, next) => {
    const normalizedPath = req.path.toLowerCase();
    if (normalizedPath !== '/api' && !normalizedPath.startsWith('/api/')) return next();
    res.setHeader('Cache-Control', 'no-store');
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED' });
    }
    if (!isBearerNativeCallbackRoute(req)) {
      if (countRawHeaderOccurrences(req.rawHeaders, LOCAL_API_TOKEN_HEADER_LOWER) > 1) {
        return res.status(403).json({ error: 'LOCAL_API_TOKEN_REQUIRED' });
      }
      const headerToken = req.headers[LOCAL_API_TOKEN_HEADER_LOWER];
      const validHeaderToken = isValidLocalApiToken(headerToken, localApiToken);
      const validDownloadCookieToken = !validHeaderToken && isBrowserNavigableDownloadRoute(req) &&
        isValidLocalApiToken(getCookie(req, LOCAL_API_TOKEN_COOKIE), localApiToken);
      if (!validHeaderToken && !validDownloadCookieToken) {
        return res.status(403).json({ error: 'LOCAL_API_TOKEN_REQUIRED' });
      }
    }
    return next();
  });
  if (readOnly) {
    const readOnlyApiRoutes: ReadonlyArray<[string, RegExp]> = [
      ['GET', /^\/api\/health$/], ['GET', /^\/api\/projects$/], ['GET', /^\/api\/projects\/[^/]+$/],
      ['GET', /^\/api\/projects\/[^/]+\/overview$/],
      ['GET', /^\/api\/projects\/[^/]+\/files$/],
      ['GET', /^\/api\/projects\/[^/]+\/articles$/],
      ['GET', /^\/api\/projects\/[^/]+\/articles\/[^/]+$/],
      ['GET', /^\/api\/projects\/[^/]+\/idml-reports$/],
      ['GET', /^\/api\/projects\/[^/]+\/idml-reports\/[^/]+$/],
      ['GET', /^\/api\/projects\/[^/]+\/issue-plans$/],
      ['GET', /^\/api\/projects\/[^/]+\/compositions$/],
      ['GET', /^\/api\/files\/[^/]+\/inspection$/], ['GET', /^\/api\/files\/[^/]+\/articles$/],
      ['GET', /^\/api\/files\/[^/]+\/download$/], ['GET', /^\/api\/artifacts\/[^/]+\/download$/],
      ['GET', /^\/api\/compositions\/[^/]+$/], ['GET', /^\/api\/issue-plans\/[^/]+$/],
      ['GET', /^\/api\/issue-plans\/[^/]+\/export$/], ['GET', /^\/api\/render-jobs$/],
      ['GET', /^\/api\/local-identity\/status$/], ['GET', /^\/api\/native-discovery\/operator-status$/],
      ['GET', /^\/api\/native-discovery\/sessions$/], ['GET', /^\/api\/native-discovery\/sessions\/[^/]+$/],
      ['GET', /^\/api\/native-channel\/sessions\/[^/]+$/], ['GET', /^\/api\/ai\/disclosure$/],
    ];
    app.use((req, res, next) => {
      if (!req.path.startsWith('/api/')) return next();
      if (readOnlyApiRoutes.some(([method, route]) => req.method === method && route.test(req.path))) return next();
      return res.status(403).json({ error: 'READ_ONLY_SERVER_ROUTE_NOT_SUPPORTED' });
    });
  }
  app.post('/api/native-channel/report', express.raw({ type: 'application/json', limit: MAX_CHANNEL_REPORT_BYTES }), wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const disabled = { nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false, nativeCommandDispatches: 0 as const };
    if (!isStandardLoopbackApiRequest(req)) return res.status(403).json({ error: 'LOCAL_CHANNEL_HOST_ORIGIN_REQUIRED', ...disabled });
    if (!req.is('application/json')) return res.status(415).json({ error: 'NATIVE_CHANNEL_JSON_REQUIRED', ...disabled });
    const authorization = req.get('authorization');
    const bearer = authorization && /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization)?.[1];
    const rawBody = Buffer.isBuffer(req.body) ? req.body as Buffer : Buffer.alloc(0);
    try {
      assertWritable();
      const result = await nativeChannel.accept(bearer, rawBody);
      if (result.status === 'accepted-untrusted') return res.status(200).json({ ...result, ...disabled });
      return res.status(409).json({ error: 'NATIVE_CHANNEL_REPORT_REFUSED', reason: result.reason, ...disabled });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(409).json({ error: 'NATIVE_CHANNEL_REPORT_REFUSED', reason: 'channel-session-unavailable', ...disabled });
    }
  }));
  const operatorCapabilities = { nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false } as const;
  app.get('/api/native-discovery/operator-status', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryStatusReadRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...operatorCapabilities });
    const candidateRoot = path.resolve(process.cwd(), 'tools/native-inspector/discovery-candidate');
    const reviewedHashes = { manifest: 'a7114aa1aa64229e214883555d9b110370d4666527524728f63730371852abf7',
      index: '6bca57f677183bf40dfef52b0b9cdf96b156c3847af4862ef0ec706b5129e19a',
      mainJs: '8991a59a9938845d32bf7fdf304207e40030aa5a9aac586d0a813f21d6409f54' };
    let candidateInventoryMatches = false;
    try {
      const [manifest, index, mainJs] = await Promise.all(['manifest.json', 'index.html', 'main.js'].map((file) => readFile(path.join(candidateRoot, file))));
      const current = { manifest: crypto.createHash('sha256').update(manifest).digest('hex'), index: crypto.createHash('sha256').update(index).digest('hex'),
        mainJs: crypto.createHash('sha256').update(mainJs).digest('hex') };
      candidateInventoryMatches = Object.keys(reviewedHashes).every((key) => current[key as keyof typeof current] === reviewedHashes[key as keyof typeof reviewedHashes]);
    } catch { candidateInventoryMatches = false; }
    return res.json({ serverReady: true, discoveryEnabled: nativeDiscovery.enabled, activationReady: await nativeDiscovery.activationReady(),
      endpoint: `${discoveryEndpointOrigin}/api/native-discovery/report`,
      expectedHostVersion: '21.6.0', expectedUxpVersion: 'uxp-9.3.0-local',
      candidateId: 'com.folioweave.native-host-discovery-candidate',
      reviewedCandidateRevision: '2e311e722dece1fb4006279a03986bb22c1c4772',
      candidateSha256: reviewedHashes, candidateInventoryMatches,
      hostValuesAreExpectedClaims: true, nativeCapabilities: operatorCapabilities, ...operatorCapabilities });
  });
  app.get('/api/native-discovery/sessions', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryStatusReadRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...operatorCapabilities });
    if (!localPairing.authenticate(getCookie(req, 'folio_local_session'))) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...operatorCapabilities });
    try { return res.json({ sessions: await nativeDiscovery.list(), ...operatorCapabilities }); }
    catch { return res.status(503).json({ error: 'NATIVE_DISCOVERY_STATUS_UNAVAILABLE', reason: 'discovery-queue-or-store-unavailable', ...operatorCapabilities }); }
  });
  app.options('/api/native-discovery/report', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(405).json({ error: 'NATIVE_DISCOVERY_PREFLIGHT_NOT_SUPPORTED', ...discoveryDisabled });
  });
  app.post('/api/native-discovery/report', (req, res, next) => {
    express.raw({ type: 'application/json', limit: 8 * 1024 })(req, res, (error) => {
      if (!error) return next();
      if (!isDiscoveryRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_HOST_ORIGIN_REQUIRED', ...discoveryDisabled });
      const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('authorization') ?? '')?.[1];
      const code = typeof error === 'object' && error !== null ? (error as { type?: unknown }).type : undefined;
      const uncertain = code === 'request.aborted' || code === 'request.size.invalid';
      const handleReject = async () => {
        assertWritable();
        await nativeDiscovery.rejectInput(bearer, uncertain, req.ip || 'loopback');
        if (!res.headersSent && !res.destroyed) {
          res.status(code === 'entity.too.large' ? 413 : 400).json({ error: 'NATIVE_DISCOVERY_REPORT_REFUSED', reason: uncertain ? 'discovery-outcome-uncertain' : 'discovery-report-invalid', ...discoveryDisabled });
        }
      };
      const operation = readOnly ? handleReject() : withProjectWriterOperation(repository, handleReject);
      void operation.catch((rejectError: unknown) => {
        if (res.headersSent || res.destroyed) return;
        if (isProjectWriterAuthorityError(rejectError)) {
          res.status(503).json({ error: rejectError.message });
          return;
        }
        res.status(code === 'entity.too.large' ? 413 : 400).json({ error: 'NATIVE_DISCOVERY_REPORT_REFUSED', reason: uncertain ? 'discovery-outcome-uncertain' : 'discovery-report-invalid', ...discoveryDisabled });
      });
    });
  }, wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_HOST_ORIGIN_REQUIRED', ...discoveryDisabled });
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.get('authorization') ?? '')?.[1];
    if (!req.is('application/json')) {
      assertWritable();
      await nativeDiscovery.rejectInput(bearer, false, req.ip || 'loopback');
      return res.status(415).json({ error: 'NATIVE_DISCOVERY_JSON_REQUIRED', ...discoveryDisabled });
    }
    const raw = Buffer.isBuffer(req.body) ? req.body as Buffer : Buffer.alloc(0);
    assertWritable();
    const result = await nativeDiscovery.accept(bearer, raw, req.ip || 'loopback');
    return result.status === 'accepted-untrusted' ? res.status(200).json({ ...result, transportObserved: true, hostVersionEvidence: 'CLAIMED', nativeDocumentInspection: 'NOT PERFORMED', nativeProof: 'NOT AVAILABLE' })
      : res.status(409).json({ error: 'NATIVE_DISCOVERY_REPORT_REFUSED', reason: result.reason, ...discoveryDisabled });
  }));
  app.use(express.json({
    limit: '5mb',
    verify: captureRawBodyText,
  }));
  app.get('/api/ai/disclosure', (_req, res) => res.json({ provider: 'Google Gemini API', purpose: AI_CONSENT_PURPOSE, scope: AI_CONSENT_SCOPE, retention: AI_CONSENT_RETENTION, disclosureVersion: 'gemini-minimized-v1' }));
  app.post('/api/native-discovery/activation', wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...discoveryDisabled });
    if (process.env.FOLIOWEAVE_ENABLE_NATIVE_DISCOVERY !== '1' && options.nativeDiscoveryEnabled !== true) return res.status(403).json({ error: 'NATIVE_DISCOVERY_DISABLED', ...discoveryDisabled });
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...discoveryDisabled });
    const keys = ['expectedHostVersion', 'expectedUxpVersion', 'confirmZeroDocumentDiscovery'];
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length !== keys.length ||
      Object.keys(req.body).some((key) => !keys.includes(key)) || typeof req.body.expectedHostVersion !== 'string' ||
      typeof req.body.expectedUxpVersion !== 'string' || req.body.confirmZeroDocumentDiscovery !== true) {
      return res.status(400).json({ error: 'EXPLICIT_ZERO_DOCUMENT_DISCOVERY_CONFIRMATION_REQUIRED', ...discoveryDisabled });
    }
    const versionPattern = /^\d+\.\d+(?:\.\d+){0,2}$/;
    if (req.body.expectedHostVersion.length < 1 || req.body.expectedHostVersion.length > 32 ||
        req.body.expectedUxpVersion.length < 1 || req.body.expectedUxpVersion.length > 32 ||
        !versionPattern.test(req.body.expectedHostVersion) || !UxpRuntimeVersionSchema.safeParse(req.body.expectedUxpVersion).success) {
      return res.status(400).json({ error: 'NATIVE_DISCOVERY_VERSION_FORMAT_INVALID', ...discoveryDisabled });
    }
    try {
      assertWritable();
      const ticket = await nativeDiscovery.activate(req.body.expectedHostVersion, req.body.expectedUxpVersion);
      return res.status(201).json({ ticket, classification: 'uxp-transport-discovery-untrusted-v1', transportStatus: 'not-observed',
        hostVersionEvidence: 'CLAIMED', nativeDocumentInspection: 'NOT PERFORMED', nativeProof: 'NOT AVAILABLE', ...discoveryDisabled });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      const safeReasons = new Set(['discovery-disabled-or-journal-unavailable', 'discovery-activation-rate-limited', 'discovery-journal-write-failed', 'discovery-capacity-reached', 'discovery-session-unresolved', 'discovery-journal-unavailable', 'discovery-activation-lock-unavailable']);
      const reason = error instanceof Error && safeReasons.has(error.message) ? error.message : 'discovery-activation-failed';
      return res.status(409).json({ error: 'NATIVE_DISCOVERY_ACTIVATION_REFUSED', reason, ...discoveryDisabled });
    }
  }));
  app.post('/api/native-discovery/sessions/:sessionId/revoke', wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...discoveryDisabled });
    if (!localPairing.authenticate(getCookie(req, 'folio_local_session'))) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...discoveryDisabled });
    try {
      assertWritable();
      const revoked = await nativeDiscovery.revoke(req.params.sessionId);
      return revoked ? res.json({ revoked: true, ...discoveryDisabled }) : res.status(409).json({ error: 'NATIVE_DISCOVERY_SESSION_NOT_REVOCABLE', ...discoveryDisabled });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(503).json({ error: 'NATIVE_DISCOVERY_REVOCATION_UNAVAILABLE', reason: 'discovery-queue-or-store-unavailable', ...discoveryDisabled });
    }
  }));
  app.get('/api/native-discovery/sessions/:sessionId', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryStatusReadRequest(req)) return res.status(403).json({ error: 'NATIVE_DISCOVERY_OWNER_ORIGIN_REQUIRED', ...discoveryDisabled });
    if (!localPairing.authenticate(getCookie(req, 'folio_local_session'))) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...discoveryDisabled });
    try {
      const status = await nativeDiscovery.status(req.params.sessionId);
      return status ? res.json({ session: status, transportStatus: status.state === 'accepted-untrusted' ? 'observed' : 'not-observed',
        hostVersionEvidence: 'CLAIMED', nativeDocumentInspection: 'NOT PERFORMED', nativeProof: 'NOT AVAILABLE', ...discoveryDisabled })
        : res.status(404).json({ error: 'NATIVE_DISCOVERY_SESSION_NOT_FOUND', ...discoveryDisabled });
    } catch {
      return res.status(503).json({ error: 'NATIVE_DISCOVERY_STATUS_UNAVAILABLE', reason: 'discovery-queue-or-store-unavailable', ...discoveryDisabled });
    }
  });
  const channelIssueAttempts = new Map<string, { startedAt: number; count: number }>();
  app.post('/api/native-channel/pilot-activation', wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const disabled = { nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false };
    if (!isStandardLoopbackApiRequest(req)) return res.status(403).json({ error: 'LOCAL_CHANNEL_OWNER_ORIGIN_REQUIRED', ...disabled });
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...disabled });
    const allowedKeys = ['jobId', 'expectedHostVersion', 'expectedUxpVersion', 'confirmReadOnly'];
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).length !== allowedKeys.length ||
        Object.keys(req.body).some((key) => !allowedKeys.includes(key)) || typeof req.body.jobId !== 'string' ||
        typeof req.body.expectedHostVersion !== 'string' || typeof req.body.expectedUxpVersion !== 'string' || req.body.confirmReadOnly !== true) {
      return res.status(400).json({ error: 'EXPLICIT_ONE_READ_ONLY_PILOT_CONFIRMATION_REQUIRED', ...disabled });
    }
    const now = (options.now ?? Date.now)();
    const attempt = channelIssueAttempts.get(identity.actorId);
    if (!attempt || now - attempt.startedAt >= 60_000) channelIssueAttempts.set(identity.actorId, { startedAt: now, count: 1 });
    else if (attempt.count >= 5) return res.status(429).json({ error: 'CHANNEL_PAIRING_RATE_LIMITED', ...disabled });
    else attempt.count += 1;
    try {
      assertWritable();
      const ticket = await nativeChannel.issue(req.body.jobId, req.body.expectedHostVersion, req.body.expectedUxpVersion);
      return res.status(201).json({
        ticket,
        classification: 'owner-issued-one-read-only-pilot-activation',
        identityClaim: 'configured-local-secret-possession-only',
        activationScopeDigest: ticket.activationScopeDigest,
        nativeInspectionAvailable: false,
        nativeMutationEnabled: false,
        nativeProofAllowed: false,
      });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(409).json({ error: 'NATIVE_CHANNEL_SESSION_REFUSED', ...disabled });
    }
  }));

  app.post('/api/native-channel/sessions/:sessionId/revoke', wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const disabled = { nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false };
    if (!isStandardLoopbackApiRequest(req)) return res.status(403).json({ error: 'LOCAL_CHANNEL_OWNER_ORIGIN_REQUIRED', ...disabled });
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...disabled });
    const jobId = req.body?.jobId;
    try {
      assertWritable();
      const revoked = await nativeChannel.revoke(jobId, req.params.sessionId);
      return revoked ? res.json({ revoked: true, ...disabled }) : res.status(409).json({ error: 'CHANNEL_SESSION_NOT_REVOCABLE', ...disabled });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(409).json({ error: 'CHANNEL_SESSION_NOT_REVOCABLE', ...disabled });
    }
  }));

  app.get('/api/native-channel/sessions/:jobId', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const disabled = { nativeInspectionAvailable: false, nativeMutationEnabled: false, nativeProofAllowed: false };
    if (!isStandardLoopbackApiRequest(req)) return res.status(403).json({ error: 'LOCAL_CHANNEL_OWNER_ORIGIN_REQUIRED', ...disabled });
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', ...disabled });
    const status = await nativeChannel.status(req.params.jobId);
    if (!status) return res.status(404).json({ error: 'CHANNEL_SESSION_NOT_FOUND', ...disabled });
    return res.json(status);
  });

  // Synthetic readiness only. The route resolves IDs through current application state,
  // requires a paired same-origin loopback session, and never enables native inspection or mutation.
  app.post('/api/native-readiness', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginLoopbackBrowserRequest(req)) return res.status(403).json({ error: 'LOCAL_READINESS_ORIGIN_REQUIRED', nativeInspectionAvailable: false, nativeMutationEnabled: false });
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', nativeInspectionAvailable: false, nativeMutationEnabled: false });
    let readinessJobResult: Awaited<ReturnType<NativeJobStore['get']>> = null;
    let syntheticPilotEvidence: Record<string, unknown> | undefined;
    const catalog = new TrustedNativeCatalog({
      artifacts: artifactStore,
      jobs: jobStore,
      lookupCurrent: async (projectId) => {
        const snapshot = (options.readinessSnapshotLookup ?? repository.getWorkspaceSnapshot.bind(repository))(projectId);
        return snapshot ? { project: snapshot.project, files: snapshot.files, plans: snapshot.issuePlans } : null;
      },
      dispatch: async (resolution) => {
        if (identity.expiresAt <= new Date((options.now ?? Date.now)()).toISOString()) throw new Error('Paired local session expired before dispatch');
        await inspectIdmlBuffer(resolution.sourceBytes, { fileId: resolution.fileId, fileName: 'trusted-source.idml' });
        const derivativeDigest = crypto.createHash('sha256').update(canonicalJson({ purpose: 'native-readiness-derivative-v1', requestDigest: resolution.requestDigest })).digest('hex');
        const derivativeKey = `readiness-derivative:${derivativeDigest}`;
        let derivativeJob = await jobStore.findIdempotent(resolution.projectId, derivativeKey);
        if (!derivativeJob) derivativeJob = await jobStore.create({
          projectId: resolution.projectId, idempotencyKey: derivativeKey, requestDigest: derivativeDigest, mode: 'inspect',
          documentId: resolution.fileId, sourceArtifactId: resolution.sourceArtifactId, sourceSha256: resolution.sourceSha256,
          issuePlanId: resolution.issuePlanId, issuePlanVersion: resolution.issuePlanVersion,
        });
        if (derivativeJob.requestDigest !== derivativeDigest) throw new Error('Derivative job idempotency conflict');
        if (derivativeJob.state === 'queued') {
          derivativeJob = await jobStore.transition(derivativeJob.jobId, 'running');
          const derivative = await artifactStore.putDerivative({ projectId: resolution.projectId, sourceArtifactId: resolution.sourceArtifactId,
            jobId: derivativeJob.jobId, bytes: resolution.sourceBytes, validationStatus: 'structural', cleanupEligible: false });
          derivativeJob = await jobStore.transition(derivativeJob.jobId, 'succeeded', { resultArtifactIds: [derivative.artifactId] });
        }
        if (derivativeJob.state !== 'succeeded' || derivativeJob.resultArtifactIds?.length !== 1) throw new Error('Derivative job is incomplete or uncertain; reconciliation required');
        const derivativeId = derivativeJob.resultArtifactIds[0]!;
        const derivativeMeta = await artifactStore.get(derivativeId);
        if (!derivativeMeta || derivativeMeta.kind !== 'derivative' || derivativeMeta.jobId !== derivativeJob.jobId) throw new Error('Derivative artifact lineage unavailable');

        let readinessJob = await jobStore.findIdempotent(resolution.projectId, req.body.idempotencyKey);
        if (!readinessJob) readinessJob = await jobStore.create({ projectId: resolution.projectId, idempotencyKey: req.body.idempotencyKey,
          requestDigest: resolution.requestDigest, mode: 'inspect', documentId: resolution.fileId, sourceArtifactId: resolution.sourceArtifactId,
          sourceSha256: resolution.sourceSha256, issuePlanId: resolution.issuePlanId, issuePlanVersion: resolution.issuePlanVersion });
        if (readinessJob.requestDigest !== resolution.requestDigest || readinessJob.state !== 'queued') throw new Error('Readiness request is already active or completed; automatic replay is refused');
        readinessJob = await jobStore.transition(readinessJob.jobId, 'running');

        let workerDispatched = false;
        try {
          const latest = await catalog.resolve(req.body);
          if (latest.requestDigest !== resolution.requestDigest) throw new Error('Catalog identity changed before worker handoff');
          const materialized = await materializer.materialize(derivativeId);
          const lockRoot = path.join(dataRoot, 'native-worker');
          await mkdir(lockRoot, { recursive: true, mode: 0o700 });
          const lockRootStat = await lstat(lockRoot);
          if (!lockRootStat.isDirectory() || lockRootStat.isSymbolicLink() || (lockRootStat.mode & 0o077) !== 0) throw new Error('Worker lock directory is unsafe');
          const receipt = await runSyntheticReadinessWorker({ jobId: readinessJob.jobId, scope: {
            projectId: resolution.projectId, documentId: resolution.fileId,
            sourceArtifactId: resolution.sourceArtifactId, sourceSha256: resolution.sourceSha256,
            derivativeArtifactId: derivativeId, issuePlanId: resolution.issuePlanId,
            issuePlanVersion: resolution.issuePlanVersion, catalogRequestDigest: resolution.requestDigest,
          }, materialization: materialized, deadlineMs: 15_000 }, {
            lockPath: path.join(lockRoot, 'worker.lock'),
            now: options.now,
            onLifecycle: async (event) => {
              if (event.requestId !== readinessJob?.jobId) throw new Error('Worker IPC request ID does not match the durable readiness job');
              const phaseByEvent = { locked: 'starting', ready: 'ready', running: 'dispatched', 'cancellation-requested': 'cancellation-requested', 'termination-acknowledged': 'termination-acknowledged', 'response-received': 'response-received', exited: 'worker-exited', 'unknown-outcome': 'unknown-outcome' } as const;
              if (event.state === 'refused') return;
              const phase = phaseByEvent[event.state];
              if (readinessJob?.workerSession?.phase === phase) return;
              if (!readinessJob) throw new Error('Readiness job disappeared before lifecycle persistence');
              const updated = await jobStore.recordWorkerLifecycle(readinessJob.jobId, {
                workerKind: 'synthetic-readiness', sessionId: event.sessionId, ...(event.childPid ? { childPid: event.childPid } : {}),
                requestDigest: event.requestDigest, nonceDigest: event.nonceDigest, phase, deadlineAt: event.deadlineAt,
                updatedAt: event.occurredAt, hostContacted: false, ...(event.terminationAcknowledged !== undefined ? { terminationAcknowledged: event.terminationAcknowledged } : {}),
                ...(event.exitCode !== undefined && event.exitCode !== null ? { exitCode: event.exitCode } : {}), ...(event.exitSignal ? { exitSignal: event.exitSignal } : {}), ...(event.responseDigest ? { responseDigest: event.responseDigest } : {}),
              });
              readinessJob = updated;
              // The worker emits this event immediately before stdin.end(frame). If persistence
              // fails here, the request has not been handed to the child and is definitely unsent.
              if (event.state === 'running') workerDispatched = true;
            },
          });
          readinessJob = await jobStore.transition(readinessJob.jobId, 'succeeded');
          readinessJobResult = readinessJob;
          const sourceMeta = await artifactStore.get(resolution.sourceArtifactId);
          const derivativeMeta = await artifactStore.get(derivativeId);
          if (!sourceMeta || !derivativeMeta || !readinessJob.workerSession || readinessJob.workerSession.phase !== 'worker-exited') {
            throw new Error('Synthetic pilot evidence is incomplete; reconciliation required');
          }
          syntheticPilotEvidence = {
            classification: 'synthetic-structural-idml-not-native-validated',
            project: { projectId: resolution.projectId },
            source: { fileId: resolution.fileId, artifactId: sourceMeta.artifactId, sha256: sourceMeta.sha256, sizeBytes: sourceMeta.sizeBytes },
            issuePlan: { planId: resolution.issuePlanId, version: resolution.issuePlanVersion, digest: resolution.issuePlanDigest },
            readinessJobId: readinessJob.jobId,
            derivative: { artifactId: derivativeMeta.artifactId, sha256: derivativeMeta.sha256, sizeBytes: derivativeMeta.sizeBytes },
            materialization: { materializationId: materialized.materializationId, path: materialized.absolutePath, sha256: materialized.sha256,
              sizeBytes: materialized.sizeBytes, device: materialized.device, inode: materialized.inode, linkCount: materialized.linkCount },
            worker: { phase: readinessJob.workerSession.phase, hostContacted: readinessJob.workerSession.hostContacted,
              exitCode: readinessJob.workerSession.exitCode, responseDigest: readinessJob.workerSession.responseDigest },
          };
          return { job: readinessJob, receipt };
        } catch (error) {
          const session = await jobStore.get(readinessJob.jobId);
          if (workerDispatched && session?.state === 'running') {
            let uncertain = session.workerSession;
            if (uncertain && uncertain.phase !== 'unknown-outcome') uncertain = await jobStore.recordWorkerLifecycle(readinessJob.jobId, {
              ...uncertain, phase: 'unknown-outcome', updatedAt: new Date((options.now ?? Date.now)()).toISOString(), hostContacted: false,
            }).then((job) => job.workerSession);
            await jobStore.transition(readinessJob.jobId, 'unknown-outcome');
            if (uncertain) await jobStore.recordWorkerLifecycle(readinessJob.jobId, {
              ...uncertain, phase: 'reconciliation-required', updatedAt: new Date((options.now ?? Date.now)()).toISOString(), hostContacted: false,
            });
            await jobStore.transition(readinessJob.jobId, 'reconciliation-required');
          } else if (session?.state === 'running') await jobStore.transition(readinessJob.jobId, 'failed', { failureCode: 'worker-not-dispatched' });
          throw error;
        }
      },
    });
    try {
      assertWritable();
      const result = await catalog.dispatch(req.body);
      return res.status(result.status === 'existing-job' ? 200 : 201).json({ ...result,
        ...(readinessJobResult ? { job: readinessJobResult } : {}), ...(syntheticPilotEvidence ? { syntheticPilotEvidence } : {}),
        nativeInspectionAvailable: false, nativeMutationEnabled: false });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(409).json({ error: 'NATIVE_READINESS_REFUSED', nativeInspectionAvailable: false, nativeMutationEnabled: false });
    }
  });

  // 1. GET /api/health
  app.get('/api/health', async (_req, res) => {
    const aiStatus = getAIProviderStatus();
    const dryCaps = await dryRunAdapter.capabilities();
    const indesignCaps = await indesignAdapter.capabilities();
    res.json({
      status: 'ok',
      phase: 'Phase A.5 — Reliability, Security & Real-Document Readiness',
      storageMode: 'local-durable-projects-sources-and-artifacts',
      deploymentScope: 'loopback-single-user-dev-only',
      localPairingEnabled: localPairing.enabled,
      nativeMutationEnabled: false,
      jobRecoveryDiagnostics: jobStore.getRecoveryDiagnostics(),
      approvalClaimDiagnostics: claimJournal.getRecoveryDiagnostics(),
      securityNotice:
        'Yerel eşleştirme sırrı yalnızca bu iş istasyonunda açıkça yapılandırıldığında onay kaydı oluşturabilir. Yerel belge değişikliği bu sürümde devre dışıdır.',
      aiProvider: aiStatus,
      renderers: [
        {
          id: dryRunAdapter.id,
          label: dryRunAdapter.label,
          capabilities: dryCaps,
          connected: true,
        },
        {
          id: indesignAdapter.id,
          label: indesignAdapter.label,
          capabilities: indesignCaps,
          connected: false,
          reason: 'Yerel Adobe InDesign UXP köprüsü henüz bağlı değil (Faz D).',
        },
      ],
    });
  });

  // 2. GET /api/projects
  app.get('/api/projects', (_req, res) => {
    res.json({
      projects: repository.listProjects(),
    });
  });

  // 3. POST /api/projects
  app.post('/api/projects', (req, res) => {
    try {
      const { name, publicationTitle, issnOrCode } = req.body ?? {};
      if (!name || typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ error: 'Proje adı (name) zorunludur.' });
      }
      if (!publicationTitle || typeof publicationTitle !== 'string' || !publicationTitle.trim()) {
        return res.status(400).json({ error: 'Yayın/dergi adı (publicationTitle) zorunludur.' });
      }
      const created = repository.createProject({
        name,
        publicationTitle,
        issnOrCode,
      });
      return res.status(201).json({ project: created });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      return res.status(400).json({ error: (err as Error).message });
    }
  });

  // 4. GET /api/projects/:projectId (Legacy full snapshot — backward compatible with streaming async gzip + ETag)
  app.get('/api/projects/:projectId', (req, res) => {
    const snap = repository.getWorkspaceSnapshot(req.params.projectId);
    if (!snap) {
      return res.status(404).json({ error: 'Proje bulunamadı.' });
    }
    const rev = repository.getProjectRevision(req.params.projectId);
    return sendJsonWithEtagAndGzip(req, res, snap, `snap-r${rev}`);
  });

  // 4a. GET /api/projects/:projectId/overview
  app.get('/api/projects/:projectId/overview', (req, res) => {
    const overview = repository.getProjectOverviewV2(req.params.projectId);
    if (!overview) {
      return res.status(404).json({ error: 'Proje bulunamadı.' });
    }
    return sendJsonWithEtagAndGzip(req, res, overview, `overview-r${overview.projectRevision}`);
  });

  // 4b. GET /api/projects/:projectId/files?limit=&cursor=
  app.get('/api/projects/:projectId/files', (req, res) => {
    try {
      const { limit, cursor } = parsePaginationQuery(req.query);
      const page = repository.listProjectFilesPage(req.params.projectId, { limit, cursor });
      if (!page) {
        return res.status(404).json({ error: 'Proje bulunamadı.' });
      }
      return sendJsonWithEtagAndGzip(req, res, page, `files-r${page.projectRevision}`);
    } catch (err) {
      if (err instanceof PaginationValidationError) {
        return res.status(400).json({ error: err.code, message: err.message });
      }
      return res.status(500).json({ error: (err as Error).message });
    }
  });

  // 4c. GET /api/projects/:projectId/articles?limit=&cursor=&fields=summary|full
  app.get('/api/projects/:projectId/articles', (req, res) => {
    try {
      const { limit, cursor, fields } = parsePaginationQuery(req.query, { allowFields: true });
      const page = repository.listProjectArticlesPage(req.params.projectId, { limit, cursor, fields });
      if (!page) {
        return res.status(404).json({ error: 'Proje bulunamadı.' });
      }
      return sendJsonWithEtagAndGzip(req, res, page, `articles-${fields ?? 'summary'}-r${page.projectRevision}`);
    } catch (err) {
      if (err instanceof PaginationValidationError) {
        return res.status(400).json({ error: err.code, message: err.message });
      }
      return res.status(500).json({ error: (err as Error).message });
    }
  });

  // 4d. GET /api/projects/:projectId/articles/:articleId (lazy full detail hydration)
  app.get('/api/projects/:projectId/articles/:articleId', (req, res) => {
    const { projectId, articleId } = req.params;
    if (!repository.hasProject(projectId)) {
      return res.status(404).json({ error: 'Proje bulunamadı.' });
    }
    const article = repository.getArticle(articleId);
    const sourceFile = article ? repository.getFile(article.sourceFileId) : undefined;
    if (!article || !sourceFile || sourceFile.projectId !== projectId) {
      return res.status(404).json({ error: 'Bu projede istenen makale bulunamadı.' });
    }
    const rev = repository.getProjectRevision(projectId);
    return sendJsonWithEtagAndGzip(req, res, { article, projectRevision: rev }, `article-${articleId}-r${rev}`);
  });

  // 4e. GET /api/projects/:projectId/idml-reports?limit=&cursor=&fields=summary|full
  app.get('/api/projects/:projectId/idml-reports', (req, res) => {
    try {
      const { limit, cursor, fields } = parsePaginationQuery(req.query, { allowFields: true });
      const page = repository.listProjectIdmlReportsPage(req.params.projectId, { limit, cursor, fields });
      if (!page) {
        return res.status(404).json({ error: 'Proje bulunamadı.' });
      }
      return sendJsonWithEtagAndGzip(req, res, page, `idml-${fields ?? 'summary'}-r${page.projectRevision}`);
    } catch (err) {
      if (err instanceof PaginationValidationError) {
        return res.status(400).json({ error: err.code, message: err.message });
      }
      return res.status(500).json({ error: (err as Error).message });
    }
  });

  // 4f. GET /api/projects/:projectId/idml-reports/:fileId (lazy full detail hydration)
  app.get('/api/projects/:projectId/idml-reports/:fileId', (req, res) => {
    const { projectId, fileId } = req.params;
    if (!repository.hasProject(projectId)) {
      return res.status(404).json({ error: 'Proje bulunamadı.' });
    }
    const file = repository.getFile(fileId);
    const report = file && file.projectId === projectId ? repository.getIdmlReport(fileId) : undefined;
    if (!report) {
      return res.status(404).json({ error: 'Bu projede istenen IDML yapısal denetim raporu bulunamadı.' });
    }
    const rev = repository.getProjectRevision(projectId);
    return sendJsonWithEtagAndGzip(req, res, { idmlReport: report, projectRevision: rev }, `idml-${fileId}-r${rev}`);
  });

  // 4g. GET /api/projects/:projectId/issue-plans?limit=&cursor=
  app.get('/api/projects/:projectId/issue-plans', (req, res) => {
    try {
      const { limit, cursor } = parsePaginationQuery(req.query);
      const page = repository.listProjectIssuePlansPage(req.params.projectId, { limit, cursor });
      if (!page) {
        return res.status(404).json({ error: 'Proje bulunamadı.' });
      }
      return sendJsonWithEtagAndGzip(req, res, page, `plans-r${page.projectRevision}`);
    } catch (err) {
      if (err instanceof PaginationValidationError) {
        return res.status(400).json({ error: err.code, message: err.message });
      }
      return res.status(500).json({ error: (err as Error).message });
    }
  });

  // 4h. GET /api/projects/:projectId/compositions?limit=&cursor=
  app.get('/api/projects/:projectId/compositions', (req, res) => {
    try {
      const { limit, cursor } = parsePaginationQuery(req.query);
      const page = repository.listProjectCompositionsPage(req.params.projectId, { limit, cursor });
      if (!page) {
        return res.status(404).json({ error: 'Proje bulunamadı.' });
      }
      return sendJsonWithEtagAndGzip(req, res, page, `compositions-r${page.projectRevision}`);
    } catch (err) {
      if (err instanceof PaginationValidationError) {
        return res.status(400).json({ error: err.code, message: err.message });
      }
      return res.status(500).json({ error: (err as Error).message });
    }
  });

  // Read-only, project-scoped Story Flow analysis. Client values are selectors and freshness preconditions only.
  app.post('/api/projects/:projectId/story-flow/analysis', async (req, res) => {
    if (!isStandardLoopbackApiRequest(req)) return res.status(403).json({ error: 'STORY_FLOW_LOCAL_ORIGIN_REQUIRED' });
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await storyFlowReviewService.analyze(req.params.projectId, req.body);
      if (result.analysis.observedFrameIds.length > 256 || result.analysis.diagnostics.length > 256) {
        return res.status(413).json({ error: 'STORY_FLOW_RESPONSE_LIMIT_EXCEEDED' });
      }
      return res.json(result);
    } catch (error) {
      if (error instanceof StoryFlowServiceError) return res.status(error.status).json({ error: error.code });
      return res.status(422).json({ error: 'STORY_FLOW_ANALYSIS_FAILED' });
    }
  });

  // Continuation evaluation is read-only and never creates an approval, job, artifact, or native operation.
  app.post('/api/projects/:projectId/story-flow/continuation', async (req, res) => {
    if (!isStandardLoopbackApiRequest(req)) return res.status(403).json({ error: 'STORY_FLOW_LOCAL_ORIGIN_REQUIRED' });
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await storyFlowReviewService.continuation(req.params.projectId, req.body);
      if (result.result.alternatives.some((alternative) => alternative.observedStructure.frameIds.length > 256)) {
        return res.status(413).json({ error: 'STORY_FLOW_RESPONSE_LIMIT_EXCEEDED' });
      }
      return res.json(result);
    } catch (error) {
      if (error instanceof StoryFlowServiceError) return res.status(error.status).json({ error: error.code });
      return res.status(422).json({ error: 'STORY_FLOW_CONTINUATION_FAILED' });
    }
  });

  // Design DNA extraction, review lifecycle, era-drift, and editorial override trace endpoints
  app.get('/api/projects/:projectId/design-dna', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const hasEraId = Object.prototype.hasOwnProperty.call(req.query, 'eraId');
    const parsedEraId = hasEraId
      ? z.string().trim().min(1).max(80).safeParse(req.query.eraId)
      : null;
    if (parsedEraId && !parsedEraId.success) {
      return res.status(422).json({ error: 'Dönem kimliği geçersiz.' });
    }
    const eraId = parsedEraId?.success ? parsedEraId.data : undefined;
    const projection = repository.getDesignDnaProjection(req.params.projectId, eraId);
    if (!projection || (eraId && !projection.eraFound)) {
      return res.status(404).json({ error: 'Proje bulunamadı.' });
    }
    return res.json({
      designProfile: projection.designProfile,
      designDna: projection.designDna,
      projectRevision: repository.getProjectRevision(req.params.projectId),
    });
  });

  // Read-only validated constraint-bundle export (preserves #151 contract without mutating state)
  app.get('/api/projects/:projectId/design-dna/bundle', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const eraId = typeof req.query.eraId === 'string' && req.query.eraId.trim().length > 0
      ? req.query.eraId.trim()
      : undefined;
    try {
      const bundle = repository.buildProjectDesignDnaBundle(req.params.projectId, eraId);
      if (!bundle) {
        return res.status(404).json({
          error: 'Bu proje için doğrulanabilir Tasarım DNA kısıt paketi bulunamadı.',
        });
      }
      return res.json(bundle);
    } catch (err) {
      return res.status(422).json({ error: (err as Error).message });
    }
  });

  app.post('/api/projects/:projectId/design-dna/extract', (req, res) => {
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'DESIGN_DNA_LOCAL_ORIGIN_REQUIRED' });
    }
    res.setHeader('Cache-Control', 'no-store');
    const parsed = DesignDnaExtractRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join(' | '),
      });
    }
    try {
      const result = repository.extractDesignDna(req.params.projectId, parsed.data);
      return res.json({
        ...result,
        projectRevision: repository.getProjectRevision(req.params.projectId),
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      const message = (err as Error).message;
      const status = message.startsWith('PROJE_BULUNAMADI') ? 404 : 422;
      return res.status(status).json({ error: message });
    }
  });

  app.post('/api/projects/:projectId/design-dna/rules/:ruleId/review', (req, res) => {
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'DESIGN_DNA_LOCAL_ORIGIN_REQUIRED' });
    }
    res.setHeader('Cache-Control', 'no-store');
    const parsed = DesignDnaReviewRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join(' | '),
      });
    }
    try {
      const result = repository.reviewDesignDnaRule(req.params.projectId, req.params.ruleId, parsed.data);
      return res.json({
        ...result,
        projectRevision: repository.getProjectRevision(req.params.projectId),
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      const message = (err as Error).message;
      if (message.startsWith('DESIGN_DNA_VERSION_CONFLICT')) {
        return res.status(409).json({
          error: message,
          currentStateVersion: repository.getDesignDnaSummary(req.params.projectId)?.stateVersion ?? null,
        });
      }
      const status =
        message.startsWith('PROJE_BULUNAMADI') || message.startsWith('DESIGN_DNA_RULE_NOT_FOUND')
          ? 404
          : 422;
      return res.status(status).json({ error: message });
    }
  });

  app.post('/api/projects/:projectId/design-dna/archetypes/:archetypeId/review', (req, res) => {
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'DESIGN_DNA_LOCAL_ORIGIN_REQUIRED' });
    }
    res.setHeader('Cache-Control', 'no-store');
    const parsed = DesignDnaReviewRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join(' | '),
      });
    }
    try {
      const result = repository.reviewDesignDnaArchetype(
        req.params.projectId,
        req.params.archetypeId,
        parsed.data
      );
      return res.json({
        ...result,
        projectRevision: repository.getProjectRevision(req.params.projectId),
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      const message = (err as Error).message;
      if (message.startsWith('DESIGN_DNA_VERSION_CONFLICT')) {
        return res.status(409).json({
          error: message,
          currentStateVersion: repository.getDesignDnaSummary(req.params.projectId)?.stateVersion ?? null,
        });
      }
      const status =
        message.startsWith('PROJE_BULUNAMADI') || message.startsWith('DESIGN_DNA_ARCHETYPE_NOT_FOUND')
          ? 404
          : 422;
      return res.status(status).json({ error: message });
    }
  });

  app.post('/api/projects/:projectId/design-dna/overrides', (req, res) => {
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'DESIGN_DNA_LOCAL_ORIGIN_REQUIRED' });
    }
    res.setHeader('Cache-Control', 'no-store');
    const parsed = DesignDnaOverrideRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join(' | '),
      });
    }
    try {
      const result = repository.recordDesignDnaOverride(req.params.projectId, parsed.data);
      return res.status(201).json({
        ...result,
        projectRevision: repository.getProjectRevision(req.params.projectId),
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      const message = (err as Error).message;
      if (message.startsWith('DESIGN_DNA_VERSION_CONFLICT')) {
        return res.status(409).json({
          error: message,
          currentStateVersion: repository.getDesignDnaSummary(req.params.projectId)?.stateVersion ?? null,
        });
      }
      const status =
        message.startsWith('PROJE_BULUNAMADI') ||
        message.startsWith('MAKALE_BULUNAMADI') ||
        message.startsWith('DESIGN_DNA_ARCHETYPE_NOT_FOUND')
          ? 404
          : 422;
      return res.status(status).json({ error: message });
    }
  });

  const persistCommittedSourceArtifact = async (
    projectId: string,
    file: NonNullable<ReturnType<typeof repository.getFile>>,
    bytes: Buffer
  ): Promise<{
    artifact: Awaited<ReturnType<typeof artifactStore.putSource>> | null;
    artifactStorage:
      | { status: 'stored'; artifactId: string; alreadyPresent?: boolean }
      | { status: 'failed'; retryable: boolean; error: string };
  }> => {
    try {
      const existing = (await artifactStore.list()).find(
        (item) =>
          item.kind === 'source' &&
          item.projectId === projectId &&
          item.sha256 === file.sha256 &&
          item.sizeBytes === file.sizeBytes
      );
      if (existing) {
        return {
          artifact: existing,
          artifactStorage: {
            status: 'stored',
            artifactId: existing.artifactId,
            alreadyPresent: true,
          },
        };
      }
      assertWritable();
      const artifact = await artifactStore.putSource({ projectId, bytes });
      if (artifact.sha256 !== file.sha256 || artifact.sizeBytes !== file.sizeBytes) {
        throw new Error('PERSISTED_SOURCE_INTEGRITY_MISMATCH');
      }
      return {
        artifact,
        artifactStorage: {
          status: 'stored',
          artifactId: artifact.artifactId,
          alreadyPresent: false,
        },
      };
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      const message = (err as Error).message;
      return {
        artifact: null,
        artifactStorage: {
          status: 'failed',
          retryable: !/poisoned/i.test(message),
          error: message,
        },
      };
    }
  };

  // 5. POST /api/projects/:projectId/files (Multipart upload)
  app.post('/api/projects/:projectId/files', upload.single('file'), async (req, res) => {
    try {
      const { projectId } = req.params;
      if (!req.file) {
        return res.status(400).json({ error: 'Yüklenecek dosya (file) bulunamadı.' });
      }
      const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
      const result = await repository.ingestBuffer(
        projectId,
        originalName,
        req.file.buffer,
        false
      );
      const { artifact, artifactStorage } = await persistCommittedSourceArtifact(
        projectId,
        result.file,
        req.file.buffer
      );
      return res.status(201).json({
        ...result,
        artifact,
        artifactStorage,
        projectRevision: repository.getProjectRevision(projectId),
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      return res.status(422).json({
        error: (err as Error).message,
      });
    }
  });

  // 5b. POST /api/projects/:projectId/files/:fileId/artifact-sync (Idempotent recovery for post-commit artifact-store failures)
  app.post('/api/projects/:projectId/files/:fileId/artifact-sync', wrapWriterRoute(async (req, res) => {
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'ARTIFACT_SYNC_LOCAL_ORIGIN_REQUIRED' });
    }
    res.setHeader('Cache-Control', 'no-store');
    const { projectId, fileId } = req.params;
    const file = repository.getFile(fileId);
    if (!file || file.projectId !== projectId) {
      return res.status(404).json({ error: 'DOSYA_BULUNAMADI: İstenen dosya bu projede bulunamadı.' });
    }
    if (file.status === 'rejected' || file.status === 'unsupported') {
      return res.status(422).json({
        error: 'DOSYA_KABUL_EDILMEDI: Reddedilen veya desteklenmeyen dosya için artifakt senkronizasyonu yapılamaz.',
      });
    }
    const bytes = repository.getFileBuffer(fileId);
    if (!bytes) {
      return res.status(404).json({ error: 'KAYNAK_BAYT_BULUNAMADI: Dosyanın kalıcı baytları bulunamadı.' });
    }
    const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    if (actualSha256 !== file.sha256 || bytes.byteLength !== file.sizeBytes) {
      return res.status(422).json({ error: 'PERSISTED_SOURCE_INTEGRITY_MISMATCH' });
    }
    assertWritable();
    const { artifact, artifactStorage } = await persistCommittedSourceArtifact(projectId, file, bytes);
    if (artifactStorage.status === 'failed' || !artifact) {
      return res.status(503).json({
        file,
        artifact: null,
        artifactStorage,
        error: artifactStorage.status === 'failed' ? artifactStorage.error : 'ARTIFACT_SYNC_FAILED',
      });
    }
    return res.status(200).json({ file, artifact, artifactStorage });
  }));

  // 6. POST /api/projects/:projectId/fixtures (Generate & ingest a synthetic redistributable fixture)
  app.post('/api/projects/:projectId/fixtures', async (req, res) => {
    try {
      const { projectId } = req.params;
      const { fixtureKey } = req.body ?? {};
      let buffer: Buffer;
      let fileName: string;

      switch (fixtureKey) {
        case 'minimal-valid.idml':
          buffer = await buildSyntheticIdmlBuffer('minimal-valid');
          fileName = 'minimal-valid.idml';
          break;
        case 'two-stories.idml':
          buffer = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
          fileName = 'two-stories.idml';
          break;
        case 'threaded-story.idml':
          buffer = await buildSyntheticIdmlBuffer('threaded-story');
          fileName = 'threaded-story.idml';
          break;
        case 'broken-ref.idml':
          buffer = await buildSyntheticIdmlBuffer('broken-ref');
          fileName = 'broken-ref.idml';
          break;
        case 'xxe-attack.idml':
          buffer = await buildSyntheticIdmlBuffer('xxe-attack');
          fileName = 'xxe-attack.idml';
          break;
        case 'nested-groups-and-master.idml':
          buffer = await buildSyntheticIdmlBuffer('nested-groups-and-master');
          fileName = 'nested-groups-and-master.idml';
          break;
        case 'thread-anomalies.idml':
          buffer = await buildSyntheticIdmlBuffer('thread-anomalies');
          fileName = 'thread-anomalies.idml';
          break;
        case 'non-idml.zip':
          buffer = await buildNonIdmlZipBuffer();
          fileName = 'non-idml.zip';
          break;
        case 'simple-article.docx':
          buffer = await buildSyntheticDocxBuffer('simple-article');
          fileName = 'simple-article.docx';
          break;
        case 'plain-article.docx':
          buffer = await buildSyntheticDocxBuffer('plain-article');
          fileName = 'plain-article.docx';
          break;
        case 'complex-article.docx':
          buffer = await buildSyntheticDocxBuffer('complex-article');
          fileName = 'complex-article.docx';
          break;
        case 'revisions-and-formatting.docx':
          buffer = await buildSyntheticDocxBuffer('revisions-and-formatting');
          fileName = 'revisions-and-formatting.docx';
          break;
        case 'sample-source-proof.pdf':
          buffer = buildSampleSourceProofPdfBuffer();
          fileName = 'sample-source-proof.pdf';
          break;
        default:
          return res.status(400).json({ error: `Bilinmeyen sentetik test fikstürü: ${fixtureKey}` });
      }

      const result = await repository.ingestBuffer(
        projectId,
        fileName,
        buffer,
        true // marked as synthetic sample/test fixture
      );
      const { artifact, artifactStorage } = await persistCommittedSourceArtifact(
        projectId,
        result.file,
        buffer
      );
      return res.status(201).json({
        ...result,
        artifact,
        artifactStorage,
        projectRevision: repository.getProjectRevision(projectId),
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      return res.status(422).json({
        error: (err as Error).message,
      });
    }
  });

  // 7. GET /api/files/:fileId/inspection
  app.get('/api/files/:fileId/inspection', (req, res) => {
    const report = repository.getIdmlReport(req.params.fileId);
    if (!report) {
      return res.status(404).json({ error: 'Bu dosya için IDML yapısal denetim raporu bulunamadı.' });
    }
    return res.json(report);
  });

  // 8. GET /api/files/:fileId/articles
  app.get('/api/files/:fileId/articles', (req, res) => {
    const article = repository.getArticleByFileId(req.params.fileId);
    if (!article) {
      return res.status(404).json({ error: 'Bu dosya için ayrıştırılmış DOCX makalesi bulunamadı.' });
    }
    return res.json(article);
  });

  // 9. GET /api/files/:fileId/download
  app.get('/api/files/:fileId/download', (req, res) => {
    if (!isSupportedDownloadRequest(req)) {
      return res.status(403).json({ error: 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED' });
    }
    const file = repository.getFile(req.params.fileId);
    if (!file) {
      return res.status(404).json({ error: 'Dosya bulunamadı.' });
    }
    if (file.status === 'rejected') {
      return res.status(403).json({ error: 'Reddedilen dosyalar indirilemez.' });
    }
    const buf = repository.getFileBuffer(req.params.fileId);
    if (!buf) {
      return res.status(404).json({ error: 'Dosya bulunamadı.' });
    }
    const pdfSignature = Buffer.from('%PDF-', 'ascii');
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const imageMimeMatches = file.kind === 'image' && (file.mimeType === 'image/png' || file.mimeType === 'image/jpeg');
    const fileMimeMatchesKind = file.kind === 'image'
      ? imageMimeMatches
      : expectedSourceMimeType(file.kind) === file.mimeType;
    const contentSignatureMatches = file.kind === 'pdf'
      ? buf.subarray(0, pdfSignature.length).equals(pdfSignature)
      : file.kind === 'image' && (
          (file.mimeType === 'image/png' && buf.subarray(0, pngSignature.length).equals(pngSignature)) ||
          (file.mimeType === 'image/jpeg' && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9)
        );
    const supportedStatus = file.status === 'parsed' || file.status === 'partially-parsed';
    const trustedAttachmentMetadata = supportedStatus && fileMimeMatchesKind &&
      (file.kind !== 'pdf' && file.kind !== 'image' || contentSignatureMatches);
    const allowInline =
      req.query.inline === '1' &&
      file.status === 'parsed' &&
      (file.kind === 'pdf' || file.kind === 'image') &&
      fileMimeMatchesKind && contentSignatureMatches;
    const safeFilename = sanitizeFilename(file.sanitizedName);
    res.setHeader('Content-Type', trustedAttachmentMetadata ? file.mimeType : 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
    res.setHeader('X-Source-SHA256', file.sha256);
    res.setHeader(
      'Content-Disposition',
      `${allowInline ? 'inline' : 'attachment'}; filename="${safeFilename}"`
    );
    return res.send(buf);
  });

  app.get('/api/artifacts/:artifactId/download', async (req, res) => {
    try {
      const metadata = await artifactStore.get(req.params.artifactId);
      if (!metadata) return res.status(404).json({ error: 'Üretim çıktısı bulunamadı.' });
      const bytes = await artifactStore.read(metadata.artifactId);
      const isZip = bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50;
      const firstNameLength = isZip && bytes.length >= 30 ? bytes.readUInt16LE(26) : 0;
      const firstExtraLength = isZip && bytes.length >= 30 ? bytes.readUInt16LE(28) : 0;
      const firstEntryName = firstNameLength ? bytes.toString('utf8', 30, 30 + firstNameLength) : '';
      const firstEntryStart = 30 + firstNameLength + firstExtraLength;
      const firstEntrySize = isZip && bytes.length >= 22 ? bytes.readUInt32LE(18) : 0;
      const isIdml = isZip && firstEntryName === 'mimetype' && bytes.readUInt16LE(8) === 0 &&
        bytes.subarray(firstEntryStart, firstEntryStart + firstEntrySize).toString('utf8') === 'application/vnd.adobe.indesign-idml-package';
      const isJson = !isZip && /^[\s\uFEFF]*[\[{]/.test(bytes.subarray(0, 128).toString('utf8'));
      const extension = isIdml ? 'idml' : isZip ? 'zip' : isJson ? 'json' : 'bin';
      res.setHeader('Content-Type', isIdml ? 'application/vnd.adobe.indesign-idml-package' : isZip ? 'application/zip' : isJson ? 'application/json; charset=utf-8' : 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
      res.setHeader('X-Artifact-SHA256', metadata.sha256);
      res.setHeader('X-Validation-Status', metadata.validationStatus);
      const fileName = metadata.kind === 'report' ? `folio-${metadata.artifactId}-qc.${extension}` : `folio-${metadata.artifactId}.${extension}`;
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      return res.send(bytes);
    } catch {
      return res.status(409).json({ error: 'Üretim çıktısı bütünlük denetiminden geçmedi.' });
    }
  });

  app.get('/api/projects/:projectId/articles/:articleId/compiled-manuscript', async (req, res) => {
    try {
      const { projectId, articleId } = req.params;
      if (!repository.hasProject(projectId)) return res.status(404).json({ error: 'PROJECT_NOT_FOUND' });
      const article = repository.getArticle(articleId);
      if (!article) return res.status(404).json({ error: 'ARTICLE_NOT_FOUND' });
      const sourceFile = repository.getFile(article.sourceFileId);
      const validSourceFile =
        sourceFile && sourceFile.projectId === projectId && sourceFile.kind === 'docx'
          ? sourceFile
          : undefined;
      const sourceDocxBytes = validSourceFile ? repository.getFileBuffer(validSourceFile.fileId) : undefined;
      if (!validSourceFile || !sourceDocxBytes) return res.status(404).json({ error: 'ARTICLE_SOURCE_DOCX_NOT_FOUND' });
      const compiled = await compileArticleForComposition({
        article,
        sourceDocxBytes: Buffer.from(sourceDocxBytes),
      });
      return res.json({
        contract: compiled.contract,
        lossReport: compiled.lossReport,
        lossReportDigest: compiled.lossReportDigest,
      });
    } catch (err) {
      return res.status(422).json({ error: (err as Error).message });
    }
  });

  app.post('/api/issue-plans/:id/compose-idml', wrapWriterRoute(async (req, res) => {
    try {
      const parsed = IssueCompositionRequestSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'INVALID_COMPOSITION_REQUEST', details: parsed.error.issues });
      if (parsed.data.planId !== req.params.id) return res.status(409).json({ error: 'COMPOSITION_PLAN_ROUTE_MISMATCH' });
      assertWritable();
      const record = await issueCompositionService.compose(parsed.data);
      if (!isIssueCompositionRecordComplete(record) || !record.derivativeArtifactId || !record.qcArtifactId) return res.status(409).json({ error: 'COMPOSITION_NOT_DURABLY_COMPLETE' });
      const job = await jobStore.get(record.jobId);
      if (!job || job.state !== 'succeeded') return res.status(409).json({ error: 'COMPOSITION_JOB_NOT_SUCCEEDED' });
      return res.status(201).json({
        composition: record,
        job,
        idmlDownloadUrl: `/api/artifacts/${encodeURIComponent(record.derivativeArtifactId)}/download`,
        qcDownloadUrl: `/api/artifacts/${encodeURIComponent(record.qcArtifactId)}/download`,
        nativeLayoutVerified: false,
        projectRevision: repository.getProjectRevision(record.projectId),
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      if (err instanceof CompositionRefusalError) {
        return res.status(422).json({ error: 'COMPOSITION_REFUSED', refusalCode: err.refusalCode, nativeLayoutVerified: false });
      }
      const message = (err as Error).message;
      const status = message.includes('NOT_FOUND') ? 404 : message.includes('SURUM') ? 409 : 422;
      return res.status(status).json({ error: message, nativeLayoutVerified: false });
    }
  }));

  app.get('/api/compositions/:id', async (req, res) => {
    const record = repository.getIssueComposition(req.params.id);
    if (!record) return res.status(404).json({ error: 'COMPOSITION_NOT_FOUND' });
    if (record.projectId !== String(req.query.projectId ?? '')) return res.status(404).json({ error: 'COMPOSITION_NOT_FOUND' });
    if (!isIssueCompositionRecordComplete(record) || !record.derivativeArtifactId || !record.qcArtifactId) return res.status(409).json({ error: 'COMPOSITION_NOT_DURABLY_COMPLETE' });
    const derivative = await artifactStore.get(record.derivativeArtifactId);
    const qc = await artifactStore.get(record.qcArtifactId);
    if (!derivative || !qc) return res.status(409).json({ error: 'COMPOSITION_ARTIFACT_MISSING' });
    try {
      await artifactStore.read(record.derivativeArtifactId);
      await artifactStore.read(record.qcArtifactId);
    } catch {
      return res.status(409).json({ error: 'COMPOSITION_ARTIFACT_INTEGRITY_FAILURE' });
    }
    const job = await jobStore.get(record.jobId);
    if (!job || job.state !== 'succeeded') return res.status(409).json({ error: 'COMPOSITION_JOB_NOT_SUCCEEDED' });
    return res.json({
      composition: record,
      job,
      idmlDownloadUrl: `/api/artifacts/${encodeURIComponent(record.derivativeArtifactId)}/download`,
      qcDownloadUrl: `/api/artifacts/${encodeURIComponent(record.qcArtifactId)}/download`,
    });
  });

  // 10. POST /api/issue-plans
  app.post('/api/issue-plans', (req, res) => {
    try {
      const parsed = IssuePlanCreateRequestSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'INVALID_ISSUE_PLAN_REQUEST', details: parsed.error.issues });
      const payload = parsed.data;
      if (payload.compositionProfileRef) {
        try { resolveOverflowSafeProfile(payload.compositionProfileRef); }
        catch (error) {
          return res.status(422).json({ error: 'INVALID_COMPOSITION_PROFILE_REF', refusalCode: (error as Error).message });
        }
      }
      const projectId = payload.projectId;
      const context = repository.getValidationContextForProject(projectId);
      const requestedPlanId = typeof payload?.planId === 'string' ? payload.planId.trim() : '';
      if (requestedPlanId && !SAFE_ISSUE_PLAN_ID_PATTERN.test(requestedPlanId)) {
        return res.status(400).json({ error: 'INVALID_ISSUE_PLAN_ID' });
      }
      const planId = requestedPlanId || `plan-${crypto.randomUUID().slice(0, 8)}`;
      if (repository.getIssuePlan(planId)) return res.status(409).json({ error: 'ISSUE_PLAN_ID_ALREADY_EXISTS' });

      const newPlan: VersionedIssuePlan = {
        schemaVersion: SCHEMA_VERSION,
        planId,
        projectId,
        publicationId: payload.publicationId || `pub-${projectId}`,
        issueTitle: payload.issueTitle || 'Yeni Sayı Planı',
        issueNumber: payload.issueNumber || '1',
        version: 1,
        updatedAt: new Date().toISOString(),
        status: 'proposed',
        targetPageBudget: payload.targetPageBudget ?? 64,
        articles: payload.articles ?? [],
        createdBy: 'user-authored',
        nativeLayoutVerified: false,
        isSampleData: payload.isSampleData ?? false,
        ...(payload.sectionConstraints === undefined ? {} : { sectionConstraints: payload.sectionConstraints }),
        ...(payload.compositionProfileRef ? { compositionProfileRef: payload.compositionProfileRef } : {}),
      };

      const { warnings } = validateIssuePlanProposal(newPlan, context);
      repository.saveIssuePlan(newPlan);
      return res.status(201).json({ plan: newPlan, warnings });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      return res.status(422).json({ error: (err as Error).message });
    }
  });

  // 11. GET /api/issue-plans/:id
  app.get('/api/issue-plans/:id', (req, res) => {
    const plan = repository.getIssuePlan(req.params.id);
    if (!plan) {
      return res.status(404).json({ error: 'Sayı planı bulunamadı.' });
    }
    return res.json({ plan });
  });

  // 11b. GET /api/issue-plans/:id/transitions (read-only audit history)
  app.get('/api/issue-plans/:id/transitions', (req, res) => {
    const plan = repository.getIssuePlan(req.params.id);
    if (!plan) {
      return res.status(404).json({ error: 'Sayı planı bulunamadı.' });
    }
    return res.json({ transitions: repository.listIssuePlanTransitions(plan.planId) });
  });

  // 11c. POST /api/projects/:id/issue-plans/optimize-preview (read-only dry-run schedule & budget optimization)
  app.post('/api/projects/:id/issue-plans/optimize-preview', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const result = await previewIssuePlanOptimization(
        repository,
        req.params.id,
        req.body,
        options.inspectIdmlForPreview ? { inspectIdml: options.inspectIdmlForPreview } : undefined
      );
      return res.json(result);
    } catch (error) {
      if (error instanceof IssuePlanOptimizePreviewError) {
        return res.status(error.status).json({
          error: error.code,
          message: error.message,
          ...(error.details !== undefined ? { details: error.details } : {}),
        });
      }
      return res.status(422).json({
        error: 'OPTIMIZE_PREVIEW_FAILED',
        message: (error as Error).message || 'Optimizasyon önizlemesi hesaplanamadı.',
      });
    }
  });

  // 12. PATCH /api/issue-plans/:id
  app.patch('/api/issue-plans/:id', (req, res) => {
    try {
      const existing = repository.getIssuePlan(req.params.id);
      if (!existing) {
        return res.status(404).json({ error: 'Güncellenecek sayı planı bulunamadı.' });
      }
      const parsed = IssuePlanPatchRequestSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'INVALID_ISSUE_PLAN_PATCH', details: parsed.error.issues });
      const payload = parsed.data;
      if (payload.compositionProfileRef) {
        try { resolveOverflowSafeProfile(payload.compositionProfileRef); }
        catch (error) {
          return res.status(422).json({ error: 'INVALID_COMPOSITION_PROFILE_REF', refusalCode: (error as Error).message });
        }
      }

      const context = repository.getValidationContextForProject(existing.projectId);
      const { plan, warnings, reviewedTransition } = applyIssuePlanUpdate(
        existing,
        payload.expectedVersion,
        {
          issueTitle: payload.issueTitle,
          issueNumber: payload.issueNumber,
          targetPageBudget: payload.targetPageBudget,
          status: payload.status,
          articles: payload.articles,
          sectionConstraints: payload.sectionConstraints,
          compositionProfileRef: payload.compositionProfileRef,
          reviewedTransition: payload.reviewedTransition,
        },
        context
      );

      const transitionRecord: IssuePlanTransitionAuditRecord | undefined = reviewedTransition
        ? {
            transitionId: `transition-${crypto.randomUUID()}`,
            planId: plan.planId,
            projectId: plan.projectId,
            priorVersion: existing.version,
            nextVersion: plan.version,
            transitionType: reviewedTransition.transitionType,
            affectedSectionIds: reviewedTransition.affectedSectionIds,
            reason: reviewedTransition.reason,
            recordedAt: plan.updatedAt,
          }
        : undefined;

      repository.saveIssuePlan(plan, transitionRecord);
      return res.json({
        plan,
        warnings,
        ...(transitionRecord ? { transitionRecord } : {}),
        projectRevision: repository.getProjectRevision(plan.projectId),
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      const msg = (err as Error).message;
      const status = msg.includes('SURUM_CAKISMASI') ? 409 : 422;
      return res.status(status).json({ error: msg });
    }
  });

  // 13. GET /api/issue-plans/:id/export
  app.get('/api/issue-plans/:id/export', (req, res) => {
    const plan = repository.getIssuePlan(req.params.id);
    if (!plan) {
      return res.status(404).json({ error: 'Dışa aktarılacak sayı planı bulunamadı.' });
    }
    const exportPayload = {
      exportMetadata: {
        exportedAt: new Date().toISOString(),
        validationStatus: 'schema-and-target-validated',
        nativeLayoutVerified: false,
        warning:
          'Sayfa tahminleri sezgiseldir (heuristic-unmeasured). Gerçek dizgi provası için yerel Adobe InDesign adaptörü (Faz D) gereklidir.',
      },
      issuePlan: plan,
    };
    const jsonBytes = Buffer.from(JSON.stringify(exportPayload, null, 2), 'utf8');
    const exportHash = crypto.createHash('sha256').update(jsonBytes).digest('hex').slice(0, 10);
    const safePlanId = sanitizeExportPlanIdToken(plan.planId);
    const filename = `issue-plan-${safePlanId}-v${plan.version}-${exportHash}.json`;

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(jsonBytes);
  });

  app.post('/api/issue-plans/:id/production-output', wrapWriterRoute(async (req, res) => {
    try {
      const plan = repository.getIssuePlan(req.params.id);
      if (!plan) return res.status(404).json({ error: 'Sayı planı bulunamadı.' });
      const projectId = String(req.body?.projectId ?? '');
      const layoutFileId = String(req.body?.layoutFileId ?? '');
      const idempotencyKey = String(req.body?.idempotencyKey ?? '');
      if (projectId !== plan.projectId || !layoutFileId || !idempotencyKey || idempotencyKey.length > 256) {
        return res.status(400).json({ error: 'PROJECT_LAYOUT_AND_IDEMPOTENCY_KEY_REQUIRED' });
      }
      const hasProject = repository.hasProject(projectId);
      const rawLayoutFile = repository.getFile(layoutFileId);
      const layoutFile = rawLayoutFile && rawLayoutFile.projectId === projectId && rawLayoutFile.kind === 'idml' ? rawLayoutFile : undefined;
      const layoutBytes = repository.getFileBuffer(layoutFileId);
      const layoutReport = repository.getIdmlReport(layoutFileId);
      if (!hasProject || !layoutFile || !layoutBytes || !layoutReport) return res.status(404).json({ error: 'PROJECT_LAYOUT_REPORT_OR_SOURCE_NOT_FOUND' });
      if (layoutFile.status !== 'parsed' && layoutFile.status !== 'partially-parsed') {
        return res.status(422).json({ error: 'IDML_LAYOUT_NOT_READY_FOR_STRUCTURAL_OUTPUT' });
      }
      const articleIds = new Set(plan.articles.map((item) => item.articleId));
      const articles: StructuredArticle[] = [];
      for (const articleId of articleIds) {
        const article = repository.getArticle(articleId);
        const sourceFile = article ? repository.getFile(article.sourceFileId) : undefined;
        if (article && sourceFile?.projectId === projectId) {
          articles.push(article);
        }
      }
      if (articles.length !== articleIds.size) return res.status(422).json({ error: 'ISSUE_PLAN_REFERENCES_MISSING_ARTICLE' });
      const sourceDocxBytesByFileId = new Map<string, Buffer>();
      for (const article of articles) {
        const bytes = repository.getFileBuffer(article.sourceFileId);
        if (bytes) sourceDocxBytesByFileId.set(article.sourceFileId, bytes);
      }
      const sourceArtifacts = await artifactStore.list();
      let sourceArtifact = sourceArtifacts.find((item) => item.kind === 'source' && item.projectId === projectId && item.sha256 === layoutFile.sha256);
      if (!sourceArtifact) {
        assertWritable();
        sourceArtifact = await artifactStore.putSource({ projectId, bytes: layoutBytes });
      }
      if (sourceArtifact.sha256 !== layoutFile.sha256) return res.status(409).json({ error: 'LAYOUT_SOURCE_ARTIFACT_IDENTITY_MISMATCH' });

      const requestIdentity = { projectId, planId: plan.planId, planVersion: plan.version, layoutFileId, layoutSha256: layoutFile.sha256, mode: 'issue-production-package' };
      const requestDigest = crypto.createHash('sha256').update(canonicalJson(requestIdentity)).digest('hex');
      const existing = await jobStore.findIdempotent(projectId, idempotencyKey);
      if (existing) {
        if (existing.requestDigest !== requestDigest) throw new IdempotencyConflictError();
        const artifacts = [];
        for (const artifactId of existing.resultArtifactIds ?? []) {
          const metadata = await artifactStore.get(artifactId);
          if (!metadata) return res.status(409).json({ error: 'PERSISTED_PRODUCTION_ARTIFACT_MISSING' });
          try { await artifactStore.read(metadata.artifactId); }
          catch { return res.status(409).json({ error: 'PERSISTED_PRODUCTION_ARTIFACT_INTEGRITY_FAILURE' }); }
          artifacts.push({ kind: 'production-package', fileId: metadata.artifactId, sha256: metadata.sha256, validationStatus: metadata.validationStatus });
        }
        return res.json({ jobId: existing.jobId, status: existing.state === 'succeeded' ? 'structurally-validated' : existing.state, artifacts, warnings: ['Kalıcı idempotent üretim çıktısı döndürüldü.'], job: existing, nativeMutationEnabled: false });
      }

      const generated = await buildIssueProductionOutput({ projectId, plan, layoutFile, layoutBytes, layoutReport, articles, sourceDocxBytesByFileId });
      assertWritable();
      let job = await jobStore.create({ projectId, idempotencyKey, requestDigest, mode: 'inspect', documentId: layoutFileId, sourceArtifactId: sourceArtifact.artifactId, sourceSha256: sourceArtifact.sha256, issuePlanId: plan.planId, issuePlanVersion: plan.version });
      job = await jobStore.transition(job.jobId, 'running');
      const outputArtifact = await artifactStore.putDerivative({ projectId, sourceArtifactId: sourceArtifact.artifactId, jobId: job.jobId, bytes: generated.bytes, validationStatus: generated.validationStatus });
      job = await jobStore.transition(job.jobId, 'succeeded', { resultArtifactIds: [outputArtifact.artifactId] });
      return res.status(201).json({
        jobId: job.jobId,
        status: 'structurally-validated',
        job,
        artifacts: [{ kind: 'production-package', fileId: outputArtifact.artifactId, sha256: outputArtifact.sha256, validationStatus: outputArtifact.validationStatus, fileName: generated.fileName, contentType: generated.contentType }],
        warnings: generated.warnings,
        provenance: generated.provenance,
        nativeMutationEnabled: false,
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      if (err instanceof IdempotencyConflictError) return res.status(409).json({ error: 'IDEMPOTENCY_KEY_REQUEST_CONFLICT' });
      return res.status(422).json({ error: (err as Error).message, nativeMutationEnabled: false });
    }
  }));

  // Local pairing authenticates possession of a configured workstation secret, not an OS account.
  app.get('/api/local-identity/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryStatusReadRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_PAIRING_ORIGIN_REQUIRED' });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    return res.json({ pairingConfigured: localPairing.enabled, paired: Boolean(identity), expiresAt: identity?.expiresAt ?? null });
  });
  app.post('/api/local-identity/pair', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_PAIRING_ORIGIN_REQUIRED' });
    }
    if (!localPairing.enabled) {
      return res.status(503).json({ error: 'LOCAL_PAIRING_NOT_CONFIGURED', nativeMutationEnabled: false });
    }
    const candidateSecret = req.body?.pairingSecret;
    if (typeof candidateSecret !== 'string') {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REJECTED' });
    }
    const paired = localPairing.pair(candidateSecret);
    if (!paired) return res.status(401).json({ error: 'LOCAL_PAIRING_REJECTED' });
    const maxAge = Math.max(1, Math.floor((Date.parse(paired.identity.expiresAt) - (options.now ?? Date.now)()) / 1000));
    res.setHeader(
      'Set-Cookie',
      `folio_local_session=${encodeURIComponent(paired.sessionToken)}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=${maxAge}`
    );
    return res.json({ paired: true, actorId: paired.identity.actorId, expiresAt: paired.identity.expiresAt });
  });

  app.post('/api/local-identity/unpair', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_PAIRING_ORIGIN_REQUIRED' });
    }
    const sessionToken = getCookie(req, 'folio_local_session');
    if (sessionToken) localPairing.revokeSession(sessionToken);
    res.setHeader('Set-Cookie', 'folio_local_session=; HttpOnly; SameSite=Strict; Path=/api; Max-Age=0');
    return res.json({ paired: false });
  });

  const ensureSourceArtifactForFile = async (
    file: NonNullable<ReturnType<typeof repository.getFile>>,
  ) => {
    const existing = (await artifactStore.list()).find(
      (item) => item.kind === 'source' && item.projectId === file.projectId && item.sha256 === file.sha256,
    );
    if (existing) return existing;
    const bytes = repository.getFileBuffer(file.fileId);
    if (!bytes) throw new Error('SOURCE_ARTIFACT_NOT_FOUND');
    assertWritable();
    const created = await artifactStore.putSource({ projectId: file.projectId, bytes });
    if (created.sha256 !== file.sha256) throw new Error('SOURCE_ARTIFACT_IDENTITY_MISMATCH');
    return created;
  };

  const resolveNativePublishingScope = async (compositionId: unknown, operationValue: unknown, runId: unknown) => {
    if (typeof compositionId !== 'string') throw new Error('NATIVE_PUBLISH_COMPOSITION_REQUIRED');
    if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) throw new Error('NATIVE_PUBLISH_RUN_ID_INVALID');
    const candidate = repository.getIssueComposition(compositionId);
    if (!isIssueCompositionRecordComplete(candidate)) throw new Error('NATIVE_PUBLISH_COMPOSITION_NOT_COMPLETE');
    await issueCompositionService.verifyCompletedRecord(candidate);
    const nativeProducer = candidate.producer ?? 'existing-story-v1';
    const operation = EditOperationSchema.parse(operationValue);
    const article = candidate.articles.find((item) => item.articleId === operation.sourceArticleId);
    const sourceLayout = repository.getFile(candidate.idmlSourceFileId);
    const plan = repository.getIssuePlan(candidate.planId);
    if (!article || !operation.target.storyId || article.targetStoryId !== operation.target.storyId ||
        repository.getArticle(article.articleId)?.sourceFileId !== article.docxFileId ||
        repository.getFile(article.docxFileId)?.sha256 !== article.docxSha256 ||
        !sourceLayout || sourceLayout.sha256 !== candidate.idmlSourceSha256 ||
        !plan || plan.version !== candidate.planVersion || candidate.lifecycleStatus !== 'completed') {
      throw new Error('NATIVE_PUBLISH_COMPOSITION_IDENTITY_MISMATCH');
    }
    let nativeProducerBindingSha256: string | undefined;
    if (nativeProducer === 'overflow-safe-v1') {
      if (!candidate.producerBinding || !plan.compositionProfileRef ||
          JSON.stringify(candidate.producerBinding.profileRef) !== JSON.stringify(plan.compositionProfileRef)) {
        throw new Error('NATIVE_PUBLISH_PRODUCER_BINDING_MISSING_OR_STALE');
      }
      resolveOverflowSafeProfile(candidate.producerBinding.profileRef);
      nativeProducerBindingSha256 = crypto.createHash('sha256')
        .update(canonicalizeIssueCompositionProposal(candidate.producerBinding), 'utf8').digest('hex');
    } else if (candidate.producerBinding !== undefined) {
      throw new Error('NATIVE_PUBLISH_PRODUCER_BINDING_MISMATCH');
    }
    const derivative = await artifactStore.get(candidate.derivativeArtifactId!);
    const derivativeBytes = await artifactStore.read(candidate.derivativeArtifactId!);
    if (!derivative || derivative.sha256 !== candidate.derivativeSha256 || !derivativeBytes ||
        crypto.createHash('sha256').update(derivativeBytes).digest('hex') !== candidate.derivativeSha256) {
      throw new Error('NATIVE_PUBLISH_COMPOSED_IDML_INTEGRITY_FAILURE');
    }
    return {
      nativeProducer,
      nativeCompositionId: candidate.compositionId,
      nativeSourceDocxSha256: article.docxSha256,
      nativeComposedIdmlSha256: candidate.derivativeSha256!,
      ...(nativeProducerBindingSha256 ? { nativeProducerBindingSha256 } : {}),
      nativeRunId: runId,
      nativePdfExportPreset: '[High Quality Print]',
      nativeComposition: candidate,
      nativeStoryId: article.targetStoryId,
    };
  };

  const buildApprovalScope = (
    fileId: string,
    planId: string,
    expectedVersion: number,
    effectiveOperation: ReturnType<typeof EditOperationSchema.parse>,
    admissionBinding?: { sourceArtifactId: string },
    nativePublish = false,
    nativeScope?: Awaited<ReturnType<typeof resolveNativePublishingScope>>,
  ): {
    scope: ApprovalScope;
    report: NonNullable<ReturnType<typeof repository.getIdmlReport>>;
    plan: NonNullable<ReturnType<typeof repository.getIssuePlan>>;
    file: NonNullable<ReturnType<typeof repository.getFile>>;
  } => {
    const file = repository.getFile(fileId);
    const report = repository.getIdmlReport(fileId);
    if (!file || file.kind !== 'idml' || !report) throw new Error('IDML_DOCUMENT_NOT_FOUND');
    if (file.sha256 !== report.sha256) throw new Error('SOURCE_FINGERPRINT_MISMATCH');
    const plan = repository.getIssuePlan(planId);
    if (!plan || plan.projectId !== file.projectId) throw new Error('ISSUE_PLAN_PROJECT_MISMATCH');
    if (plan.version !== expectedVersion) throw new Error('STALE_ISSUE_PLAN_VERSION');
    if (effectiveOperation.operation === 'replace_story_content' || effectiveOperation.operation === 'assign_article_to_layout') {
      const article = plan.articles.find((candidate) => candidate.articleId === effectiveOperation.sourceArticleId);
      if (!article || article.bindingStatus !== 'confirmed') throw new Error('ISSUE_PLAN_BINDING_UNCONFIRMED');
      if (article.targetIssueFileId !== fileId || article.targetStoryId !== effectiveOperation.target.storyId) {
        throw new Error('ISSUE_PLAN_BINDING_MISMATCH');
      }
    }
    const capability = mutatingOperationCapabilities[effectiveOperation.operation];
    if (!capability) throw new Error('OPERATION_CAPABILITY_UNSUPPORTED');
    const operationDigest = sha256Utf8NfcJson(effectiveOperation);
    let resolvedTargetDigest: string | undefined;
    if (admissionBinding) {
      const targetSafetyFacts = computeTargetSafetyFacts(report, plan, effectiveOperation);
      resolvedTargetDigest = sha256Utf8NfcJson(
        buildResolvedTargetProjection({
          projectId: file.projectId,
          documentId: file.fileId,
          documentFingerprint: report.documentFingerprint,
          sourceArtifactId: admissionBinding.sourceArtifactId,
          sourceSha256: file.sha256,
          planId: plan.planId,
          planVersion: plan.version,
          operationDigest,
          operation: effectiveOperation.operation,
          target: effectiveOperation.target,
          ...(effectiveOperation.sourceArticleId !== undefined
            ? { sourceArticleId: effectiveOperation.sourceArticleId }
            : {}),
          ...(effectiveOperation.bindingState !== undefined
            ? { bindingState: effectiveOperation.bindingState }
            : {}),
          targetSafetyFacts,
        }),
      );
    }
    return {
      file,
      plan,
      report,
      scope: {
        projectId: file.projectId,
        documentId: file.fileId,
        sourceSha256: file.sha256,
        documentFingerprint: report.documentFingerprint,
        operationDigest,
        planId: plan.planId,
        planVersion: plan.version,
        capabilities: [...(nativePublish ? [capability, 'native-publish'] : [capability])],
        ...(nativePublish ? { nativePublish: true } : {}),
        ...(nativePublish && nativeScope ? {
          nativeCompositionId: nativeScope.nativeCompositionId,
          nativeSourceDocxSha256: nativeScope.nativeSourceDocxSha256,
          nativeComposedIdmlSha256: nativeScope.nativeComposedIdmlSha256,
          ...(nativeScope.nativeProducerBindingSha256 ? { nativeProducerBindingSha256: nativeScope.nativeProducerBindingSha256 } : {}),
          nativeRunId: nativeScope.nativeRunId,
          nativePdfExportPreset: nativeScope.nativePdfExportPreset,
        } : {}),
        ...(admissionBinding ? { sourceArtifactId: admissionBinding.sourceArtifactId, resolvedTargetDigest } : {}),
      },
    };
  };

  // The HTTP request names application objects only. All hashes, paths, actor
  // identities and native approval material are resolved by the server.
  const executionDescriptorSchema = z.strictObject({
    compositionId: z.string().min(1).max(200),
    fileId: z.string().min(1).max(200),
    planId: z.string().min(1).max(200),
    expectedVersion: z.number().int().positive(),
    operation: EditOperationSchema,
    // Preserve the producer's JSON bytes because its digest uses JSON.stringify.
    overflowLayoutJson: z.string().max(800_000).optional(),
  });
  async function resolveExecutionDescriptor(value: unknown) {
    try {
      canonicalizeUtf8NfcJson(value, { isProxy: nodeTypes.isProxy });
    } catch (error) {
      if (error instanceof CanonicalizationError) {
        throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
      }
      throw error;
    }
    const parsed = executionDescriptorSchema.parse(value);
    // The server derives the stable production identity; callers cannot mint
    // another run for the same composition, source article and target story.
    let productionRunId: string;
    try {
      productionRunId = 'r59-' + sha256Utf8NfcJson([
        parsed.compositionId, parsed.operation.sourceArticleId ?? null, parsed.operation.target.storyId ?? null,
      ]);
    } catch (error) {
      if (error instanceof CanonicalizationError) {
        throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
      }
      throw error;
    }
    const descriptor = parsed;
    const operation = { ...descriptor.operation, requiresApproval: true };
    if (operation.operation !== 'replace_story_content' || !operation.target.storyId) {
      throw new Error('EXECUTION_AUTHORITY_UNSUPPORTED_OPERATION');
    }
    const native = await resolveNativePublishingScope(descriptor.compositionId, operation, productionRunId);
    let overflowLayout: ReturnType<typeof validateOverflowLayoutBinding>['layout'] | undefined;
    if (native.nativeProducer === 'overflow-safe-v1') {
      const binding = native.nativeComposition.producerBinding;
      const json = descriptor.overflowLayoutJson;
      if (!binding || !json || crypto.createHash('sha256').update(json, 'utf8').digest('hex') !== binding.overflowLayoutSha256) {
        throw new Error('EXECUTION_AUTHORITY_OVERFLOW_LAYOUT_MISMATCH');
      }
      const validated = validateOverflowLayoutBinding(JSON.parse(json), {
        expectedStoryId: native.nativeStoryId,
        expectedSourceTextHash: binding.sourceTextHash,
        expectedPlanRevision: descriptor.expectedVersion,
        expectedSourceDocumentSha256: native.nativeComposition.idmlSourceSha256,
        expectedFrameAssignmentsHash: binding.frameAssignmentsHash,
      });
      if (validated.binding.typographyHash !== binding.typographyHash ||
          canonicalizeUtf8NfcJson(validated.binding.orderedFrameIds, { isProxy: nodeTypes.isProxy }) !==
            canonicalizeUtf8NfcJson(binding.orderedFrameIds, { isProxy: nodeTypes.isProxy }) ||
          validated.layout.totalPagesUsed !== binding.totalPagesUsed ||
          validated.layout.totalFramesUsed !== binding.totalFramesUsed) {
        throw new Error('EXECUTION_AUTHORITY_OVERFLOW_BINDING_MISMATCH');
      }
      overflowLayout = validated.layout;
    } else if (descriptor.overflowLayoutJson !== undefined) {
      throw new Error('EXECUTION_AUTHORITY_UNEXPECTED_OVERFLOW_LAYOUT');
    }
    const file = repository.getFile(descriptor.fileId);
    if (!file || file.kind !== 'idml' || native.nativeComposition.idmlSourceFileId !== file.fileId ||
        native.nativeComposition.projectId !== file.projectId || native.nativeComposition.planId !== descriptor.planId ||
        native.nativeComposition.planVersion !== descriptor.expectedVersion || native.nativeStoryId !== operation.target.storyId) {
      throw new Error('EXECUTION_AUTHORITY_SOURCE_MISMATCH');
    }
    const matches = (await artifactStore.list()).filter(a => a.kind === 'source' && a.projectId === file.projectId && a.sha256 === file.sha256);
    if (matches.length !== 1) throw new Error('EXECUTION_AUTHORITY_SOURCE_AMBIGUOUS');
    const sourceArtifact = matches[0]!;
    const { scope, report } = (() => {
      try {
        const built = buildApprovalScope(file.fileId, descriptor.planId, descriptor.expectedVersion,
          operation, { sourceArtifactId: sourceArtifact.artifactId }, true, native);
        canonicalizeUtf8NfcJson(built.scope, { isProxy: nodeTypes.isProxy });
        return built;
      } catch (error) {
        if (error instanceof CanonicalizationError) {
          throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
        }
        throw error;
      }
    })();
    const archetypes = repository.getProjectArchetypes(file.projectId);
    const semanticContext = getOperationContext(report, file.sha256,
      new Set(archetypes.map(a => a.archetypeId)), new Set());
    validateStoryTarget({ ...operation, requiresApproval: false }, semanticContext);
    // Persist only JSON data; the same projection is recomputed before dispatch.
    return { descriptor, productionRunId, scope, operation, native, semanticContext, sourceArtifact, overflowLayout };
  }
  const executionAuthorityRoot = path.resolve(options.executionAuthorityRoot ?? path.join(dataRoot, 'execution-authority-v1'));
  function executionWorkspaceIdentity() {
    const root = realpathSync(executionAuthorityRoot);
    const stat = statSync(root, { bigint: true });
    return crypto.createHash('sha256').update(JSON.stringify([root, String(stat.dev), String(stat.ino)])).digest('hex');
  }
  function executionProjection(resolved: Awaited<ReturnType<typeof resolveExecutionDescriptor>>) {
    return { productionRunId: resolved.productionRunId, workspaceIdentity: executionWorkspaceIdentity(),
      descriptor: resolved.descriptor, approvalScope: resolved.scope };
  }
  registerExecutionAuthorityRoutes(app, {
    authenticate: (req) => isSameOriginLoopbackBrowserRequest(req)
      ? localPairing.authenticate(getCookie(req, 'folio_local_session'))?.actorId ?? null : null,
    wrapRoute: wrapWriterRoute,
    assertWritable,
    resolveScope: async (value) => executionProjection(await resolveExecutionDescriptor(value)),
    openAuthority: () => {
      const receipts = approvalHmacKey ? createCoordinatedRecoveryReceipts({
        directory: path.join(executionAuthorityRoot, 'recovery-receipts'), key: Buffer.from(approvalHmacKey, 'utf8'),
        ...(options.now ? { now: options.now } : {}),
      }) : undefined;
      return openExecutionAuthority({ dataRoot: executionAuthorityRoot,
        ...(receipts ? { recoveryVerifier: receipts.verifier, preIntentVerifier: receipts.preIntentVerifier } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(writerFenceToken ? { fenceToken: writerFenceToken } : {}),
      });
    },
    execute: async (authority, input) => {
      // The coordinator owns the durable reservation and terminal outcome. No
      // legacy job admission or caller supplied native request is accepted.
      if (!approvalHmacKey) {
        throw new Error('EXECUTION_AUTHORITY_NATIVE_KEY_UNAVAILABLE');
      }
      const verifyApproval: VerifyNativePublishingApproval = (
        approval,
        request,
        sourceDocxSha256,
        templateInddSha256,
        outputScope,
        approvedPdfExportPreset,
        composedIdmlSha256,
      ) => verifyNativePublishingApprovalWithKey(
        approval,
        request,
        sourceDocxSha256,
        templateInddSha256,
        outputScope,
        approvedPdfExportPreset,
        composedIdmlSha256,
        approvalHmacKey,
      );
      const worker = createCoordinatedNativeWorker<ReturnType<typeof executionProjection>>({
        trustedDataRoot: executionAuthorityRoot,
        verifyApproval,
        resolveRequest: async (execution) => {
          // Capture before any asynchronous resolver work. Repository records
          // are application-owned and changed cooperatively on this JS thread.
          // Artifact bytes are independently verified by the store and the
          // materializer. The admitted source artifact identity is in scope.
          const descriptor = execution.scope.descriptor;
          const assertFresh = createExecutionDispatchFence(() => {
            const composition = repository.getIssueComposition(descriptor.compositionId);
            const complete = isIssueCompositionRecordComplete(composition) ? composition : undefined;
            const project = composition ? (repository.getProject(composition.projectId) ?? null) : null;
            const designProfile = composition ? (repository.getProjectDesignProfile(composition.projectId) ?? null) : null;
            const fileIds = [...new Set([
              descriptor.fileId,
              ...(complete ? [complete.idmlSourceFileId, ...complete.articles.map(a => a.docxFileId)] : []),
            ])];
            const articleIds = [...new Set([
              ...(descriptor.operation.sourceArticleId ? [descriptor.operation.sourceArticleId] : []),
              ...(complete?.articles.map(a => a.articleId) ?? []),
            ])];
            const hashBytes = (bytes: Buffer | undefined) => bytes
              ? crypto.createHash('sha256').update(bytes).digest('hex') : null;
            return {
              workspaceIdentity: executionWorkspaceIdentity(),
              composition: composition ?? null,
              plan: repository.getIssuePlan(descriptor.planId) ?? null,
              report: repository.getIdmlReport(descriptor.fileId) ?? null,
              files: fileIds.map(id => ({ id, record: repository.getFile(id) ?? null,
                bytesSha256: hashBytes(repository.getFileBuffer(id)) })),
              articles: articleIds.map(id => ({ id, record: repository.getArticle(id) ?? null })),
              project,
              designProfile,
            };
          });
          const resolved = await resolveExecutionDescriptor(descriptor);
          assertFresh();
          // An async resolver may have observed an intermediate record even
          // when the final snapshot has returned to its original value.
          if (canonicalizeUtf8NfcJson(resolved.native.nativeComposition, { isProxy: nodeTypes.isProxy }) !==
              canonicalizeUtf8NfcJson(repository.getIssueComposition(descriptor.compositionId), { isProxy: nodeTypes.isProxy })) {
            throw new Error('EXECUTION_AUTHORITY_SCOPE_STALE');
          }
          const sourceBytes = repository.getFileBuffer(descriptor.fileId);
          if (!sourceBytes || crypto.createHash('sha256').update(sourceBytes).digest('hex') !== resolved.scope.sourceSha256) {
            throw new Error('EXECUTION_AUTHORITY_SOURCE_MISMATCH');
          }
          if (canonicalizeUtf8NfcJson(executionProjection(resolved), { isProxy: nodeTypes.isProxy }) !==
              canonicalizeUtf8NfcJson(execution.scope, { isProxy: nodeTypes.isProxy })) {
            throw new Error('EXECUTION_AUTHORITY_SCOPE_STALE');
          }
          const admission = authority.getAdmission(execution.runId, execution.actorId, execution.admissionId);
          if (admission.state !== 'reserved') throw new Error('EXECUTION_AUTHORITY_INVALID_STATE');
          const { scope, operation, native, semanticContext, overflowLayout } = resolved;
          const article = native.nativeComposition.articles.find(a => a.articleId === operation.sourceArticleId);
          const docx = article && repository.getFileBuffer(article.docxFileId);
          const composed = await artifactStore.read(native.nativeComposition.derivativeArtifactId!);
          if (!docx || crypto.createHash('sha256').update(docx).digest('hex') !== native.nativeSourceDocxSha256 ||
              crypto.createHash('sha256').update(composed).digest('hex') !== native.nativeComposedIdmlSha256) {
            throw new Error('EXECUTION_AUTHORITY_SOURCE_MISMATCH');
          }
          const workspaceRoot = realpathSync(executionAuthorityRoot);
          const [docxPath, composedIdmlPath] = await Promise.all([
            materializeExecutionInput(workspaceRoot, docx, native.nativeSourceDocxSha256, 'docx'),
            materializeExecutionInput(workspaceRoot, composed, native.nativeComposedIdmlSha256, 'idml'),
          ]);
          const outputScope = path.join(workspaceRoot, '.local', 'artifacts', 'publishing', resolved.productionRunId);
          const nativeAuthorityContract = {
            contractId: NATIVE_AUTHORITY_CONTRACT_ID,
            contractVersion: NATIVE_AUTHORITY_CONTRACT_VERSION,
            schemaFingerprint: NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
          };
          const approval = signNativePublishingApproval({
            jobId: admission.jobId, actorId: execution.actorId, operationId: operation.operationId,
            operation: 'native-publish', sourceDocxSha256: native.nativeSourceDocxSha256,
            sourceIdmlSha256: scope.sourceSha256, templateInddSha256: null,
            composedIdmlSha256: native.nativeComposedIdmlSha256, documentFingerprint: scope.documentFingerprint,
            targetStoryId: native.nativeStoryId, expectedVersion: descriptor.expectedVersion,
            planVersion: descriptor.expectedVersion, outputScope, pdfExportPreset: native.nativePdfExportPreset,
            nativeAuthorityContract, producer: native.nativeProducer,
            ...(native.nativeProducerBindingSha256 ? { producerBindingSha256: native.nativeProducerBindingSha256 } : {}),
            approvedAt: new Date(admission.issuedAt).toISOString(), expiresAt: new Date(admission.expiresAt).toISOString(),
          }, approvalHmacKey);
          const admissionClaim: AdmissionClaimBinding = {
            claimId: execution.admissionId, jobId: admission.jobId, approvalId: admission.approvalId,
            actorId: execution.actorId, operationId: operation.operationId,
            requestDigest: admission.requestDigest, bindingDigest: execution.scopeDigest,
            operationDigest: scope.operationDigest, resolvedTargetDigest: scope.resolvedTargetDigest!,
            sourceArtifactId: resolved.sourceArtifact.artifactId, sourceSha256: scope.sourceSha256,
            sourceDocxSha256: native.nativeSourceDocxSha256, composedIdmlSha256: native.nativeComposedIdmlSha256,
            documentFingerprint: scope.documentFingerprint, targetStoryId: native.nativeStoryId,
            expectedVersion: descriptor.expectedVersion, planVersion: descriptor.expectedVersion, outputScope,
            nativePublishScope: { producer: native.nativeProducer, nativeAuthorityContract,
              compositionId: native.nativeCompositionId, sourceDocxSha256: native.nativeSourceDocxSha256,
              composedIdmlSha256: native.nativeComposedIdmlSha256, runId: resolved.productionRunId,
              ...(native.nativeProducerBindingSha256 ? { producerBindingSha256: native.nativeProducerBindingSha256 } : {}),
              pdfExportPreset: native.nativePdfExportPreset },
            state: 'job_admitted' as const,
          };
          const claimJson = canonicalizeUtf8NfcJson(admissionClaim, { isProxy: nodeTypes.isProxy });
          const request: NativePublishingRequest = {
            jobId: admission.jobId, docxPath, composedIdmlPath, targetStoryId: native.nativeStoryId,
            semanticContext, expectedVersion: descriptor.expectedVersion, currentPlanVersion: descriptor.expectedVersion,
            expectedDocumentFingerprint: scope.documentFingerprint, approvedOperationId: operation.operationId,
            ...(overflowLayout ? { overflowLayout } : {}),
            approval, admissionClaim,
            options: {
              runId: resolved.productionRunId, workspaceRoot, pdfExportPreset: native.nativePdfExportPreset,
              admissionClaimVerifier: (claim) => {
                if (canonicalizeUtf8NfcJson(claim, { isProxy: nodeTypes.isProxy }) !== claimJson) {
                  throw new Error('EXECUTION_AUTHORITY_CLAIM_MISMATCH');
                }
              },
              // Dispatch and terminal transitions are recorded by the coordinator.
              jobLifecycleHooks: {
                onBeforeDispatch: async () => { throw new Error('EXECUTION_AUTHORITY_COORDINATOR_REQUIRED'); },
                onSucceeded: () => {}, onFailed: () => {}, onUnknownOutcome: () => {},
              },
            },
          };
          assertFresh();
          return { request, assertFresh, binding: { runId: execution.runId, actorId: execution.actorId,
            admissionId: execution.admissionId, reservationId: execution.reservationId,
            scopeDigest: execution.scopeDigest, jobId: admission.jobId } };
        },
      });
      const port = {
        ...authority,
        getRun: (runId: string, actorId: string) => {
          const run = authority.getRun(runId, actorId);
          // The worker re-resolves and compares this persisted projection before use.
          return { ...run, scope: run.scope as ReturnType<typeof executionProjection> };
        },
      };
      return new ExecutionCoordinator(port, worker).execute(input);
    },
    ...(options.now ? { now: options.now } : {}),
  });

  app.post('/api/operations/approvals', strictJsonPreflightMiddleware, wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_APPROVAL_ORIGIN_REQUIRED', nativeMutationEnabled: false });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', nativeMutationEnabled: false });
    try {
      const rawBodyText = (req as express.Request & { rawBodyText?: string }).rawBodyText;
      if (rawBodyText !== undefined) {
        assertNoDuplicateRawJsonKeys(rawBodyText);
      }
      if (req.body !== undefined) {
        canonicalizeUtf8NfcJson(req.body, { isProxy: nodeTypes.isProxy });
      }
      const { fileId, operation, planId, expectedVersion, expiresInSeconds, nativePublish, compositionId, idempotencyKey } = req.body ?? {};
      if (nativePublish !== undefined && typeof nativePublish !== 'boolean') {
        return res.status(400).json({ error: 'INVALID_NATIVE_PUBLISH_SCOPE' });
      }
      if (nativePublish === true) return res.status(409).json({ error: 'EXECUTION_AUTHORITY_REQUIRED', nativeMutationEnabled: false });
      canonicalizeUtf8NfcJson(operation, { isProxy: nodeTypes.isProxy });
      canonicalizeUtf8NfcJson(
        {
          fileId: fileId ?? null,
          planId: planId ?? null,
          ...(compositionId !== undefined ? { compositionId } : {}),
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        },
        { isProxy: nodeTypes.isProxy },
      );
      const parsedOperation = EditOperationSchema.parse(operation);
      if (!isMutatingOperation(parsedOperation.operation)) {
        return res.status(400).json({ error: 'READ_ONLY_OPERATION_DOES_NOT_NEED_APPROVAL' });
      }
      if (typeof planId !== 'string' || !Number.isSafeInteger(expectedVersion)) {
        return res.status(400).json({ error: 'ISSUE_PLAN_VERSION_REQUIRED' });
      }
      const targetFile = repository.getFile(String(fileId || ''));
      if (!targetFile || targetFile.kind !== 'idml') {
        throw new Error('IDML_DOCUMENT_NOT_FOUND');
      }
      const sourceArtifact = await ensureSourceArtifactForFile(targetFile);
      const effectiveOperation = { ...parsedOperation, requiresApproval: true };
      const nativeScope = nativePublish === true
        ? await resolveNativePublishingScope(compositionId, effectiveOperation, idempotencyKey)
        : undefined;
      if (nativeScope && (nativeScope.nativeComposition.projectId !== targetFile.projectId ||
          nativeScope.nativeComposition.planId !== planId || nativeScope.nativeComposition.planVersion !== expectedVersion ||
          nativeScope.nativeComposition.idmlSourceFileId !== String(fileId || '') || nativeScope.nativeStoryId !== effectiveOperation.target.storyId)) {
        throw new Error('NATIVE_PUBLISH_COMPOSITION_SCOPE_MISMATCH');
      }
      const { scope, report } = buildApprovalScope(
        String(fileId || ''),
        planId,
        expectedVersion,
        effectiveOperation,
        { sourceArtifactId: sourceArtifact.artifactId },
        nativePublish === true,
        nativeScope,
      );
      const archetypes = repository.getProjectArchetypes(targetFile.projectId);
      const semanticContext = getOperationContext(
        report,
        scope.sourceSha256,
        new Set(archetypes.map((archetype) => archetype.archetypeId)),
        new Set()
      );
      // Approval recording follows a full preflight, but never executes a native mutation.
      validateStoryTarget({ ...effectiveOperation, requiresApproval: false }, semanticContext);
      const requestedTtl = Number(expiresInSeconds ?? 300);
      if (!Number.isInteger(requestedTtl) || requestedTtl < 1 || requestedTtl > 900) {
        return res.status(400).json({ error: 'APPROVAL_TTL_OUT_OF_RANGE' });
      }
      canonicalizeUtf8NfcJson(scope, { isProxy: nodeTypes.isProxy });
      assertWritable();
      const approval = await approvalStore.create(
        scope,
        identity.actorId,
        new Date((options.now ?? Date.now)() + requestedTtl * 1000).toISOString()
      );
      return res.status(201).json({
        approval,
        contractRef: {
          contractId: APPROVAL_CONSUMPTION_CONTRACT_ID,
          contractVersion: APPROVAL_CONSUMPTION_CONTRACT_VERSION,
          schemaFingerprint: APPROVAL_CONSUMPTION_SCHEMA_FINGERPRINT,
        },
        nativeMutationEnabled: false,
      });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      if (error instanceof CanonicalizationError) {
        return res.status(422).json({ error: error.code, detail: error.message, nativeMutationEnabled: false });
      }
      return res.status(422).json({ error: (error as Error).message, nativeMutationEnabled: false });
    }
  }));

  app.post('/api/operations/approvals/:approvalId/revoke', wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_APPROVAL_ORIGIN_REQUIRED' });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    try {
      assertWritable();
      const revoked = await approvalStore.revoke(req.params.approvalId, identity.actorId);
      return res.json({ approval: revoked, nativeMutationEnabled: false });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(422).json({ error: (error as Error).message, nativeMutationEnabled: false });
    }
  }));

  // Semantic preflight and approval verification are read-only; no route in G0-POLICY performs native writes.
  app.post('/api/operations/validate', async (req, res) => {
    try {
      const { fileId, operation, planId, expectedVersion, approvalId, nativePublish, compositionId, idempotencyKey } = req.body ?? {};
      const file = repository.getFile(String(fileId || ''));
      const report = repository.getIdmlReport(String(fileId || ''));
      if (!file || file.kind !== 'idml' || !report) {
        return res.status(404).json({ error: 'Hedef IDML denetim raporu bulunamadı.' });
      }
      const parsedOp = EditOperationSchema.parse(operation);
      const requiresApproval = isMutatingOperation(parsedOp.operation) || parsedOp.requiresApproval;
      const semanticOperation = { ...parsedOp, requiresApproval: false };
      const archetypes = repository.getProjectArchetypes(file.projectId);
      let authorizationStatus: 'not-required' | 'approval-required' | 'recorded-approval-verified' = 'not-required';

      // Complete the read-only semantic preflight before reporting any authorization success.
      const result = validateStoryTarget(
        semanticOperation,
        getOperationContext(
          report,
          file.sha256,
          new Set(archetypes.map((archetype) => archetype.archetypeId)),
          new Set()
        )
      );

      if (requiresApproval) {
        authorizationStatus = 'approval-required';
        if (typeof planId !== 'string' || !Number.isSafeInteger(expectedVersion) || typeof approvalId !== 'string') {
          return res.status(422).json({
            valid: false,
            authorizationStatus,
            nativeMutationEnabled: false,
            error: 'ONAY_GEREKLI: Güncel sayı planına bağlı sunucu onayı gereklidir.',
          });
        }
        const approvalOperation = { ...parsedOp, requiresApproval: true };
        const storedApproval = await approvalStore.get(approvalId);
        const admissionBinding = storedApproval?.scope.sourceArtifactId !== undefined
          ? { sourceArtifactId: storedApproval.scope.sourceArtifactId }
          : undefined;
        const nativeScope = nativePublish === true
          ? await resolveNativePublishingScope(compositionId, approvalOperation, idempotencyKey)
          : undefined;
        if (nativeScope && (nativeScope.nativeComposition.projectId !== file.projectId ||
            nativeScope.nativeComposition.planId !== planId || nativeScope.nativeComposition.planVersion !== expectedVersion ||
            nativeScope.nativeComposition.idmlSourceFileId !== file.fileId || nativeScope.nativeStoryId !== approvalOperation.target.storyId)) {
          throw new Error('NATIVE_PUBLISH_COMPOSITION_SCOPE_MISMATCH');
        }
        const { scope } = buildApprovalScope(file.fileId, planId, expectedVersion, approvalOperation, admissionBinding, nativePublish === true, nativeScope);
        const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
        const approvalVerified = identity
          ? await approvalStore.verify(approvalId, scope, identity.actorId)
          : false;
        if (!approvalVerified) {
          return res.status(422).json({
            valid: false,
            authorizationStatus,
            nativeMutationEnabled: false,
            error: 'ONAY_GEREKLI: Sunucu tarafından kaydedilen, güncel ve kullanılmamış bir onay bulunamadı.',
          });
        }
        authorizationStatus = 'recorded-approval-verified';
      }

      return res.json({
        valid: result.valid,
        authorizationStatus,
        nativeMutationEnabled: false,
        preservationStatus: result.preservationStatus,
        message: `İşlem (${parsedOp.operationId}) salt okunur anlamsal ön kontrolden geçti; yerel belge değişikliği devre dışıdır.`,
      });
    } catch (err) {
      return res.status(422).json({
        valid: false,
        authorizationStatus: 'denied',
        nativeMutationEnabled: false,
        error: (err as Error).message,
      });
    }
  });

  // Atomic single-use approval consumption + durable queued job admission (Option B).
  // Preserves nativeMutationEnabled: false and never dispatches to live InDesign.
  app.post('/api/operations/admit', wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const disabled = { nativeMutationEnabled: false, nativeCommandDispatches: 0 as const };
    if (!isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_ADMISSION_ORIGIN_REQUIRED', ...disabled });
    }
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'ERR_SCHEMA_FIELD_VIOLATION', code: 'ERR_SCHEMA_FIELD_VIOLATION', ...disabled });
    }
    const record = body as Record<string, unknown>;
    if (record.nativePublish !== undefined && typeof record.nativePublish !== 'boolean') {
      return res.status(400).json({ error: 'INVALID_NATIVE_PUBLISH_SCOPE', ...disabled });
    }
    if (Object.is(record.nativePublish, true)) {
      return res.status(409).json({ error: 'EXECUTION_AUTHORITY_REQUIRED', ...disabled });
    }
    if (Object.hasOwn(record, 'actorId')) {
      return res.status(403).json({ error: 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', code: 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', ...disabled });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) {
      return res.status(401).json({ error: 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', code: 'ERR_UNAUTHENTICATED_OR_ACTOR_OVERRIDE', ...disabled });
    }

    const allowedAdmissionBodyKeys = new Set([
      'contractId',
      'contractVersion',
      'schemaFingerprint',
      'projectId',
      'fileId',
      'planId',
      'expectedVersion',
      'approvalId',
      'idempotencyKey',
      'mode',
      'operation',
      'bindingDigest',
      'operationDigest',
      'resolvedTargetDigest',
      'sourceSha256',
      'sourceArtifactId',
      'documentFingerprint',
      'hostObservation',
      'allowSyntheticHostClaimPromotion',
      'nativePublish',
      'compositionId',
    ]);
    for (const key of Object.keys(record)) {
      if (!allowedAdmissionBodyKeys.has(key)) {
        return res.status(422).json({
          error: 'ERR_SCHEMA_FIELD_VIOLATION',
          code: 'ERR_SCHEMA_FIELD_VIOLATION',
          message: `Unrecognized admission field: ${key}`,
          ...disabled,
        });
      }
    }

    try {
      const fileId = typeof record.fileId === 'string' ? record.fileId : '';
      const resolvedFile = fileId ? repository.getFile(fileId) : undefined;
      const projectId = typeof record.projectId === 'string'
        ? record.projectId
        : (resolvedFile?.projectId ?? '');
      const rawBodyJson = (req as express.Request & { rawBodyText?: string }).rawBodyText;
      let nativeScope: Awaited<ReturnType<typeof resolveNativePublishingScope>> | undefined;
      if (record.nativePublish === true) {
        if (!approvalHmacKey) throw new Error('NATIVE_APPROVAL_ISSUANCE_DISABLED_KEY_NOT_CONFIGURED');
        nativeScope = await resolveNativePublishingScope(record.compositionId, record.operation, record.idempotencyKey);
        const candidate = nativeScope.nativeComposition;
        if (candidate.projectId !== projectId || candidate.planId !== record.planId || candidate.planVersion !== record.expectedVersion ||
            candidate.idmlSourceFileId !== fileId || candidate.idmlSourceSha256 !== resolvedFile?.sha256) {
          throw new Error('NATIVE_PUBLISH_COMPOSITION_IDENTITY_MISMATCH');
        }
      }

      assertWritable();
      const result = await admitApprovedNativeOperation({
        claimJournal,
        approvalStore,
        jobStore,
        sessionIdentity: identity,
        callerSuppliedActorId: record.actorId,
        contractId: record.contractId,
        contractVersion: record.contractVersion,
        schemaFingerprint: record.schemaFingerprint,
        projectId,
        fileId,
        planId: typeof record.planId === 'string' ? record.planId : '',
        expectedVersion: record.expectedVersion as number,
        approvalId: typeof record.approvalId === 'string' ? record.approvalId : '',
        idempotencyKey: typeof record.idempotencyKey === 'string' ? record.idempotencyKey : '',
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
        ...(nativeScope ? { nativePublishScope: {
          compositionId: nativeScope.nativeCompositionId,
          producer: nativeScope.nativeProducer,
          sourceDocxSha256: nativeScope.nativeSourceDocxSha256,
          composedIdmlSha256: nativeScope.nativeComposedIdmlSha256,
          ...(nativeScope.nativeProducerBindingSha256 ? { producerBindingSha256: nativeScope.nativeProducerBindingSha256 } : {}),
          runId: nativeScope.nativeRunId,
          pdfExportPreset: nativeScope.nativePdfExportPreset,
          nativeAuthorityContract: {
            contractId: NATIVE_AUTHORITY_CONTRACT_ID,
            contractVersion: NATIVE_AUTHORITY_CONTRACT_VERSION,
            schemaFingerprint: NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
          },
        } } : {}),
        now: options.now,
        resolveCurrentState: async () => {
          const file = repository.getFile(fileId);
          const report = repository.getIdmlReport(fileId);
          const plan = repository.getIssuePlan(typeof record.planId === 'string' ? record.planId : '');
          if (!file || file.kind !== 'idml' || !report || !plan) {
            throw new ApprovalAdmissionError(
              'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
              404,
              'IDML_DOCUMENT_OR_PLAN_NOT_FOUND',
            );
          }
          const sourceArtifact = (await artifactStore.list()).find(
            (item) => item.kind === 'source' && item.projectId === file.projectId && item.sha256 === file.sha256,
          );
          if (!sourceArtifact) {
            throw new ApprovalAdmissionError(
              'ERR_STALE_SOURCE_OR_PLAN_IDENTITY',
              409,
              'SOURCE_ARTIFACT_NOT_FOUND',
            );
          }
          const archetypes = repository.getProjectArchetypes(file.projectId);
          const semanticContext = getOperationContext(
            report,
            file.sha256,
            new Set(archetypes.map((archetype) => archetype.archetypeId)),
            new Set(),
          );
          return { file, report, plan, sourceArtifact, semanticContext };
        },
      });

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

      let nativePublishingApproval: NativePublishingApproval | undefined;
      let nativeAdmissionClaim;
      if (record.nativePublish === true && result.job && result.claim && nativeScope) {
        const approval = await approvalStore.get(result.claim.approvalId);
        const operation = EditOperationSchema.parse(record.operation);
        const operationDigest = sha256Utf8NfcJson(record.operation);
        if (!approval || approval.consumedAt === null || approval.revokedAt !== null || approval.actorId !== identity.actorId ||
            approval.scope.nativePublish !== true || !approval.scope.capabilities.includes('native-publish') ||
            approval.scope.operationDigest !== result.claim.operationDigest || result.claim.operationDigest !== operationDigest ||
            approval.scope.documentId !== nativeScope.nativeComposition.idmlSourceFileId ||
            approval.scope.sourceSha256 !== nativeScope.nativeComposition.idmlSourceSha256 ||
            approval.scope.planId !== nativeScope.nativeComposition.planId || approval.scope.planVersion !== nativeScope.nativeComposition.planVersion ||
            approval.scope.nativeCompositionId !== nativeScope.nativeCompositionId ||
            approval.scope.nativeSourceDocxSha256 !== nativeScope.nativeSourceDocxSha256 ||
            approval.scope.nativeComposedIdmlSha256 !== nativeScope.nativeComposedIdmlSha256 ||
            approval.scope.nativeProducerBindingSha256 !== nativeScope.nativeProducerBindingSha256 ||
            approval.scope.nativeRunId !== nativeScope.nativeRunId ||
            approval.scope.nativePdfExportPreset !== nativeScope.nativePdfExportPreset ||
            result.claim.projectId !== nativeScope.nativeComposition.projectId || result.claim.actorId !== identity.actorId) {
          throw new Error('NATIVE_PUBLISH_CONSUMED_APPROVAL_SCOPE_MISMATCH');
        }
        const runId = nativeScope.nativeRunId;
        const outputScope = path.resolve(process.cwd(), '.local', 'artifacts', 'publishing', runId);
        nativeAdmissionClaim = {
          claimId: result.claim.claimId,
          jobId: result.claim.jobId,
          approvalId: result.claim.approvalId,
          actorId: result.claim.actorId,
          operationId: operation.operationId,
          requestDigest: result.claim.requestDigest,
          bindingDigest: result.claim.bindingDigest,
          operationDigest: result.claim.operationDigest,
          resolvedTargetDigest: result.claim.resolvedTargetDigest,
          sourceArtifactId: result.claim.sourceArtifactId,
          sourceSha256: nativeScope.nativeComposition.idmlSourceSha256,
          sourceDocxSha256: nativeScope.nativeSourceDocxSha256,
          composedIdmlSha256: nativeScope.nativeComposedIdmlSha256,
          documentFingerprint: approval.scope.documentFingerprint,
          targetStoryId: operation.target.storyId!,
          expectedVersion: nativeScope.nativeComposition.planVersion,
          planVersion: nativeScope.nativeComposition.planVersion,
          outputScope,
          nativePublishScope: {
            compositionId: nativeScope.nativeCompositionId,
            producer: nativeScope.nativeProducer,
            nativeAuthorityContract: {
              contractId: NATIVE_AUTHORITY_CONTRACT_ID,
              contractVersion: NATIVE_AUTHORITY_CONTRACT_VERSION,
              schemaFingerprint: NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
            },
            sourceDocxSha256: nativeScope.nativeSourceDocxSha256,
            composedIdmlSha256: nativeScope.nativeComposedIdmlSha256,
            ...(nativeScope.nativeProducerBindingSha256 ? { producerBindingSha256: nativeScope.nativeProducerBindingSha256 } : {}),
            runId: nativeScope.nativeRunId,
            pdfExportPreset: nativeScope.nativePdfExportPreset,
          },
          state: 'job_admitted' as const,
        };
        nativePublishingApproval = signNativePublishingApproval({
          jobId: result.job.jobId,
          actorId: identity.actorId,
          operationId: operation.operationId,
          operation: 'native-publish',
          sourceDocxSha256: nativeScope.nativeSourceDocxSha256,
          sourceIdmlSha256: nativeScope.nativeComposition.idmlSourceSha256,
          templateInddSha256: null,
          composedIdmlSha256: nativeScope.nativeComposedIdmlSha256,
          documentFingerprint: approval.scope.documentFingerprint,
          targetStoryId: operation.target.storyId!,
          expectedVersion: nativeScope.nativeComposition.planVersion,
          planVersion: nativeScope.nativeComposition.planVersion,
          outputScope,
          pdfExportPreset: nativeScope.nativePdfExportPreset,
          nativeAuthorityContract: {
            contractId: NATIVE_AUTHORITY_CONTRACT_ID,
            contractVersion: NATIVE_AUTHORITY_CONTRACT_VERSION,
            schemaFingerprint: NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
          },
          producer: nativeScope.nativeProducer,
          ...(nativeScope.nativeProducerBindingSha256 ? { producerBindingSha256: nativeScope.nativeProducerBindingSha256 } : {}),
          approvedAt: approval.createdAt,
          expiresAt: approval.expiresAt,
        }, approvalHmacKey!);
      }

      return res.status(result.outcome === 'admitted' ? 201 : 200).json({
        status: result.outcome,
        jobId: result.job?.jobId,
        job: result.job,
        claim: result.claim,
        digests: result.digests,
        ...(nativePublishingApproval ? { nativePublishingApproval, nativeAdmissionClaim } : {}),
        ...disabled,
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      if (err instanceof IdempotencyConflictError) {
        return res.status(409).json({
          error: 'ERR_IDEMPOTENCY_CONFLICT',
          code: 'ERR_IDEMPOTENCY_CONFLICT',
          message: err.message,
          ...disabled,
        });
      }
      if (err instanceof ApprovalAdmissionError) {
        return res.status(err.httpStatus).json({
          error: err.code,
          code: err.code,
          reason: err.reason,
          message: err.message,
          ...disabled,
        });
      }
      return res.status(422).json({
        error: 'ERR_ADMISSION_FAILED',
        message: (err as Error).message,
        ...disabled,
      });
    }
  }));

  // Read-only, project-scoped projection for durable job history. Keep host/worker
  // lifecycle material private to the local job journal.
  app.get('/api/render-jobs', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const projectId = req.query.projectId;
    if (typeof projectId !== 'string' || !projectId.trim()) {
      return res.status(400).json({ error: 'PROJECT_ID_REQUIRED' });
    }
    if (!repository.hasProject(projectId)) return res.status(404).json({ error: 'PROJECT_NOT_FOUND' });
    const jobs = (await jobStore.list())
      .filter((job) => job.projectId === projectId)
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
      .map((job) => ({
        jobId: job.jobId,
        state: job.state,
        jobVersion: job.jobVersion,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        ...(job.failureCode ? { failureCode: job.failureCode } : {}),
        resultArtifactIds: job.resultArtifactIds ?? [],
      }));
    return res.json({ jobs });
  });

  // 15. POST /api/render-jobs
  app.post('/api/render-jobs', wrapWriterRoute(async (req, res) => {
    try {
      const { adapterId, projectId, issuePlanId, sourceFileId, idempotencyKey } = req.body ?? {};
      const adapter =
        adapterId === 'adobe-indesign-uxp-bridge' ? indesignAdapter : dryRunAdapter;

      if (adapter === indesignAdapter) {
        const result = await adapter.render({
          projectId: String(projectId || 'project-demo-mizan'),
          issuePlanId: String(issuePlanId || 'plan-demo-01'),
          designProfileVersion: '0.1.0',
          approvedOperations: [],
          outputDirectoryId: 'ephemeral-out',
        });
        return res.json({ ...result, nativeMutationEnabled: false });
      }

      if (typeof projectId !== 'string' || typeof issuePlanId !== 'string' ||
          typeof sourceFileId !== 'string' || typeof idempotencyKey !== 'string' ||
          !idempotencyKey.trim() || idempotencyKey.length > 256) {
        return res.status(400).json({ error: 'PROJECT_PLAN_SOURCE_AND_IDEMPOTENCY_KEY_REQUIRED', nativeMutationEnabled: false });
      }
      const hasProject = repository.hasProject(projectId);
      const rawPlan = repository.getIssuePlan(issuePlanId);
      const plan = rawPlan?.projectId === projectId ? rawPlan : undefined;
      const rawSourceFile = repository.getFile(sourceFileId);
      const sourceFile = rawSourceFile && rawSourceFile.projectId === projectId && rawSourceFile.kind === 'idml' ? rawSourceFile : undefined;
      const sourceBytes = repository.getFileBuffer(sourceFileId);
      if (!hasProject || !plan || !sourceFile || !sourceBytes) {
        return res.status(404).json({ error: 'PROJECT_PLAN_OR_SOURCE_NOT_FOUND', nativeMutationEnabled: false });
      }
      let sourceArtifact = (await artifactStore.list()).find((item) =>
        item.kind === 'source' && item.projectId === projectId && item.sha256 === sourceFile.sha256
      );
      if (!sourceArtifact) {
        assertWritable();
        sourceArtifact = await artifactStore.putSource({ projectId, bytes: sourceBytes });
      }
      if (sourceArtifact.sha256 !== sourceFile.sha256 || sourceArtifact.sizeBytes !== sourceFile.sizeBytes) {
        return res.status(409).json({ error: 'SOURCE_ARTIFACT_IDENTITY_MISMATCH', nativeMutationEnabled: false });
      }
      const persistedSource = await artifactStore.read(sourceArtifact.artifactId);
      if (!persistedSource.equals(sourceBytes)) {
        return res.status(409).json({ error: 'SOURCE_ARTIFACT_CONTENT_MISMATCH', nativeMutationEnabled: false });
      }

      const requestIdentity = {
        projectId,
        issuePlanId,
        issuePlanVersion: plan.version,
        sourceFileId,
        sourceArtifactId: sourceArtifact.artifactId,
        sourceSha256: sourceArtifact.sha256,
        mode: 'inspect' as const,
        adapterId: String(adapterId || adapter.id),
      };
      const requestDigest = crypto.createHash('sha256').update(canonicalJson(requestIdentity)).digest('hex');
      const existing = await jobStore.findIdempotent(projectId, idempotencyKey);
      if (existing) {
        if (existing.requestDigest !== requestDigest) throw new IdempotencyConflictError();
        const artifacts = [];
        for (const artifactId of existing.resultArtifactIds ?? []) {
          const metadata = await artifactStore.get(artifactId);
          if (!metadata || !(await artifactStore.read(artifactId))) {
            return res.status(409).json({ error: 'PERSISTED_JOB_ARTIFACT_INTEGRITY_FAILURE', nativeMutationEnabled: false });
          }
          artifacts.push({ kind: 'report' as const, fileId: metadata.artifactId, sha256: metadata.sha256, validationStatus: metadata.validationStatus });
        }
        return res.status(200).json({
          jobId: existing.jobId,
          status: existing.state === 'succeeded' ? 'structurally-validated' : existing.state,
          artifacts,
          warnings: ['Kalıcı idempotent iş kaydı döndürüldü; geçici renderer ayrıntıları saklanmaz.'],
          job: existing,
          nativeMutationEnabled: false,
        });
      }

      assertWritable();
      let job = await jobStore.create({
        projectId,
        idempotencyKey,
        requestDigest,
        mode: 'inspect',
        documentId: sourceFile.fileId,
        sourceArtifactId: sourceArtifact.artifactId,
        sourceSha256: sourceArtifact.sha256,
        issuePlanId,
        issuePlanVersion: plan.version,
      });
      try {
        job = await jobStore.transition(job.jobId, 'running');
      } catch {
        const raced = await jobStore.findIdempotent(projectId, idempotencyKey);
        if (raced) return res.status(200).json({ jobId: raced.jobId, status: raced.state, artifacts: [], warnings: [], job: raced, nativeMutationEnabled: false });
        throw new Error('NATIVE_JOB_START_FAILED');
      }

      const result = await adapter.render({
        projectId,
        issuePlanId,
        designProfileVersion: '0.1.0',
        approvedOperations: [],
        outputDirectoryId: 'ephemeral-out',
      });
      const reportBytes = Buffer.from(JSON.stringify({
        schemaVersion: 1,
        reportType: 'folio-weave-dry-run-summary',
        jobId: job.jobId,
        adapterId: adapter.id,
        rendererStatus: result.status,
        sourceSha256: sourceArtifact.sha256,
        issuePlanId,
        issuePlanVersion: plan.version,
        warnings: result.warnings,
        recordedAt: new Date().toISOString(),
      }));
      const reportArtifact = await artifactStore.putDerivative({
        projectId,
        sourceArtifactId: sourceArtifact.artifactId,
        jobId: job.jobId,
        bytes: reportBytes,
        validationStatus: 'structural',
      });
      job = await jobStore.transition(job.jobId, result.status === 'failed' || result.status === 'not-configured' ? 'failed' : 'succeeded',
        result.status === 'failed' || result.status === 'not-configured'
          ? { failureCode: result.status, resultArtifactIds: [reportArtifact.artifactId] }
          : { resultArtifactIds: [reportArtifact.artifactId] });
      return res.status(201).json({
        ...result,
        jobId: job.jobId,
        job,
        artifacts: [{ kind: 'report', fileId: reportArtifact.artifactId, sha256: reportArtifact.sha256, validationStatus: reportArtifact.validationStatus }],
        nativeMutationEnabled: false,
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      if (err instanceof IdempotencyConflictError) {
        return res.status(409).json({ error: 'IDEMPOTENCY_KEY_REQUEST_CONFLICT', nativeMutationEnabled: false });
      }
      return res.status(400).json({ error: (err as Error).message, nativeMutationEnabled: false });
    }
  }));

  // 16. Explicit, short-lived consent and single-use Gemini request.
  app.post('/api/ai/consent', (req, res) => {
    const { projectId, articleId, disclosureVersion, confirmed } = req.body ?? {};
    if (confirmed !== true || disclosureVersion !== 'gemini-minimized-v1') return res.status(400).json({ error: 'AI_DISCLOSURE_CONFIRMATION_REQUIRED' });
    const normalizedProjectId = String(projectId || '');
    const project = repository.getProject(normalizedProjectId);
    const candidateArticle = typeof articleId === 'string' ? repository.getArticle(articleId) : undefined;
    const sourceFile = candidateArticle ? repository.getFile(candidateArticle.sourceFileId) : undefined;
    const article = candidateArticle && sourceFile?.projectId === normalizedProjectId ? candidateArticle : undefined;
    if (!project || !article) return res.status(404).json({ error: 'AI_ARTICLE_NOT_FOUND' });
    const grant = aiConsentGrants.issue(project.projectId, article.articleId, article.sourceSha256);
    return res.status(201).json({ grant, expiresInMs: 120000 });
  });
  app.post('/api/ai/consent/revoke', (req, res) => {
    const token = typeof req.body?.grant === 'string' ? req.body.grant : '';
    return res.json({ revoked: token ? aiConsentGrants.revoke(token) : false });
  });
  app.post('/api/ai/suggest-article', async (req, res) => {
    const { projectId, articleId, grant } = req.body ?? {};
    const normalizedProjectId = String(projectId || '');
    const project = repository.getProject(normalizedProjectId);
    const candidateArticle = typeof articleId === 'string' ? repository.getArticle(articleId) : undefined;
    const sourceFile = candidateArticle ? repository.getFile(candidateArticle.sourceFileId) : undefined;
    const article = candidateArticle && sourceFile?.projectId === normalizedProjectId ? candidateArticle : undefined;
    if (!project || !article) return res.status(404).json({ error: 'AI_ARTICLE_NOT_FOUND' });
    if (typeof grant !== 'string' || !aiConsentGrants.consume(grant, project.projectId, article.articleId, article.sourceSha256)) return res.status(403).json({ error: 'AI_CONSENT_REQUIRED_OR_EXPIRED' });
    try {
      const archetypes = repository.getProjectArchetypes(project.projectId);
      const proposal = await (options.aiSuggestionProvider ?? suggestArticleArchetypeWithGemini)(article, archetypes);
      return res.json({ proposal });
    } catch {
      // Provider exceptions can contain request payloads, account identifiers, or credentials.
      return res.status(502).json({ error: 'AI_PROVIDER_REQUEST_FAILED' });
    }
  });

  app.use((error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.path !== '/api' && !req.path.startsWith('/api/')) return next(error);
    if (res.headersSent) return;
    res.setHeader('Cache-Control', 'no-store');
    if (isProjectWriterAuthorityError(error)) {
      return res.status(503).json({ error: error.message });
    }
    const statusCode = typeof error === 'object' && error !== null && 'status' in error && (error as { status?: unknown }).status === 413 ? 413 : 400;
    return res.status(statusCode).json({ error: statusCode === 413 ? 'API_REQUEST_TOO_LARGE' : 'API_REQUEST_INVALID' });
  });
  return app;
}

export async function attachSpaFrontend(
  app: express.Express,
  options: {
    mode: 'vite' | 'static';
    distPath?: string;
    indexHtmlPath?: string;
    hmr?: boolean;
    createViteServer?: typeof import('vite').createServer;
  },
): Promise<{ close: () => Promise<void> }> {
  const localApiToken = app.locals.localApiToken as string | undefined;
  if (!isWellFormedLocalApiToken(localApiToken)) {
    throw new Error('App server is missing a valid per-boot local API capability token');
  }
  const resolveExpectedOrigin = app.locals.resolveExpectedOrigin as ((req: express.Request) => string | undefined) | undefined;
  const sendInjectedHtml = (req: express.Request, res: express.Response, html: string) => {
    res.setHeader('Cache-Control', 'no-store');
    const expectedOrigin = resolveExpectedOrigin?.(req);
    if (!isSafeLocalLoopbackRequest(req, {
      policy: 'standard-api',
      requireHost: true,
      ...(expectedOrigin ? { expectedOrigin } : {}),
    })) {
      return res.status(403).type('text/plain').send('SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED');
    }
    res.setHeader('Set-Cookie', buildLocalApiTokenCookieHeader(localApiToken));
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(injectLocalApiTokenIntoHtml(html, localApiToken));
  };

  if (options.mode === 'vite') {
    const createViteServer = options.createViteServer ?? (await import('vite')).createServer;
    const vite = await createViteServer({
      server: { middlewareMode: true, ...(options.hmr === false ? { hmr: false } : {}) },
      appType: 'custom',
    });
    app.use(vite.middlewares);
    const indexPath = path.resolve(options.indexHtmlPath ?? path.join(process.cwd(), 'index.html'));
    app.get('*', async (req, res, next) => {
      if (req.path === '/api' || req.path.startsWith('/api/')) return next();
      try {
        const rawHtml = await readFile(indexPath, 'utf8');
        const transformed = await vite.transformIndexHtml(req.originalUrl, rawHtml);
        return sendInjectedHtml(req, res, transformed);
      } catch (error) {
        return next(error);
      }
    });
    return { close: () => vite.close() };
  }

  const distPath = path.resolve(options.distPath ?? path.join(process.cwd(), 'dist'));
  const indexPath = path.join(distPath, 'index.html');
  app.use(express.static(distPath, { index: false }));
  app.get('*', async (req, res, next) => {
    if (req.path === '/api' || req.path.startsWith('/api/')) return next();
    try {
      const rawHtml = await readFile(indexPath, 'utf8');
      return sendInjectedHtml(req, res, rawHtml);
    } catch (error) {
      return next(error);
    }
  });
  return { close: async () => {} };
}

async function startServer() {
  const dataRoot = getDefaultDataRoot();
  const lease = await acquireProjectWriterLease(dataRoot, { createRoot: true });
  const repository = new ProjectRepository(path.join(dataRoot, 'projects-v1'));
  bindProjectRepository(lease, repository);
  let approvalKey: string | undefined;
  const tokenFilePath = path.join(dataRoot, 'local-api-token');
  const cleanupTokenFile = () => {
    try { unlinkSync(tokenFilePath); } catch { /* ignore if already removed */ }
  };
  try {
    approvalKey = await loadNativeApprovalKey({ dataRoot });
    if (approvalKey && process.env.FOLIOWEAVE_LEGACY_EXPORT_APPROVAL_HMAC_KEY_ENV === '1') {
      process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY = approvalKey;
    }
    const port = process.env.PORT ? Number(process.env.PORT) : 3000;
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`Invalid PORT value: ${process.env.PORT}`);
    }
    const app = await createAppServer({
      dataRoot,
      projectRepository: repository,
      port,
      ...(approvalKey ? { approvalHmacKey: approvalKey } : {}),
    });
    const localApiToken = app.locals.localApiToken as string;
    await writeFile(tokenFilePath, `${localApiToken}\n`, { mode: 0o600 });

    let spa: { close: () => Promise<void> };
    if (process.env.NODE_ENV !== 'production') {
      const { createServer: createViteServer } = await import('vite');
      spa = await attachSpaFrontend(app, {
        mode: 'vite',
        createViteServer,
      });
    } else {
      spa = await attachSpaFrontend(app, {
        mode: 'static',
        distPath: path.resolve(process.cwd(), 'dist'),
      });
    }

    const listener = listenLocalOnly(app, port, () => {
      console.log(`FolioWeave Studio server running on http://127.0.0.1:${port}`);
    });
    const cleanup = () => {
      cleanupTokenFile();
      lease.releaseSync();
    };
    let shutdownStarted = false;
    let shutdownKeepAlive: NodeJS.Timeout | undefined;
    const shutdown = (signal: NodeJS.Signals) => {
      if (shutdownStarted) return;
      shutdownStarted = true;
      shutdownKeepAlive = setInterval(() => {
        console.warn('FolioWeave shutdown is still waiting for listener close or admitted writer work; the writer lease remains held.');
      }, 30_000);
      void closeServerAndDrainWriter(listener, spa, lease).then(({ spaError }) => {
        if (shutdownKeepAlive) clearInterval(shutdownKeepAlive);
        cleanupTokenFile();
        if (spaError !== undefined) console.error('FolioWeave SPA shutdown reported an error after the writer lease drained.', spaError);
        process.removeListener('SIGTERM', handleSignal);
        process.removeListener('SIGINT', handleInterrupt);
        process.kill(process.pid, signal);
      }, (error) => {
        const phase = error instanceof ServerShutdownPhaseError ? error.phase : 'shutdown';
        console.error(`FolioWeave shutdown failed during ${phase}; process termination was withheld and writer authority was not confirmed released.`, error);
      });
    };
    const handleSignal = () => shutdown('SIGTERM');
    const handleInterrupt = () => shutdown('SIGINT');
    process.on('SIGTERM', handleSignal);
    process.on('SIGINT', handleInterrupt);
    listener.once('close', cleanupTokenFile);
    process.once('exit', cleanup);
  } catch (error) {
    cleanupTokenFile();
    lease.releaseSync();
    throw error;
  }
}

export { initializeNativeApprovalKey };

// Only start HTTP listener when executed as entry point
const isMain =
  process.argv[1] &&
  (process.argv[1].endsWith('server.ts') || process.argv[1].endsWith('server.js'));
if (isMain) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
