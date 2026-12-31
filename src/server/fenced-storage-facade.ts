import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { AgentProposal, ProposalReceipt } from '../../packages/contracts/src/agent-proposals.ts';
import type { NativePublishingEngineReceipt } from '../../packages/native-bridge/src/native-publishing-engine.ts';
import {
  claimProposal,
  enqueueProposal,
  finishProposal,
  type ProposalWriteOptions,
} from './agent-proposal-store.ts';
import { materializeExecutionInput } from './execution-input-materializer.ts';
import {
  fencedAtomicReplaceFile,
  fencedLinkNewFile,
  withFencedLockFile,
  type FencedAtomicReplaceOptions,
  type FencedLinkNewFileOptions,
  type FencedLockFileOptions,
} from './fenced-persistence.ts';
import {
  NativeDerivativeMaterializer,
  type ArtifactAccess,
  type JobAccess,
  type MaterializationRegistry,
  type NativeDerivativeMaterializerOptions,
} from './native-derivative-materializer.ts';
import { NativeDiscoverySessionStore } from './native-discovery-session.ts';
import { recordNativeDelivery } from './native-issue-delivery.ts';
import {
  assertWriterFenceToken,
  getLeaseWriterFenceToken,
  getProjectWriterFenceToken,
  withProjectWriterOperation,
  type ProjectWriterLease,
  type WriterBoundRepository,
  type WriterFenceToken,
} from './writer-authority.ts';

export interface FencedProposalWriter {
  enqueue(value: AgentProposal, options?: Omit<ProposalWriteOptions, 'fenceToken'>): ReturnType<typeof enqueueProposal>;
  claim(
    requestId: string,
    actorId: string,
    decision: string,
    options?: Omit<ProposalWriteOptions, 'fenceToken'>,
  ): ReturnType<typeof claimProposal>;
  finish(value: ProposalReceipt, options?: Omit<ProposalWriteOptions, 'fenceToken'>): ReturnType<typeof finishProposal>;
}

export interface FencedRunStorageWriter {
  writeRecipe(
    folder: string,
    targetPath: string,
    bytes: Buffer,
    options?: { onBeforeLink?: () => void | Promise<void> },
  ): Promise<void>;
  writeStageLedger(
    folder: string,
    targetPath: string,
    bytes: Buffer,
    maxBytes?: number,
    options?: { onBeforeRename?: () => void | Promise<void> },
  ): Promise<void>;
}

export interface FencedDerivativeMaterializerParams {
  workspace: string;
  artifacts: ArtifactAccess;
  jobs: JobAccess;
  registry: MaterializationRegistry;
  fault?: NativeDerivativeMaterializerOptions['fault'];
}

export interface FencedDiscoverySessionOptions {
  journalPath?: string;
  now?: () => number;
  enabled?: boolean;
  fault?: (point: string) => void | Promise<void>;
}

export interface FencedStorageFacadeOptions {
  repository?: WriterBoundRepository;
  lease?: ProjectWriterLease;
  dataRoot: string;
  executionAuthorityRoot: string;
  fenceToken?: WriterFenceToken;
  readOnly?: boolean;
}

export interface FencedStorageFacade {
  readonly dataRoot: string;
  readonly executionAuthorityRoot: string;
  readonly readOnly: boolean;
  atomicReplaceFile(options: Omit<FencedAtomicReplaceOptions, 'fenceToken'>): Promise<void>;
  linkNewFile(options: Omit<FencedLinkNewFileOptions, 'fenceToken'>): Promise<void>;
  withFencedLockFile<T>(options: Omit<FencedLockFileOptions, 'fenceToken'>, fn: () => Promise<T>): Promise<T>;
  createDerivativeMaterializer(params: FencedDerivativeMaterializerParams): NativeDerivativeMaterializer;
  createDiscoverySessionStore(options?: FencedDiscoverySessionOptions): NativeDiscoverySessionStore;
  materializeExecutionInput(
    bytes: Buffer,
    sha256: string,
    extension: 'docx' | 'idml',
    options?: { workspaceRoot?: string; onBeforeLink?: () => void | Promise<void> },
  ): Promise<string>;
  readonly proposals: FencedProposalWriter;
  readonly runStorage: FencedRunStorageWriter;
  recordNativeDelivery(
    key: string,
    result: NativePublishingEngineReceipt,
    options?: { root?: string; onBeforeLink?: () => void | Promise<void> },
  ): Promise<void>;
}

function resolveFacadeFenceToken(options: FencedStorageFacadeOptions): WriterFenceToken | undefined {
  if (options.readOnly === true || options.repository?.isReadOnly === true) return undefined;
  if (options.fenceToken) return options.fenceToken;
  if (options.lease) return getLeaseWriterFenceToken(options.lease);
  if (options.repository) return getProjectWriterFenceToken(options.repository);
  return undefined;
}

