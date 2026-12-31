import path from 'node:path';
import os from 'node:os';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import {
  LocalApprovalStore,
  assertApprovalStoreWriterFenceBinding,
  bindApprovalStoreWriterFence,
} from '../src/server/approval-store.ts';
import {
  ApprovalClaimJournal,
  assertApprovalClaimJournalWriterFenceBinding,
  bindApprovalClaimJournalWriterFence,
} from '../src/server/approval-claim-journal.ts';
import {
  LocalArtifactStore,
  assertArtifactStoreWriterFenceBinding,
  bindArtifactStoreWriterFence,
} from '../src/server/artifact-store.ts';
import {
  NativeJobStore,
  assertNativeJobStoreWriterFenceBinding,
  bindNativeJobStoreWriterFence,
} from '../src/server/native-job-store.ts';
import { initializeNativeApprovalKey, loadNativeApprovalKey } from '../src/server/native-approval-key.ts';
import { resolveLocalExecutionMode, type LocalExecutionMode } from '../src/server/local-pairing.ts';
import { inspectAuthorityStorage } from '../src/server/execution-authority-files.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import {
  assertProjectRepositoryWritable,
  isProjectWriterAuthorityError,
  type WriterFenceToken,
} from '../src/server/writer-authority.ts';
import type { ProjectRepository } from '../src/server/repository.ts';
import { IssueCompositionService } from '../src/server/issue-composition-service.ts';
import { validateAndResolveCompiledArticle } from '../src/server/compiled-manuscript-composition.ts';
import { composeOverflowSafeV1 } from '../src/server/overflow-composition-profile.ts';
import { composeIdmlStoriesWithSessions } from '../packages/idml-core/src/composer/index.ts';
import { validateIssueCompositionOutput } from '../src/server/issue-composition-qc.ts';
import { reconcileEditorialContent } from '../src/server/editorial-reconciliation.ts';
import { requireCurrentProfile } from '../src/server/production/profile-identity.ts';
import type { EnsureSourceArtifactForFileFn, PersistCommittedSourceArtifactFn } from './server-context.ts';

const APPLICATION_RESTORE_STATE = 'application-restore-state-v1.json';
const LEGACY_RESTORE_MARKER_KEYS = 'approvalStoreId|authorizationResetRequired|format|schemaVersion';
const EXPANDED_RESTORE_MARKER_KEYS = [
  'approvalHmacKeyRotationRequired',
  'approvalStoreId',
  'authorizationResetRequired',
  'backupId',
  'executionAuthorityReprovisionRequired',
  'format',
  'restoredAt',
  'schemaVersion',
].join('|');

export const RESTORE_REPROVISION_ACTION =
  'Review restored data, remove application-restore-state-v1.json, provision a fresh private execution-authority-v1 directory with tools/native-inspector/provision-execution-authority.ts, and initialize a new approval HMAC key with bun run native:approval-key:init before restarting the server.';

export interface ApplicationRestoreState {
  schemaVersion: 1;
  format: 'folioweave-restore-state-v1';
  approvalStoreId: string;
  authorizationResetRequired: true;
  executionAuthorityReprovisionRequired: true;
  approvalHmacKeyRotationRequired: true;
  restoredAt?: string;
  backupId?: string;
}

export function getDefaultDataRoot(): string {
  return path.resolve(process.env.FOLIOWEAVE_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'folioweave'));
}

