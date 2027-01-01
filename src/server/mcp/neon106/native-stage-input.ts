import { z } from 'zod';
import { ProposalHash, ProposalId } from '../../../../packages/contracts/src/agent-proposals.ts';

// Session controls are never part of the saved recipe or a source selection.
export const NativeRunControls = z.object({
  allowLaunch: z.boolean().default(false),
  nativeDocumentId: z.union([z.number().int().positive(), z.string().trim().min(1).max(160)]).optional(),
  nativeDocumentPath: z.string().trim().min(1).max(1024).nullable().optional(),
  retouchedLayoutFileId: ProposalId.optional(),
  retouchedLayoutSha256: ProposalHash.optional(),
});

export function nativeRecoveryTool(code: string) {
  if (code === 'NATIVE_HOST_UNAVAILABLE' || code === 'NATIVE_HOST_BUSY') return 'get_native_bridge_status';
  if (code === 'STEP_CHANGED_RESUME_FIRST' || code === 'WORKSPACE_WRITER_BUSY') return 'resume_issue_run';
  return 'inspect_native_stages';
}
