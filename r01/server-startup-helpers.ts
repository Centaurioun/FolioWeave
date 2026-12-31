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
import {
  computeApprovalKeyFingerprint,
  initializeNativeApprovalKey,
  loadNativeApprovalKey,
} from '../src/server/native-approval-key.ts';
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
const RESTORE_MARKER_V1_KEYS = 'approvalStoreId|authorizationResetRequired|format|schemaVersion';
const RESTORE_MARKER_V2_KEYS =
  'approvalStoreId|authorizationResetRequired|fencedApprovalKeyFingerprints|fencedExternalApprovalKey|fencedExternalExecutionAuthority|format|schemaVersion';
const SHA256_HEX = /^[a-f0-9]{64}$/;
const RESTORE_MARKER_UUID = /^[a-f0-9-]{36}$/;
const INVALID_RESTORE_MARKER_ERROR = 'Restored application authorization marker is invalid';

export interface ApplicationRestoreState {
  schemaVersion: 1 | 2;
  format: 'folioweave-restore-state-v1';
  approvalStoreId: string;
  authorizationResetRequired: true;
  fencedExternalExecutionAuthority: boolean;
  fencedExternalApprovalKey: boolean;
  fencedApprovalKeyFingerprints: string[];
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

function isValidRestoreMarkerUuid(value: unknown): value is string {
  return typeof value === 'string' && RESTORE_MARKER_UUID.test(value);
}

function isValidFencedFingerprints(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > 4) return false;
  return value.every((item) => typeof item === 'string' && SHA256_HEX.test(item));
}

function hasValidRestoreMarkerBaseFields(parsed: Record<string, unknown>): boolean {
  return (
    parsed.format === 'folioweave-restore-state-v1' &&
    parsed.authorizationResetRequired === true &&
    isValidRestoreMarkerUuid(parsed.approvalStoreId)
  );
}

function validateRestoreMarkerV1(
  parsed: Record<string, unknown>,
  keys: string,
): ApplicationRestoreState {
  if (keys !== RESTORE_MARKER_V1_KEYS || !hasValidRestoreMarkerBaseFields(parsed)) {
    throw new Error(INVALID_RESTORE_MARKER_ERROR);
  }
  return {
    schemaVersion: 1,
    format: 'folioweave-restore-state-v1',
    approvalStoreId: parsed.approvalStoreId as string,
    authorizationResetRequired: true,
    fencedExternalExecutionAuthority: true,
    fencedExternalApprovalKey: true,
    fencedApprovalKeyFingerprints: [],
  };
}

function validateRestoreMarkerV2(
  parsed: Record<string, unknown>,
  keys: string,
): ApplicationRestoreState {
  if (keys !== RESTORE_MARKER_V2_KEYS || !hasValidRestoreMarkerBaseFields(parsed)) {
    throw new Error(INVALID_RESTORE_MARKER_ERROR);
  }
  if (parsed.fencedExternalExecutionAuthority !== true || parsed.fencedExternalApprovalKey !== true) {
    throw new Error(INVALID_RESTORE_MARKER_ERROR);
  }
  if (!isValidFencedFingerprints(parsed.fencedApprovalKeyFingerprints)) {
    throw new Error(INVALID_RESTORE_MARKER_ERROR);
  }
  return {
    schemaVersion: 2,
    format: 'folioweave-restore-state-v1',
    approvalStoreId: parsed.approvalStoreId as string,
    authorizationResetRequired: true,
    fencedExternalExecutionAuthority: true,
    fencedExternalApprovalKey: true,
    fencedApprovalKeyFingerprints: [...parsed.fencedApprovalKeyFingerprints],
  };
}

function validateRestoreMarkerPayload(parsed: unknown): ApplicationRestoreState {
  if (!isPlainObjectRecord(parsed)) {
    throw new Error(INVALID_RESTORE_MARKER_ERROR);
  }
  const keys = Object.keys(parsed).sort().join('|');
  if (parsed.schemaVersion === 1) return validateRestoreMarkerV1(parsed, keys);
  if (parsed.schemaVersion === 2) return validateRestoreMarkerV2(parsed, keys);
  throw new Error(INVALID_RESTORE_MARKER_ERROR);
}

export function readApplicationRestoreState(dataRoot: string): ApplicationRestoreState | null {
  const restoreMarker = path.join(path.resolve(dataRoot), APPLICATION_RESTORE_STATE);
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
    // This persistent marker intentionally overrides external paths and reuses a
    // single isolated restored approval store across restarts until an operator
    // explicitly clears it after reviewing the authorization boundary.
    return path.join(root, `approval-records-restored-${restoreState.approvalStoreId}.json`);
  }
  return path.resolve(configuredPath || path.join(root, 'approval-records-v1.json'));
}

