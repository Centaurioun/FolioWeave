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
import { composeOverflowSafe } from '../src/server/overflow-composition-profile.ts';
import { composeIdmlStoriesWithSessions } from '../packages/idml-core/src/composer/index.ts';
import { validateIssueCompositionOutput } from '../src/server/issue-composition-qc.ts';
import { reconcileEditorialContent } from '../src/server/editorial-reconciliation.ts';
import { requireCurrentProfile } from '../src/server/production/profile-identity.ts';
import type { EnsureSourceArtifactForFileFn, PersistCommittedSourceArtifactFn } from './server-context.ts';
import {
  createReadOnlyApprovalClaimJournal,
  createReadOnlyLocalApprovalStore,
  createReadOnlyLocalArtifactStore,
  createReadOnlyNativeJobStore,
} from './read-only-store-facades.ts';

const APPLICATION_RESTORE_STATE = 'application-restore-state-v1.json';
const RESTORE_MARKER_REQUIRED_KEYS = ['approvalStoreId', 'authorizationResetRequired', 'format', 'schemaVersion'] as const;
const RESTORE_MARKER_ALLOWED_KEYS = new Set<string>([
  ...RESTORE_MARKER_REQUIRED_KEYS,
  'restoredAt',
  'priorApprovalKeySha256',
  'priorAuthorityGeneration',
]);
const RESTORE_MARKER_UUID_PATTERN = /^[a-f0-9-]{36}$/;
const RESTORE_MARKER_STRICT_UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const RESTORE_MARKER_SHA256_PATTERN = /^[a-f0-9]{64}$/;
const RESTORE_MARKER_DATETIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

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

function hasAllowedRestoreMarkerKeys(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value);
  for (const required of RESTORE_MARKER_REQUIRED_KEYS) {
    if (!Object.hasOwn(value, required)) return false;
  }
  return keys.every((key) => RESTORE_MARKER_ALLOWED_KEYS.has(key));
}

function isValidIsoTimestamp(value: unknown): boolean {
  if (typeof value !== 'string' || !RESTORE_MARKER_DATETIME_PATTERN.test(value)) return false;
  return !Number.isNaN(Date.parse(value));
}

function isMatchingOptionalString(
  value: Record<string, unknown>,
  key: string,
  pattern: RegExp,
): boolean {
  if (!Object.hasOwn(value, key)) return true;
  const field = value[key];
  return typeof field === 'string' && pattern.test(field);
}

function hasValidOptionalMarkerFields(value: Record<string, unknown>): boolean {
  if (Object.hasOwn(value, 'restoredAt') && !isValidIsoTimestamp(value.restoredAt)) return false;
  if (!isMatchingOptionalString(value, 'priorApprovalKeySha256', RESTORE_MARKER_SHA256_PATTERN)) return false;
  return isMatchingOptionalString(value, 'priorAuthorityGeneration', RESTORE_MARKER_STRICT_UUID_PATTERN);
}

function isRestoreMarkerShapeValid(value: Record<string, unknown>): boolean {
  if (!hasAllowedRestoreMarkerKeys(value)) return false;
  if (value.schemaVersion !== 1 || value.format !== 'folioweave-restore-state-v1') return false;
  if (value.authorizationResetRequired !== true) return false;
  if (typeof value.approvalStoreId !== 'string' || !RESTORE_MARKER_UUID_PATTERN.test(value.approvalStoreId)) {
    return false;
  }
  return hasValidOptionalMarkerFields(value);
}

function validateRestoreMarkerPayload(parsed: unknown): string {
  if (!isPlainObjectRecord(parsed) || !isRestoreMarkerShapeValid(parsed)) {
    throw new Error('Restored application authorization marker is invalid');
  }
  return parsed.approvalStoreId as string;
}