export function resolveDefaultExecutionAuthorityRoot(dataRoot: string): string {
  let cursor = path.resolve(dataRoot);
  const trailing: string[] = [];
  while (true) {
    try {
      const canonicalAncestor = realpathSync(cursor);
      return path.join(canonicalAncestor, ...trailing, 'execution-authority-v1');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return path.join(path.resolve(dataRoot), 'execution-authority-v1');
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return path.join(path.resolve(dataRoot), 'execution-authority-v1');
      }
      trailing.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

function assertRestoreMarkerSafe(restoreMarker: string): void {
  const metadata = lstatSync(restoreMarker);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error('Restored application authorization marker is unsafe');
  }
  if (metadata.nlink !== 1 || (metadata.mode & 0o077) !== 0) {
    throw new Error('Restored application authorization marker is unsafe');
  }
  if (typeof process.getuid === 'function' && metadata.uid !== process.getuid()) {
    throw new Error('Restored application authorization marker is unsafe');
  }
}

function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateRestoreMarkerPayload(parsed: unknown): ApplicationRestoreState {
  if (!isPlainObjectRecord(parsed)) {
    throw new Error('Restored application authorization marker is invalid');
  }
  const keys = Object.keys(parsed).sort().join('|');
  const isLegacy = keys === LEGACY_RESTORE_MARKER_KEYS;
  const isExpanded = keys === EXPANDED_RESTORE_MARKER_KEYS;
  if (
    (!isLegacy && !isExpanded) ||
    parsed.schemaVersion !== 1 ||
    parsed.format !== 'folioweave-restore-state-v1' ||
    parsed.authorizationResetRequired !== true ||
    typeof parsed.approvalStoreId !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(parsed.approvalStoreId)
  ) {
    throw new Error('Restored application authorization marker is invalid');
  }
  if (isExpanded) {
    if (
      parsed.executionAuthorityReprovisionRequired !== true ||
      parsed.approvalHmacKeyRotationRequired !== true ||
      typeof parsed.restoredAt !== 'string' ||
      Number.isNaN(Date.parse(parsed.restoredAt)) ||
      typeof parsed.backupId !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(parsed.backupId)
    ) {
      throw new Error('Restored application authorization marker is invalid');
    }
    return {
      schemaVersion: 1,
      format: 'folioweave-restore-state-v1',
      approvalStoreId: parsed.approvalStoreId,
      authorizationResetRequired: true,
      executionAuthorityReprovisionRequired: true,
      approvalHmacKeyRotationRequired: true,
      restoredAt: parsed.restoredAt,
      backupId: parsed.backupId,
    };
  }
  return {
    schemaVersion: 1,
    format: 'folioweave-restore-state-v1',
    approvalStoreId: parsed.approvalStoreId,
    authorizationResetRequired: true,
    executionAuthorityReprovisionRequired: true,
    approvalHmacKeyRotationRequired: true,
  };
}

export function readApplicationRestoreState(dataRoot: string): ApplicationRestoreState | null {
  const root = path.resolve(dataRoot);
  const restoreMarker = path.join(root, APPLICATION_RESTORE_STATE);
  try {
    assertRestoreMarkerSafe(restoreMarker);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(restoreMarker, 'utf8'));
  } catch {
    throw new Error('Restored application authorization marker is corrupt');
  }
  return validateRestoreMarkerPayload(parsed);
}

export function resolveApprovalStorePath(dataRoot: string, configuredPath?: string): string {
  const root = path.resolve(dataRoot);
  const restoreState = readApplicationRestoreState(root);
  if (restoreState) {
    return path.join(root, `approval-records-restored-${restoreState.approvalStoreId}.json`);
  }
  return path.resolve(configuredPath || path.join(root, 'approval-records-v1.json'));
}

export function resolveExecutionAuthorityRoot(dataRoot: string, configuredRoot?: string): {
  root: string;
  restoreReprovisionRequired: boolean;
  externalOverrideBlocked: boolean;
} {
  const canonicalDataRoot = path.resolve(dataRoot);
  const defaultRoot = path.join(canonicalDataRoot, 'execution-authority-v1');
  const restoreState = readApplicationRestoreState(canonicalDataRoot);
  if (restoreState) {
    const externalOverrideBlocked = configuredRoot !== undefined && path.resolve(configuredRoot) !== defaultRoot;
    return { root: defaultRoot, restoreReprovisionRequired: true, externalOverrideBlocked };
  }
  return {
    root: path.resolve(configuredRoot ?? resolveDefaultExecutionAuthorityRoot(canonicalDataRoot)),
    restoreReprovisionRequired: false,
    externalOverrideBlocked: false,
  };
}

