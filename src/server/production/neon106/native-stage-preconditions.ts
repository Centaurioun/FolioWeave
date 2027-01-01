import type { ProjectRepository } from '../../repository.ts';
import type { NativeRunStep, RunSelectionData } from './run-storage.ts';

// Resume reads the ledger without invoking either inspection or dispatch. Keep
// its policy gates here, outside resolveNativeRun, so recovery can still read
// blocked attempts. A stage digest alone cannot reflect a newly queued proposal.
export async function nativeStageBlockReason(
  root: string,
  repo: ProjectRepository,
  selection: RunSelectionData,
  stage: NativeRunStep,
  digest: string,
): Promise<string | null> {
  const { nextRunStep } = await import('../run.ts');
  const { view } = await nextRunStep(root, repo, selection);
  if (view.readyForNativeStage !== true) {
    return typeof view.reason === 'string' ? view.reason : 'resume-issue-run';
  }
  return view.stage === stage && view.expectedDigest === digest ? null : 'resume-issue-run';
}