function readValidatedRestoreMarker(restoreMarker: string): string | null {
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

export type RestoreQuarantineState =
  | { readonly quarantined: false }
  | { readonly quarantined: true; readonly approvalStoreId: string };

export function inspectRestoreQuarantineMarker(dataRoot: string): RestoreQuarantineState {
  const root = path.resolve(dataRoot);
  const restoredId = readValidatedRestoreMarker(path.join(root, APPLICATION_RESTORE_STATE));
  if (restoredId) {
    return { quarantined: true, approvalStoreId: restoredId };
  }
  return { quarantined: false };
}

const RESTORE_REPROVISION_REQUIRED_MESSAGE =
  'RESTORE_REPROVISION_REQUIRED: Restored data root is quarantined pending offline reprovisioning. ' +
  'Start with readOnly: true to inspect restored projects and jobs, or run ' +
  '`tools/local-backup.ts reprovision-restored <data-root> [--init-missing]` while the server is stopped.';

const WORKSPACE_WRITE_CAPABILITY_BRAND = Symbol('FolioWeaveVerifiedNonQuarantinedWorkspace');

/** Opaque, non-serializable capability minted only after verifying a data root is not quarantined. */
export interface VerifiedNonQuarantinedWorkspaceCapability {
  readonly [WORKSPACE_WRITE_CAPABILITY_BRAND]: true;
  readonly dataRoot: string;
  toJSON(): never;
}

const verifiedWorkspaceCapabilities = new WeakMap<VerifiedNonQuarantinedWorkspaceCapability, string>();

function createRestoreReprovisionRequiredError(): Error {
  return new Error(RESTORE_REPROVISION_REQUIRED_MESSAGE);
}

export function verifyNonQuarantinedWorkspaceCapability(
  dataRoot: string,
): VerifiedNonQuarantinedWorkspaceCapability {
  const resolvedRoot = path.resolve(dataRoot);
  if (inspectRestoreQuarantineMarker(resolvedRoot).quarantined) {
    throw createRestoreReprovisionRequiredError();
  }
  const capability: VerifiedNonQuarantinedWorkspaceCapability = Object.freeze({
    [WORKSPACE_WRITE_CAPABILITY_BRAND]: true as const,
    dataRoot: resolvedRoot,
    toJSON(): never {
      throw new Error('WORKSPACE_QUARANTINE_CAPABILITY_NOT_SERIALIZABLE');
    },
  });
  verifiedWorkspaceCapabilities.set(capability, resolvedRoot);
  return capability;
}

export function assertVerifiedNonQuarantinedWorkspaceCapability(
  capability: VerifiedNonQuarantinedWorkspaceCapability | undefined,
  dataRoot: string,
): void {
  const resolvedRoot = path.resolve(dataRoot);
  const boundRoot = capability ? verifiedWorkspaceCapabilities.get(capability) : undefined;
  if (!boundRoot || boundRoot !== resolvedRoot) {
    throw new Error(
      'WORKSPACE_QUARANTINE_CAPABILITY_REQUIRED: writable store initialization requires a verified non-quarantined workspace capability',
    );
  }
  if (inspectRestoreQuarantineMarker(boundRoot).quarantined) {
    throw createRestoreReprovisionRequiredError();
  }
}

export function resolveStartupRestoreQuarantine(params: {
  dataRoot: string;
  readOnly: boolean;
  explicitExecutionAuthorityRoot?: string;
}): { restoreQuarantine: boolean; executionAuthorityRoot: string } {
  const restoreQuarantine = inspectRestoreQuarantineMarker(params.dataRoot).quarantined;
  if (restoreQuarantine && !params.readOnly) {
    throw createRestoreReprovisionRequiredError();
  }
  const defaultAuthorityRoot = resolveDefaultExecutionAuthorityRoot(params.dataRoot);
  const selectedAuthorityRoot = restoreQuarantine
    ? defaultAuthorityRoot
    : (params.explicitExecutionAuthorityRoot ?? defaultAuthorityRoot);
  return {
    restoreQuarantine,
    executionAuthorityRoot: path.resolve(selectedAuthorityRoot),
  };
}

export function resolveApprovalStorePath(dataRoot: string, configuredPath?: string): string {
  const root = path.resolve(dataRoot);
  const quarantine = inspectRestoreQuarantineMarker(root);
  if (quarantine.quarantined) {
    return path.join(root, `approval-records-restored-${quarantine.approvalStoreId}.json`);
  }
  return path.resolve(configuredPath || path.join(root, 'approval-records-v1.json'));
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

interface AutoModeAuthorityBaseParams {
  dataRoot: string;
  executionAuthorityRoot: string;
  explicitAuthorityRoot: boolean;
  envApprovalHmacKey?: string;
  automaticLocal: boolean;
  restoreQuarantine?: boolean;
  repository: ProjectRepository;
  writerFenceToken?: WriterFenceToken;
}

export type InitializeAutoModeAuthorityParams =
  | (AutoModeAuthorityBaseParams & {
      readOnly: true;
      workspaceCapability?: VerifiedNonQuarantinedWorkspaceCapability;
    })
  | (AutoModeAuthorityBaseParams & {
      readOnly: false;
      workspaceCapability: VerifiedNonQuarantinedWorkspaceCapability;
    });

export async function initializeAutoModeAuthority(
  params: InitializeAutoModeAuthorityParams,
): Promise<string | undefined> {
  if (!params.readOnly) {
    assertVerifiedNonQuarantinedWorkspaceCapability(params.workspaceCapability, params.dataRoot);
  }
  if (params.restoreQuarantine) return undefined;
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

interface BoundStoreBaseInputs {
  dataRoot: string;
  writerFenceToken?: WriterFenceToken;
  repository: ProjectRepository;
  now?: () => number;
  jobStore?: NativeJobStore;
  artifactStore?: LocalArtifactStore;
  approvalStore?: LocalApprovalStore;
  claimJournal?: ApprovalClaimJournal;
}

export type BoundStoreInputs =
  | (BoundStoreBaseInputs & {
      readOnly: true;
      workspaceCapability?: VerifiedNonQuarantinedWorkspaceCapability;
    })
  | (BoundStoreBaseInputs & {
      readOnly: false;
      workspaceCapability: VerifiedNonQuarantinedWorkspaceCapability;
    });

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
  if (!readOnly) {
    assertVerifiedNonQuarantinedWorkspaceCapability(inputs.workspaceCapability, dataRoot);
  }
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

  if (readOnly) {
    return {
      jobStore: createReadOnlyNativeJobStore(jobStore),
      artifactStore: createReadOnlyLocalArtifactStore(artifactStore),
      approvalStore: createReadOnlyLocalApprovalStore(approvalStore),
      claimJournal: createReadOnlyApprovalClaimJournal(claimJournal),
    };
  }
  const stores = { jobStore, artifactStore, approvalStore, claimJournal };
  bindStoreFenceTokens(stores, writerFenceToken);
  await loadAndRecoverBoundStores(stores, repository);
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
        const result = await composeOverflowSafe({ request, sourceIdmlBytes, articles });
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