export interface ServerStartupContextOptions {
  dataRoot?: string;
  executionAuthorityRoot?: string;
  localMode?: LocalExecutionMode;
  automaticLocal?: boolean;
  pairingSecret?: string;
  readOnly?: boolean;
}

export function resolveServerStartupContext(options: ServerStartupContextOptions) {
  const readOnly = options.readOnly === true;
  const dataRoot = path.resolve(options.dataRoot ?? getDefaultDataRoot());
  const restoreState = readApplicationRestoreState(dataRoot);
  const executionAuthorityRoot = resolveExecutionAuthorityRoot(dataRoot, options.executionAuthorityRoot).root;
  const modeResolution = resolveLocalExecutionMode({
    mode: options.localMode,
    automaticLocal: options.automaticLocal,
    pairingSecret: options.pairingSecret,
    readOnly,
  });
  return {
    dataRoot,
    restoreState,
    executionAuthorityRoot,
    modeResolution,
    automaticLocal: modeResolution.automaticLocal,
  };
}

export async function resolveNativeApprovalKeyForDataRoot(options: {
  envKey?: string;
  keyFile?: string;
  dataRoot: string;
}): Promise<{
  key: string | undefined;
  restoreReprovisionRequired: boolean;
  externalOverrideBlocked: boolean;
}> {
  const canonicalDataRoot = path.resolve(options.dataRoot);
  const restoreState = readApplicationRestoreState(canonicalDataRoot);
  if (restoreState) {
    const externalOverrideBlocked = Boolean(
      options.envKey ||
      process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY ||
      options.keyFile ||
      process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE,
    );
    return { key: undefined, restoreReprovisionRequired: true, externalOverrideBlocked };
  }
  const key = await loadNativeApprovalKey({
    envKey: options.envKey,
    keyFile: options.keyFile,
    dataRoot: canonicalDataRoot,
  });
  return { key, restoreReprovisionRequired: false, externalOverrideBlocked: false };
}

async function isPrivateOwnedDirectory(dirPath: string): Promise<boolean> {
  try {
    const stat = await lstat(dirPath);
    const uidOk = typeof process.getuid !== 'function' || stat.uid === process.getuid();
    return stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0 && uidOk;
  } catch {
    return false;
  }
}

function hasExplicitApprovalKeyConfig(envKey?: string): boolean {
  return Boolean(envKey || process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY || process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE);
}

async function createAutoApprovalKeyIfNeeded(dataRoot: string): Promise<string | undefined> {
  if (!(await isPrivateOwnedDirectory(dataRoot))) return undefined;
  try {
    await initializeNativeApprovalKey(dataRoot);
  } catch (error) {
    if (!(error instanceof Error && error.message === 'APPROVAL_HMAC_KEY_ALREADY_EXISTS')) throw error;
  }
  return loadNativeApprovalKey({ dataRoot });
}

async function ensureAutoApprovalHmacKey(params: {
  dataRoot: string;
  envKey?: string;
  automaticLocal: boolean;
  readOnly: boolean;
}): Promise<string | undefined> {
  const existing = await loadNativeApprovalKey({ envKey: params.envKey, dataRoot: params.dataRoot });
  if (existing) return existing;
  if (params.readOnly || !params.automaticLocal) return undefined;
  if (hasExplicitApprovalKeyConfig(params.envKey)) return undefined;
  return createAutoApprovalKeyIfNeeded(params.dataRoot);
}

