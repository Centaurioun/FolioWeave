import path from 'node:path';
import { isExplicitAutoLocalMode } from '../mcp/standalone-auto-writer.ts';
import { ProjectRepository } from '../repository.ts';
import {
  getLeaseWriterFenceToken,
  isProjectWriterAuthorityError,
  tryAcquireProjectWriterLease,
  type WriterFencePolicy,
} from '../writer-authority.ts';
import { IssueError } from './issue.ts';
import { savedRecipe } from './run.ts';
import { currentNativeProof, type NativeStageRecord } from './neon106/native-run-stages.ts';
import { resolveNativeRun } from './neon106/native-stage-executor.ts';
import type { RunSelectionData } from './neon106/run-storage.ts';
import { verifyNativeDraft } from './native-draft.ts';
import { writeNativeDraftDelivery } from './native-draft-delivery.ts';
import { inspectDraftLinks } from './native-draft-links.ts';

type Expected = { expectedPdfSha256: string; expectedInddSha256: string };
type PackageHooks = { onBeforeLink?: () => void | Promise<void> };

function requireCompleteInventory(proof: NativeStageRecord, placements: number) {
  // A pre-save inspection cannot establish where the reopened derivative resolved its links.
  const qc = proof.imageQc;
  if (!qc || qc.brokenLinks || qc.outsideRootLinks || qc.belowMinimumPpi || qc.totalImages !== placements) {
    throw new IssueError('NATIVE_DRAFT_UNACCOUNTED_LINKS');
  }
}

async function packageCurrentProof(
  root: string,
  selection: RunSelectionData,
  expected: Expected,
  fencePolicy: WriterFencePolicy,
  hooks?: PackageHooks,
) {
  const repo = new ProjectRepository(path.join(root, 'projects-v1'), undefined, { accessMode: 'read-only' });
  await repo.ensureInitialized();
  const resolved = await resolveNativeRun(root, repo, selection);
  const { ledger, plan } = resolved;
  const proof = currentNativeProof(ledger, plan.derivedFrom?.purpose === 'manuscript-revision');
  if (!proof || !ledger || !proof.draftLinksSha256) throw new IssueError('NATIVE_DRAFT_INVENTORY_REQUIRED');
  const verified = await verifyNativeDraft(root, selection, resolved, expected);
  if (verified.indd.sha256 !== expected.expectedInddSha256) throw new IssueError('NATIVE_DRAFT_INDD_CHANGED');
  const recipe = await savedRecipe(root, selection);
  const inventory = await inspectDraftLinks({
    runDir: path.dirname(verified.indd.path), repo, plan,
  }, recipe.policy?.fixedPageAssets ?? []);
  requireCompleteInventory(proof, inventory.placements);
  if (inventory.digest !== proof.draftLinksSha256) throw new IssueError('NATIVE_DRAFT_LINK_CHANGED');
  return writeNativeDraftDelivery({
    root,
    runRef: selection.runRef,
    proof,
    links: inventory.links,
    placementNames: inventory.placementNames,
    fencePolicy,
    onBeforeLink: hooks?.onBeforeLink,
  });
}

export async function packageNativeDraft(
  root: string,
  selection: RunSelectionData,
  expected: Expected,
  env: NodeJS.ProcessEnv,
  hooks?: PackageHooks,
) {
  if (!isExplicitAutoLocalMode(env)) throw new IssueError('NATIVE_DRAFT_AUTOMATIC_LOCAL_REQUIRED');
  const lease = await tryAcquireProjectWriterLease(root, { createRoot: false });
  if (!lease.acquired) throw new IssueError('WORKSPACE_WRITER_BUSY');
  try {
    const fencePolicy: WriterFencePolicy = { mode: 'fenced', token: getLeaseWriterFenceToken(lease.lease) };
    return await packageCurrentProof(root, selection, expected, fencePolicy, hooks);
  } catch (error) {
    if (error instanceof IssueError) throw error;
    if (isProjectWriterAuthorityError(error)) throw new IssueError(error.message);
    throw new IssueError('NATIVE_DRAFT_PACKAGE_UNAVAILABLE');
  } finally {
    await lease.lease.release();
  }
}
