import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import type express from 'express';
import type { EditOperation } from '../packages/contracts/src/index.ts';
import type {
  AdobeInDesignUxpRendererAdapter,
  DryRunStructuralRendererAdapter,
} from '../packages/renderer-contracts/src/index.ts';
import type { suggestArticleArchetypeWithGemini } from '../packages/ai-provider/src/index.ts';
import { PaginationValidationError, type ProjectRepository, type projectRepository } from '../src/server/repository.ts';
import type { LocalApprovalStore } from '../src/server/approval-store.ts';
import type { ApprovalClaimJournal } from '../src/server/approval-claim-journal.ts';
import type { LocalPairing } from '../src/server/local-pairing.ts';
import type { LocalArtifactStore } from '../src/server/artifact-store.ts';
import type { NativeJobStore } from '../src/server/native-job-store.ts';
import type { NativeDerivativeMaterializer } from '../src/server/native-derivative-materializer.ts';
import type { NativeHostChannelService } from '../src/server/native-channel-service.ts';
import type { NativeDiscoverySessionStore } from '../src/server/native-discovery-session.ts';
import type { IssueCompositionService } from '../src/server/issue-composition-service.ts';
import type { PreviewIssuePlanOptimizationOptions } from '../src/server/issue-plan-optimizer-preview.ts';
import type { AIConsentGrants } from '../src/server/ai-consent.ts';
import type { StoryFlowReviewService } from '../src/server/story-flow-service.ts';

export const DOWNLOAD_CSP_HEADER = "default-src 'none'; sandbox";
export const LOCAL_SERVER_HOST = '127.0.0.1' as const;

export const DISCOVERY_DISABLED = {
  nativeInspectionAvailable: false,
  nativeMutationEnabled: false,
  nativeProofAllowed: false,
} as const;

export const mutatingOperationCapabilities: Partial<Record<EditOperation['operation'], string>> = {
  replace_story_content: 'replace-story-content',
  assign_article_to_layout: 'assign-article-to-layout',
  replace_linked_asset: 'replace-linked-asset',
};

export function sanitizeExportPlanIdToken(planId: string): string {
  const sanitized = planId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 80);
  return sanitized || 'plan';
}

export function acceptsGzip(acceptEncoding: string | undefined): boolean {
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

export function sendJsonWithEtagAndGzip(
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

export function parsePaginationQuery(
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

export function isMutatingOperation(operation: EditOperation['operation']): boolean {
  return operation !== 'inspect_story_frames';
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function getOperationContext(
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

export function getCookie(req: express.Request, name: string): string | undefined {
  if (name === 'folio_local_session' && req.res?.locals.localSessionToken) return req.res.locals.localSessionToken;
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

export function expectedSourceMimeType(kind: string): string | undefined {
  switch (kind) {
    case 'pdf': return 'application/pdf';
    case 'image': return undefined;
    case 'docx': return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'idml': return 'application/vnd.adobe.indesign-idml-package';
    default: return undefined;
  }
}

export type PersistCommittedSourceArtifactFn = (
  projectId: string,
  file: NonNullable<ReturnType<ProjectRepository['getFile']>>,
  bytes: Buffer
) => Promise<{
  artifact: Awaited<ReturnType<LocalArtifactStore['putSource']>> | null;
  artifactStorage:
    | { status: 'stored'; artifactId: string; alreadyPresent?: boolean }
    | { status: 'failed'; retryable: boolean; error: string };
}>;

export type EnsureSourceArtifactForFileFn = (
  file: NonNullable<ReturnType<ProjectRepository['getFile']>>,
) => Promise<Awaited<ReturnType<LocalArtifactStore['putSource']>>>;

export interface ServerRouteOptions {
  readinessSnapshotLookup?: typeof projectRepository.getWorkspaceSnapshot;
  now?: () => number;
  nativeDiscoveryEnabled?: boolean;
  aiSuggestionProvider?: typeof suggestArticleArchetypeWithGemini;
  inspectIdmlForPreview?: PreviewIssuePlanOptimizationOptions['inspectIdml'];
}

export interface ServerRouteContext {
  app: express.Express;
  repository: ProjectRepository;
  artifactStore: LocalArtifactStore;
  jobStore: NativeJobStore;
  approvalStore: LocalApprovalStore;
  claimJournal: ApprovalClaimJournal;
  localPairing: LocalPairing;
  materializer: NativeDerivativeMaterializer;
  nativeChannel: NativeHostChannelService;
  nativeDiscovery: NativeDiscoverySessionStore;
  storyFlowReviewService: StoryFlowReviewService;
  aiConsentGrants: AIConsentGrants;
  issueCompositionService: IssueCompositionService;
  dryRunAdapter: DryRunStructuralRendererAdapter;
  indesignAdapter: AdobeInDesignUxpRendererAdapter;
  dataRoot: string;
  executionAuthorityRoot: string;
  approvalHmacKey: string | undefined;
  writerFenceToken: import("../src/server/writer-authority.ts").WriterFenceToken | undefined;
  readOnly: boolean;
  restoreQuarantine: boolean;
  agentProposalsEnabled: boolean;
  discoveryEndpointOrigin: string;
  options: ServerRouteOptions;
  assertWritable: () => void;
  wrapWriterRoute: (handler: express.RequestHandler) => express.RequestHandler;
  persistCommittedSourceArtifact: PersistCommittedSourceArtifactFn;
  ensureSourceArtifactForFile: EnsureSourceArtifactForFileFn;
  isStandardLoopbackApiRequest: (req: express.Request) => boolean;
  isSameOriginLoopbackBrowserRequest: (req: express.Request) => boolean;
  isSupportedDownloadRequest: (req: express.Request) => boolean;
  isDiscoveryRequest: (req: express.Request) => boolean;
  isDiscoveryStatusReadRequest: (req: express.Request) => boolean;
}