function ensureAutoExecutionAuthorityRoot(params: {
  executionAuthorityRoot: string;
  explicitAuthorityRoot: boolean;
  automaticLocal: boolean;
  readOnly: boolean;
  repository: ProjectRepository;
  writerFenceToken?: WriterFenceToken;
}): Promise<void> {
  if (params.readOnly || params.explicitAuthorityRoot) return Promise.resolve();
  if (!params.automaticLocal) return Promise.resolve();
  if (inspectAuthorityStorage(params.executionAuthorityRoot) !== 'absent') return Promise.resolve();
  assertProjectRepositoryWritable(params.repository);
  const fence = params.writerFenceToken ? { fenceToken: params.writerFenceToken } : {};
  const store = openExecutionAuthority({
    dataRoot: params.executionAuthorityRoot,
    initialize: true,
    ...fence,
  });
  store.close();
  return mkdir(path.join(params.executionAuthorityRoot, 'recovery-receipts'), {
    recursive: true,
    mode: 0o700,
  }).then(() => undefined);
}

export async function initializeAutoModeAuthority(params: {
  dataRoot: string;
  executionAuthorityRoot: string;
  explicitAuthorityRoot: boolean;
  envApprovalHmacKey?: string;
  automaticLocal: boolean;
  readOnly: boolean;
  repository: ProjectRepository;
  writerFenceToken?: WriterFenceToken;
}): Promise<string | undefined> {
  if (readApplicationRestoreState(params.dataRoot)) {
    return undefined;
  }
  const approvalHmacKey = await ensureAutoApprovalHmacKey({
    dataRoot: params.dataRoot,
    envKey: params.envApprovalHmacKey,
    automaticLocal: params.automaticLocal,
    readOnly: params.readOnly,
  });
  if (!params.readOnly) assertProjectRepositoryWritable(params.repository);
  await ensureAutoExecutionAuthorityRoot(params);
  if (!params.readOnly) assertProjectRepositoryWritable(params.repository);
  return approvalHmacKey;
}

export interface BoundStoreInputs {
  dataRoot: string;
  readOnly: boolean;
  writerFenceToken?: WriterFenceToken;
  repository: ProjectRepository;
  now?: () => number;
  jobStore?: NativeJobStore;
  artifactStore?: LocalArtifactStore;
  approvalStore?: LocalApprovalStore;
  claimJournal?: ApprovalClaimJournal;
}

function bindStoreFenceTokens(
  stores: {
    jobStore: NativeJobStore;
    artifactStore: LocalArtifactStore;
    approvalStore: LocalApprovalStore;
    claimJournal: ApprovalClaimJournal;
  },
  writerFenceToken: WriterFenceToken | undefined,
): void {
  if (!writerFenceToken) return;
  assertNativeJobStoreWriterFenceBinding(stores.jobStore, writerFenceToken);
  assertArtifactStoreWriterFenceBinding(stores.artifactStore, writerFenceToken);
  assertApprovalStoreWriterFenceBinding(stores.approvalStore, writerFenceToken);
  assertApprovalClaimJournalWriterFenceBinding(stores.claimJournal, writerFenceToken);
  bindNativeJobStoreWriterFence(stores.jobStore, writerFenceToken);
  bindArtifactStoreWriterFence(stores.artifactStore, writerFenceToken);
  bindApprovalStoreWriterFence(stores.approvalStore, writerFenceToken);
  bindApprovalClaimJournalWriterFence(stores.claimJournal, writerFenceToken);
}

async function loadAndRecoverBoundStores(
  stores: {
    jobStore: NativeJobStore;
    artifactStore: LocalArtifactStore;
    approvalStore: LocalApprovalStore;
    claimJournal: ApprovalClaimJournal;
  },
  repository: ProjectRepository,
): Promise<void> {
  await Promise.all([stores.artifactStore.load(), stores.jobStore.load()]);
  assertProjectRepositoryWritable(repository);
  await stores.jobStore.recover();
  assertProjectRepositoryWritable(repository);
  await stores.approvalStore.load();
  assertProjectRepositoryWritable(repository);
  await stores.claimJournal.load();
  assertProjectRepositoryWritable(repository);
  await stores.claimJournal.reconcileApprovalClaims({
    approvalStore: stores.approvalStore,
    jobStore: stores.jobStore,
  });
  assertProjectRepositoryWritable(repository);
}

