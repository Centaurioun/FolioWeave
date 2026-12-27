import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { lstatSync, readFileSync } from 'node:fs';
import type express from 'express';
import type multer from 'multer';
import type { EditOperation } from '../../../packages/contracts/src/native-authority.ts';
import type {
  AdobeInDesignUxpRendererAdapter,
  DryRunStructuralRendererAdapter,
} from '../../../packages/renderer-contracts/src/index.ts';
import type { suggestArticleArchetypeWithGemini } from '../../../packages/ai-provider/src/index.ts';
import type { ProjectRepository, projectRepository } from '../repository.ts';
import type { LocalApprovalStore } from '../approval-store.ts';
import type { ApprovalClaimJournal } from '../approval-claim-journal.ts';
import type { LocalArtifactStore } from '../artifact-store.ts';
import type { NativeJobStore } from '../native-job-store.ts';
import type { LocalPairing } from '../local-pairing.ts';
import type { NativeDerivativeMaterializer } from '../native-derivative-materializer.ts';
import type { NativeHostChannelService } from '../native-channel-service.ts';
import type { NativeDiscoverySessionStore } from '../native-discovery-session.ts';
import type { IssueCompositionService } from '../issue-composition-service.ts';
import type { StoryFlowReviewService } from '../story-flow-service.ts';
import type { AIConsentGrants } from '../ai-consent.ts';
import type { PreviewIssuePlanOptimizationOptions } from '../issue-plan-optimizer-preview.ts';
import type { WriterFenceToken } from '../writer-authority.ts';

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

export interface ServerRuntimeContext {
  options: AppServerOptions;
  readOnly: boolean;
  assertWritable: () => void;
  wrapWriterRoute: (handler: express.RequestHandler) => express.RequestHandler;
  repository: ProjectRepository;
  writerFenceToken: WriterFenceToken | undefined;
  storyFlowReviewService: StoryFlowReviewService;
  aiConsentGrants: AIConsentGrants;
  dataRoot: string;
  approvalHmacKey: string | undefined;
  jobStore: NativeJobStore;
  artifactStore: LocalArtifactStore;
  approvalStore: LocalApprovalStore;
  claimJournal: ApprovalClaimJournal;
  localPairing: LocalPairing;
  materializationWorkspace: string;
  materializer: NativeDerivativeMaterializer;
  nativeChannel: NativeHostChannelService;
  nativeDiscovery: NativeDiscoverySessionStore;
  issueCompositionService: IssueCompositionService;
  dryRunAdapter: DryRunStructuralRendererAdapter;
  indesignAdapter: AdobeInDesignUxpRendererAdapter;
  upload: multer.Multer;
  discoveryEndpointOrigin: string;
  isStandardLoopbackApiRequest: (req: express.Request) => boolean;
  isSameOriginLoopbackBrowserRequest: (req: express.Request) => boolean;
  isSupportedDownloadRequest: (req: express.Request) => boolean;
  isDiscoveryRequest: (req: express.Request) => boolean;
  isDiscoveryStatusReadRequest: (req: express.Request) => boolean;
}

export function getDefaultDataRoot(): string {
  return path.resolve(process.env.FOLIOWEAVE_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'folioweave'));
}

export const mutatingOperationCapabilities: Partial<Record<EditOperation['operation'], string>> = {
  replace_story_content: 'replace-story-content',
  assign_article_to_layout: 'assign-article-to-layout',
  replace_linked_asset: 'replace-linked-asset',
};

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

export function digestOperation(operation: unknown): string {
  return crypto.createHash('sha256').update(canonicalJson(operation)).digest('hex');
}

export function getOperationContext(
  report: NonNullable<ReturnType<ProjectRepository['getIdmlReport']>>,
  sourceSha256: string,
  knownArchetypeIds: ReadonlySet<string>,
  approvedOperationIds: ReadonlySet<string>,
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

const APPLICATION_RESTORE_STATE = 'application-restore-state-v1.json';

export function resolveApprovalStorePath(dataRoot: string, configuredPath?: string): string {
  const root = path.resolve(dataRoot);
  const restoreMarker = path.join(root, APPLICATION_RESTORE_STATE);
  try {
    const metadata = lstatSync(restoreMarker);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1 || (metadata.mode & 0o077) !== 0 ||
        (typeof process.getuid === 'function' && metadata.uid !== process.getuid())) {
      throw new Error('Restored application authorization marker is unsafe');
    }
    let marker: unknown;
    try { marker = JSON.parse(readFileSync(restoreMarker, 'utf8')); }
    catch { throw new Error('Restored application authorization marker is corrupt'); }
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) {
      throw new Error('Restored application authorization marker is invalid');
    }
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

export function getDefaultApprovalStorePath(dataRoot = getDefaultDataRoot()): string {
  return resolveApprovalStorePath(dataRoot, process.env.FOLIOWEAVE_APPROVAL_STORE_PATH);
}