export function assertRestoreFencingForServerStartup(
  dataRoot: string,
  restoreState: ApplicationRestoreState,
  options: { executionAuthorityRoot?: string; approvalHmacKey?: string },
): void {
  const defaultAuthorityRoot = path.join(dataRoot, 'execution-authority-v1');
  const canonicalDefaultAuthorityRoot = resolveDefaultExecutionAuthorityRoot(dataRoot);
  if (
    restoreState.fencedExternalExecutionAuthority &&
    options.executionAuthorityRoot !== undefined &&
    path.resolve(options.executionAuthorityRoot) !== defaultAuthorityRoot &&
    path.resolve(options.executionAuthorityRoot) !== canonicalDefaultAuthorityRoot
  ) {
    throw new Error(
      'RESTORE_FENCING_EXTERNAL_EXECUTION_AUTHORITY_FORBIDDEN: restored dataRoot refuses external executionAuthorityRoot while application-restore-state-v1.json is active',
    );
  }
  const defaultKeyFile = path.join(dataRoot, 'native-approval-hmac.key');
  const configuredKeyFile = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
  if (
    restoreState.fencedExternalApprovalKey &&
    configuredKeyFile &&
    path.resolve(configuredKeyFile) !== defaultKeyFile
  ) {
    throw new Error(
      'RESTORE_FENCING_EXTERNAL_APPROVAL_KEY_FILE_FORBIDDEN: restored dataRoot refuses external FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE while application-restore-state-v1.json is active',
    );
  }
  if (
    restoreState.fencedExternalApprovalKey &&
    process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY &&
    options.approvalHmacKey === undefined
  ) {
    throw new Error(
      'RESTORE_FENCING_APPROVAL_KEY_ENV_OVERRIDE_FORBIDDEN: restored dataRoot refuses ambient FOLIOWEAVE_APPROVAL_HMAC_KEY while application-restore-state-v1.json is active; rotate the key inside dataRoot and clear the restore marker',
    );
  }
}

export function assertRestoredApprovalKeyAllowed(
  restoreState: ApplicationRestoreState,
  approvalHmacKey: string,
): void {
  if (restoreState.fencedApprovalKeyFingerprints.length === 0) return;
  const fingerprint = computeApprovalKeyFingerprint(approvalHmacKey);
  if (restoreState.fencedApprovalKeyFingerprints.includes(fingerprint)) {
    throw new Error(
      'RESTORE_FENCING_PRE_RESTORE_APPROVAL_KEY_FORBIDDEN: pre-restore approval HMAC signing key cannot be reused after restore; rotate to a fresh key',
    );
  }
}

export function assertRestoredApprovalKeyIfPresent(
  restoreState: ApplicationRestoreState | null,
  approvalHmacKey: string | undefined,
): void {
  if (!restoreState || !approvalHmacKey) return;
  assertRestoredApprovalKeyAllowed(restoreState, approvalHmacKey);
}

export async function enforceRestoredAppServerStartupFencing(
  dataRoot: string,
  options: { executionAuthorityRoot?: string; approvalHmacKey?: string },
  readOnly: boolean,
): Promise<ApplicationRestoreState | null> {
  const restoreState = readApplicationRestoreState(dataRoot);
  if (!restoreState) return null;
  assertRestoreFencingForServerStartup(dataRoot, restoreState, options);
  if (!readOnly) {
    const preloadedKey = await loadNativeApprovalKey({ envKey: options.approvalHmacKey, dataRoot });
    assertRestoredApprovalKeyIfPresent(restoreState, preloadedKey);
  }
  return restoreState;
}

export async function resolveServerStartupContext(
  options: { dataRoot?: string; executionAuthorityRoot?: string; approvalHmacKey?: string },
  readOnly: boolean,
): Promise<{
  dataRoot: string;
  executionAuthorityRoot: string;
  restoreState: ApplicationRestoreState | null;
}> {
  const dataRoot = path.resolve(options.dataRoot ?? getDefaultDataRoot());
  const restoreState = await enforceRestoredAppServerStartupFencing(dataRoot, options, readOnly);
  const executionAuthorityRoot = path.resolve(
    options.executionAuthorityRoot ?? resolveDefaultExecutionAuthorityRoot(dataRoot),
  );
  return { dataRoot, executionAuthorityRoot, restoreState };
}

export async function enforceRestoredStandaloneStartupFencing(
  dataRoot: string,
): Promise<string | undefined> {
  const restoreState = readApplicationRestoreState(dataRoot);
  if (restoreState) {
    assertRestoreFencingForServerStartup(dataRoot, restoreState, {});
  }
  const existingApprovalKey = await loadNativeApprovalKey({ dataRoot });
  assertRestoredApprovalKeyIfPresent(restoreState, existingApprovalKey);
  return existingApprovalKey;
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
  restoreState?: ApplicationRestoreState | null;
}): Promise<string | undefined> {
  const approvalHmacKey = await ensureAutoApprovalHmacKey({
    dataRoot: params.dataRoot,
    envKey: params.envApprovalHmacKey,
    automaticLocal: params.automaticLocal,
    readOnly: params.readOnly,
  });
  if (!params.readOnly) assertProjectRepositoryWritable(params.repository);
  await ensureAutoExecutionAuthorityRoot(params);
  if (!params.readOnly) assertProjectRepositoryWritable(params.repository);
  assertRestoredApprovalKeyIfPresent(params.restoreState ?? null, approvalHmacKey);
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