export async function initializeBoundServerStores(inputs: BoundStoreInputs) {
  const { dataRoot, readOnly, writerFenceToken, repository, now } = inputs;
  const fenceOption = writerFenceToken ? { fenceToken: writerFenceToken } : {};
  const nowOption = now ? { now } : {};
  const jobStore = inputs.jobStore ?? new NativeJobStore(path.join(dataRoot, 'native-jobs-v1'), {
    ...nowOption,
    ...fenceOption,
  });
  const artifactStore = inputs.artifactStore ?? new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1'), {
    jobStateLookup: async (jobId) => (await jobStore.get(jobId))?.state ?? null,
    ...fenceOption,
  });
  const approvalStorePath = resolveApprovalStorePath(dataRoot, process.env.FOLIOWEAVE_APPROVAL_STORE_PATH);
  const approvalStore = inputs.approvalStore ?? new LocalApprovalStore(approvalStorePath, {
    now,
    ...fenceOption,
  });
  const claimJournal = inputs.claimJournal ?? new ApprovalClaimJournal(path.join(dataRoot, 'approval-claims-v1'), {
    ...nowOption,
    approvalStorePath: approvalStore.getStoragePath(),
    ...fenceOption,
  });

  const stores = { jobStore, artifactStore, approvalStore, claimJournal };
  bindStoreFenceTokens(stores, writerFenceToken);
  if (!readOnly) await loadAndRecoverBoundStores(stores, repository);
  return stores;
}

type CompositionResolveRequest = Parameters<
  ConstructorParameters<typeof IssueCompositionService>[0]['repository']['resolve']
>[0];

function resolveCompositionArticleEntry(
  repository: ProjectRepository,
  projectId: string,
  item: CompositionResolveRequest['articles'][number],
) {
  const sourceDocx = repository.getFile(item.docxFileId);
  if (!sourceDocx || sourceDocx.projectId !== projectId) return undefined;
  const article = repository.getArticle(item.articleId);
  const sourceDocxBytes = repository.getFileBuffer(item.docxFileId);
  if (!article || !sourceDocxBytes) return undefined;
  return { article, sourceDocx, sourceDocxBytes };
}

function resolveCompositionBundle(
  repository: ProjectRepository,
  request: CompositionResolveRequest,
) {
  const project = repository.getProject(request.projectId);
  const sourceIdml = repository.getFile(request.idmlSourceFileId);
  const sourceIdmlBytes = repository.getFileBuffer(request.idmlSourceFileId);
  const plan = repository.getIssuePlan(request.planId);
  if (!project || !sourceIdml || sourceIdml.projectId !== request.projectId) return undefined;
  if (!sourceIdmlBytes || !plan) return undefined;
  requireCurrentProfile(repository, plan);
  const resolvedArticles = [];
  for (const item of request.articles) {
    const resolved = resolveCompositionArticleEntry(repository, request.projectId, item);
    if (!resolved) return undefined;
    resolvedArticles.push(resolved);
  }
  return { project, sourceIdml, sourceIdmlBytes, articles: resolvedArticles, plan };
}

