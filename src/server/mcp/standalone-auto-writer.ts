import path from 'node:path';
import {
  createArtifactPersistenceHelpers,
  createServerCompositionService,
  initializeAutoModeAuthority,
  initializeBoundServerStores,
  resolveStartupRestoreQuarantine,
} from '../../../r01/server-startup-helpers.ts';
import { applyAutomaticProposal } from '../agent-proposal-actions.ts';
import { localDraftWriterRunning, proposalStatus } from '../agent-proposal-store.ts';
import { ProjectRepository } from '../repository.ts';
import {
  assertProjectRepositoryWritable,
  bindProjectRepository,
  getLeaseWriterFenceToken,
  tryAcquireProjectWriterLease,
} from '../writer-authority.ts';

export function isExplicitAutoLocalMode(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): boolean {
  const pairingSecret = typeof env.FOLIOWEAVE_LOCAL_PAIRING_SECRET === 'string'
    ? env.FOLIOWEAVE_LOCAL_PAIRING_SECRET.trim()
    : '';
  if (pairingSecret.length > 0) return false;
  const rawMode = typeof env.FOLIOWEAVE_LOCAL_MODE === 'string' ? env.FOLIOWEAVE_LOCAL_MODE.trim().toLowerCase() : '';
  return rawMode === 'auto';
}

// Discovery can supply the default only if the operator did not select a mode.
export async function automaticDraftMode(
  root: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): Promise<boolean> {
  if (env.FOLIOWEAVE_LOCAL_MODE?.trim() || env.FOLIOWEAVE_LOCAL_PAIRING_SECRET?.trim()) {
    return isExplicitAutoLocalMode(env);
  }
  return localDraftWriterRunning(root);
}

export async function waitForExternalDraftWriter(root: string, requestId: string) {
  let receipt = await proposalStatus(root, requestId);
  for (
    let attempt = 0;
    attempt < 20 && (receipt.state === 'pending' || receipt.state === 'claimed_or_uncertain');
    attempt += 1
  ) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    receipt = await proposalStatus(root, requestId);
  }
  return receipt;
}

// Any new non-HTTP writer entrypoint must invoke resolveStartupRestoreQuarantine({ dataRoot, readOnly: false })
// before acquiring a writer lease or mutating stores.
export async function executeStandaloneAutoDraft(
  root: string,
  requestId: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
) {
  const { restoreQuarantine, executionAuthorityRoot } = resolveStartupRestoreQuarantine({
    dataRoot: root,
    readOnly: false,
  });
  if (!isExplicitAutoLocalMode(env)) return null;
  if (await localDraftWriterRunning(root)) {
    return waitForExternalDraftWriter(root, requestId);
  }

  const leaseAttempt = await tryAcquireProjectWriterLease(root, { createRoot: false });
  if (!leaseAttempt.acquired) {
    if (leaseAttempt.reason === 'lock-held') {
      return waitForExternalDraftWriter(root, requestId);
    }
    return null;
  }

  try {
    const repository = new ProjectRepository(path.join(root, 'projects-v1'));
    bindProjectRepository(leaseAttempt.lease, repository);
    await repository.ensureInitialized();
    const writerFenceToken = getLeaseWriterFenceToken(leaseAttempt.lease);
    await initializeAutoModeAuthority({
      dataRoot: root,
      executionAuthorityRoot,
      explicitAuthorityRoot: false,
      automaticLocal: true,
      readOnly: false,
      restoreQuarantine,
      repository,
      writerFenceToken,
    });
    const stores = await initializeBoundServerStores({
      dataRoot: root,
      readOnly: false,
      writerFenceToken,
      repository,
    });
    const composition = createServerCompositionService({
      repository,
      artifactStore: stores.artifactStore,
      jobStore: stores.jobStore,
    });
    const { persistCommittedSourceArtifact } = createArtifactPersistenceHelpers({
      repository,
      artifactStore: stores.artifactStore,
      assertWritable: () => assertProjectRepositoryWritable(repository),
    });
    await applyAutomaticProposal({
      repo: repository,
      root,
      inbox: env.FOLIOWEAVE_INBOX_DIR,
      archive: persistCommittedSourceArtifact,
      composition,
      requestId,
      fencePolicy: { mode: 'fenced', token: writerFenceToken },
    });
    return await proposalStatus(root, requestId);
  } finally {
    await leaseAttempt.lease.release();
  }
}
