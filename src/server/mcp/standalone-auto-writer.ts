import {
  createArtifactPersistenceHelpers,
  createServerCompositionService,
} from '../../../r01/server-startup-helpers.ts';
import { applyAutomaticProposal } from '../agent-proposal-actions.ts';
import { localDraftWriterRunning, proposalStatus } from '../agent-proposal-store.ts';
import { tryOpenWritableWorkspace } from '../workspace-access.ts';
import { assertProjectRepositoryWritable } from '../writer-authority.ts';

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

export async function executeStandaloneAutoDraft(
  root: string,
  requestId: string,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
) {
  if (!isExplicitAutoLocalMode(env)) return null;
  if (await localDraftWriterRunning(root)) {
    return waitForExternalDraftWriter(root, requestId);
  }

  const openAttempt = await tryOpenWritableWorkspace({
    dataRoot: root,
    createRoot: false,
    initializeAuthority: {
      automaticLocal: true,
      explicitAuthorityRoot: false,
    },
    initializeStores: true,
  });
  if (!openAttempt.acquired) {
    if (openAttempt.reason === 'lock-held') {
      return waitForExternalDraftWriter(root, requestId);
    }
    return null;
  }

  const { workspace } = openAttempt;
  try {
    const { repository, writerFenceToken } = workspace;
    const stores = workspace.stores!;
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
    await workspace.release();
  }
}