export function createServerCompositionService(params: {
  repository: ProjectRepository;
  artifactStore: LocalArtifactStore;
  jobStore: NativeJobStore;
  now?: () => number;
}): IssueCompositionService {
  const { repository, artifactStore, jobStore, now } = params;
  return new IssueCompositionService({
    repository: {
      resolve: (request) => resolveCompositionBundle(repository, request),
      findCompositionByRequestDigest: (projectId, requestDigest) =>
        repository.findCompositionByRequestDigest(projectId, requestDigest),
      findCompositionByJobId: (jobId) => repository.findCompositionByJobId(jobId),
      saveIssueComposition: (record) => repository.saveIssueComposition(record),
    },
    artifacts: artifactStore,
    jobs: jobStore,
    compose: async ({ request, sourceIdmlBytes, articles, compiledArticles }) => {
      if (request.producer === 'overflow-safe-v1') {
        if (articles.length !== 1) throw new Error('OVERFLOW_PROFILE_SINGLE_ARTICLE_ONLY');
        const result = await composeOverflowSafeV1({
          request,
          sourceIdmlBytes,
          article: articles[0]!.article,
          sourceDocxBytes: articles[0]!.sourceDocxBytes,
        });
        return {
          bytes: result.buffer,
          warnings: result.warnings,
          overset: 'not-measured',
          nativeLayoutVerified: false,
          classification: 'structurally-composed',
          structuralValidationReport: result.structuralValidationReport,
          editorialReconciliation: result.editorialReconciliation,
          producerBinding: result.producerBinding,
          overflowLayoutJson: result.overflowLayoutJson,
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
      const { result, sourceSession, outputSession } = await composeIdmlStoriesWithSessions({
        source: sourceIdmlBytes,
        replacements,
      });
      const qc = await validateIssueCompositionOutput(
        sourceIdmlBytes,
        result.buffer,
        replacements,
        { sourceSession, outputSession },
      );
      return {
        bytes: result.buffer,
        warnings: result.warnings,
        overset: result.overset,
        nativeLayoutVerified: result.nativeLayoutVerified,
        classification: qc.status === 'passed' ? 'structurally-composed' : 'composition-incomplete',
        structuralValidationReport: qc,
        editorialReconciliation: reconcileEditorialContent(resolvedCompiled, outputSession),
      };
    },
    now: now ? () => new Date(now()) : undefined,
  });
}

async function findExistingSourceArtifact(
  artifactStore: LocalArtifactStore,
  projectId: string,
  sha256: string,
  sizeBytes?: number,
) {
  return (await artifactStore.list()).find(
    (item) =>
      item.kind === 'source' &&
      item.projectId === projectId &&
      item.sha256 === sha256 &&
      (sizeBytes === undefined || item.sizeBytes === sizeBytes),
  );
}

export function createArtifactPersistenceHelpers(params: {
  repository: ProjectRepository;
  artifactStore: LocalArtifactStore;
  assertWritable: () => void;
}): {
  persistCommittedSourceArtifact: PersistCommittedSourceArtifactFn;
  ensureSourceArtifactForFile: EnsureSourceArtifactForFileFn;
} {
  const { repository, artifactStore, assertWritable } = params;

  const persistCommittedSourceArtifact: PersistCommittedSourceArtifactFn = async (projectId, file, bytes) => {
    try {
      const existing = await findExistingSourceArtifact(artifactStore, projectId, file.sha256, file.sizeBytes);
      if (existing) {
        return {
          artifact: existing,
          artifactStorage: { status: 'stored', artifactId: existing.artifactId, alreadyPresent: true },
        };
      }
      assertWritable();
      const artifact = await artifactStore.putSource({ projectId, bytes });
      if (artifact.sha256 !== file.sha256 || artifact.sizeBytes !== file.sizeBytes) {
        throw new Error('PERSISTED_SOURCE_INTEGRITY_MISMATCH');
      }
      return {
        artifact,
        artifactStorage: { status: 'stored', artifactId: artifact.artifactId, alreadyPresent: false },
      };
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      const message = (err as Error).message;
      return {
        artifact: null,
        artifactStorage: { status: 'failed', retryable: !/poisoned/i.test(message), error: message },
      };
    }
  };

  const ensureSourceArtifactForFile: EnsureSourceArtifactForFileFn = async (file) => {
    const existing = await findExistingSourceArtifact(artifactStore, file.projectId, file.sha256);
    if (existing) return existing;
    const bytes = repository.getFileBuffer(file.fileId);
    if (!bytes) throw new Error('SOURCE_ARTIFACT_NOT_FOUND');
    assertWritable();
    const created = await artifactStore.putSource({ projectId: file.projectId, bytes });
    if (created.sha256 !== file.sha256) throw new Error('SOURCE_ARTIFACT_IDENTITY_MISMATCH');
    return created;
  };

  return { persistCommittedSourceArtifact, ensureSourceArtifactForFile };
}