/**
 * Lease-bound facade centralizing all auxiliary disk writes under `dataRoot`
 * and `executionAuthorityRoot` with automatic `WriterFenceToken` verification
 * and `withProjectWriterOperation` drain tracking.
 */
export function createFencedStorageFacade(options: FencedStorageFacadeOptions): FencedStorageFacade {
  const dataRoot = path.resolve(options.dataRoot);
  const executionAuthorityRoot = path.resolve(options.executionAuthorityRoot);
  const resolvedToken = resolveFacadeFenceToken(options);
  const readOnly = options.readOnly === true || resolvedToken === undefined;

  const runWrite = async <T>(operation: (token: WriterFenceToken) => Promise<T>): Promise<T> => {
    if (!resolvedToken) {
      throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED');
    }
    if (options.repository) {
      return withProjectWriterOperation(options.repository, async () => {
        assertWriterFenceToken(resolvedToken);
        return operation(resolvedToken);
      });
    }
    assertWriterFenceToken(resolvedToken);
    return operation(resolvedToken);
  };

  const trackWrite = <T>(operation: () => Promise<T>): Promise<T> =>
    runWrite(() => operation());

  const proposals: FencedProposalWriter = {
    enqueue: (value, writeOptions) =>
      runWrite((fenceToken) => enqueueProposal(dataRoot, value, { ...writeOptions, fenceToken })),
    claim: (requestId, actorId, decision, writeOptions) =>
      runWrite((fenceToken) => claimProposal(dataRoot, requestId, actorId, decision, { ...writeOptions, fenceToken })),
    finish: (value, writeOptions) =>
      runWrite((fenceToken) => finishProposal(dataRoot, value, { ...writeOptions, fenceToken })),
  };

  const runStorage: FencedRunStorageWriter = {
    writeRecipe: (folder, targetPath, bytes, writeOptions) =>
      runWrite(async (fenceToken) => {
        const { writeRecipeAtomically } = await import('./production/neon106/run-storage.ts');
        return writeRecipeAtomically(folder, targetPath, bytes, { ...writeOptions, fenceToken });
      }),
    writeStageLedger: (folder, targetPath, bytes, maxBytes, writeOptions) =>
      runWrite(async (fenceToken) => {
        const { replaceFileAtomically } = await import('./production/neon106/run-storage.ts');
        return replaceFileAtomically(folder, targetPath, bytes, maxBytes, { ...writeOptions, fenceToken });
      }),
  };

  return {
    dataRoot,
    executionAuthorityRoot,
    readOnly,
    atomicReplaceFile: (replaceOptions) =>
      runWrite((fenceToken) => fencedAtomicReplaceFile({ ...replaceOptions, fenceToken })),
    linkNewFile: (linkOptions) =>
      runWrite((fenceToken) => fencedLinkNewFile({ ...linkOptions, fenceToken })),
    withFencedLockFile: (lockOptions, fn) =>
      runWrite((fenceToken) => withFencedLockFile({ ...lockOptions, fenceToken }, fn)),
    createDerivativeMaterializer: (params) =>
      new NativeDerivativeMaterializer(
        params.workspace,
        params.artifacts,
        params.jobs,
        params.registry,
        {
          ...(params.fault ? { fault: params.fault } : {}),
          ...(resolvedToken ? { fenceToken: resolvedToken } : {}),
          runWrite: trackWrite,
        },
      ),
    createDiscoverySessionStore: (discoveryOptions = {}) =>
      new NativeDiscoverySessionStore(
        discoveryOptions.journalPath ?? path.join(dataRoot, 'native-discovery-v1', 'journal.json'),
        {
          ...(discoveryOptions.now ? { now: discoveryOptions.now } : {}),
          ...(discoveryOptions.enabled !== undefined ? { enabled: discoveryOptions.enabled } : {}),
          ...(discoveryOptions.fault ? { fault: discoveryOptions.fault } : {}),
          ...(resolvedToken ? { fenceToken: resolvedToken } : {}),
          runWrite: trackWrite,
        },
      ),
    materializeExecutionInput: (bytes, sha256, extension, matOptions) =>
      runWrite((fenceToken) => {
        const workspaceRoot = matOptions?.workspaceRoot ?? realpathSync(executionAuthorityRoot);
        return materializeExecutionInput(workspaceRoot, bytes, sha256, extension, {
          fenceToken,
          ...(matOptions?.onBeforeLink ? { onBeforeLink: matOptions.onBeforeLink } : {}),
        });
      }),
    proposals,
    runStorage,
    recordNativeDelivery: (key, result, deliveryOptions) =>
      runWrite((fenceToken) =>
        recordNativeDelivery(deliveryOptions?.root ?? executionAuthorityRoot, key, result, {
          fenceToken,
          ...(deliveryOptions?.onBeforeLink ? { onBeforeLink: deliveryOptions.onBeforeLink } : {}),
        }),
      ),
  };
}
