import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  IssueDraft, ProfileTemplate, ProjectDraft, ProposalHash, ReferenceEraDraft,
  type ProposalAction,
} from '../../../packages/contracts/src/agent-proposals.ts';
import { buildIssueDraft, proposalBaseline } from '../agent-proposal-actions.ts';
import {
  localDraftWriterRunning, enqueueProposal, loadProposal, interruptedRequests, lookupRequestKey, proposalStatus,
} from '../agent-proposal-store.ts';
import { observeProposal } from '../proposal-reconciliation.ts';
import { profileDraft } from '../publication-template.ts';
import { prepareReferenceEra } from '../reference-era.ts';
import type { ProjectRepository } from '../repository.ts';
import { verifyProposalSessionLease, type ProposalLeaseVerifier } from './proposal-lease.ts';
import {
  automaticDraftMode,
  executeStandaloneAutoDraft,
  waitForExternalDraftWriter,
} from './standalone-auto-writer.ts';

export function proposalReply(value: unknown, isError = false) {
  return { isError, content: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}
export const proposalHints = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
export const requestKey = z.string().uuid().describe('Unique UUID for this intent. Reuse it for retries only.');

type ProposalReply = ReturnType<typeof proposalReply>;

export type ProposalSubmitter = ((key: string, action: ProposalAction) => Promise<ProposalReply>) & {
  verifyLease: ProposalLeaseVerifier;
  requiresEditorApproval: () => Promise<boolean>;
};

async function guardReply(
  run: () => Promise<ProposalReply>,
  onError: string | ((error: unknown) => string),
): Promise<ProposalReply> {
  try {
    return await run();
  } catch (error) {
    return proposalReply(typeof onError === 'string' ? onError : onError(error), true);
  }
}

export function registerAgentProposals(
  server: McpServer,
  root: string,
  read: () => Promise<ProjectRepository>,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  verifyLease: ProposalLeaseVerifier = () => verifyProposalSessionLease(root),
): ProposalSubmitter {
  async function requireLease(run: () => Promise<ProposalReply>): Promise<ProposalReply> {
    const lease = await verifyLease();
    if (!lease.ok) return proposalReply(lease.code, true);
    return run();
  }

  const submit = (async (key: string, action: ProposalAction): Promise<ProposalReply> => {
    const lease = await verifyLease();
    if (!lease.ok) return proposalReply(lease.code, true);
    const repo = await read();
    const before = proposalBaseline(repo, action);
    const draft = action.kind === 'create_issue' ? buildIssueDraft(repo, action) : null;
    const auto = await automaticDraftMode(root, env);
    let receipt = await enqueueProposal(root, {
      version: 1, created: Date.now(), requestKey: key, before, action,
      manualOnly: auto ? undefined : true,
    });
    // A retried UUID resolves to the original request, possibly from another mode.
    const automatic = auto && receipt.state === 'pending' && !(await loadProposal(root, receipt.requestId)).manualOnly;
    if (automatic) {
      const applied = await localDraftWriterRunning(root)
        ? await waitForExternalDraftWriter(root, receipt.requestId)
        : await executeStandaloneAutoDraft(root, receipt.requestId, env);
      if (applied) receipt = applied;
    }
    return proposalReply({
      ...receipt, ...(receipt.state === 'pending' ? { requiresPairedEditor: !automatic, expiresInMinutesAtCreation: 15 } : {}),
      ...(draft ? { minPages: draft.minPages, maxPages: draft.maxPages, fit: 'heuristic-unmeasured' } : {}),
    });
  }) as ProposalSubmitter;
  submit.verifyLease = verifyLease;

  const readReply = (run: () => Promise<unknown>, fallbackError: string) =>
    guardReply(async () => proposalReply(await run()), fallbackError);

  server.registerTool('propose_profile_template', {
    title: 'Request an independent issue draft using a publication template',
    description: 'Use a selectable candidate from compare_publication_templates and its draftDigest as expectedDigest. Auto mode applies drafts. Manual mode requires paired editor approval. New story suggestions remain unconfirmed. No native composition or publication.',
    annotations: proposalHints, inputSchema: ProfileTemplate.extend({ requestKey, expectedDigest: ProposalHash }),
  }, ({ requestKey, expectedDigest, ...input }) => requireLease(() => guardReply(async () => {
    const { digest } = profileDraft(await read(), input);
    if (digest !== expectedDigest) return proposalReply('RESTART_TEMPLATE_COMPARISON', true);
    return submit(requestKey, { ...input, kind: 'profile_template', digest });
  }, 'PROFILE_DRAFT_UNAVAILABLE')));

  server.registerTool('propose_reference_era', {
    title: 'Request a separate design era from selected issues',
    description: 'Use two to six distinct IDML file identities from the same project and expectedStateVersion from get_publication_design (zero if absent). Auto mode creates a draft era. Manual mode requires paired editor approval. Derived rules are not approved automatically.',
    annotations: proposalHints, inputSchema: ReferenceEraDraft.extend({ requestKey }),
  }, ({ requestKey, ...input }) => requireLease(() => guardReply(async () => {
    const { digest } = prepareReferenceEra(await read(), input);
    return submit(requestKey, { ...input, kind: 'reference_era', digest });
  }, error => (
    error instanceof Error && error.message === 'REFERENCE_ERA_EXISTS'
      ? 'REFERENCE_ERA_EXISTS' : 'REFERENCE_ERA_UNAVAILABLE'
  ))));

  server.registerTool('propose_project', {
    title: 'Request a publication project',
    description: 'Request a new empty publication. The local automatic writer applies it directly. Manual mode requires editor approval. Pending is not created. Check get_proposal_status before continuing.',
    annotations: proposalHints, inputSchema: ProjectDraft.extend({ requestKey }),
  }, ({ requestKey, ...draft }) => requireLease(() => guardReply(
    () => submit(requestKey, { kind: 'create_project', ...draft }),
    'PROJECT_PROPOSAL_UNAVAILABLE',
  )));

  server.registerTool('propose_issue', {
    title: 'Request a new issue plan',
    description: 'Use ordered manuscript IDs and source hashes from list_manuscripts. Proposes a new plan with unassigned layouts. No article is edited or placed. Auto mode applies drafts. Manual mode requires paired editor approval.',
    annotations: proposalHints, inputSchema: IssueDraft.extend({ requestKey }),
  }, ({ requestKey, ...draft }) => requireLease(() => guardReply(
    () => submit(requestKey, { kind: 'create_issue', ...draft }),
    'ISSUE_PROPOSAL_UNAVAILABLE',
  )));

  const readHints = { readOnlyHint: true, openWorldHint: false, destructiveHint: false };

  server.registerTool('lookup_proposal_key', {
    title: 'Recover a lost proposal response',
    description: 'Look up an existing request by the UUID used on submission. No submission or retry is performed. A missing result does not establish that an action failed.',
    annotations: readHints, inputSchema: z.object({ requestKey }).strict(),
  }, ({ requestKey }) => readReply(() => lookupRequestKey(root, requestKey), 'REQUEST_OUTCOME_UNAVAILABLE'));

  server.registerTool('list_interrupted_requests', {
    title: 'Find incomplete project operations',
    description: 'Includes active claims, interrupted and partial operations. Continue until nextCursor is null. Do not replay. Use inspect_proposal_effects before consulting the editor.',
    annotations: readHints, inputSchema: z.object({ projectId: IssueDraft.shape.projectId, cursor: ProposalHash.optional() }).strict(),
  }, input => readReply(() => interruptedRequests(root, input.projectId, input.cursor), 'INTERRUPTED_REQUESTS_UNAVAILABLE'));

  server.registerTool('inspect_proposal_effects', {
    title: 'Compare a prior proposal with current records',
    description: 'Matching current state does not prove which operation created it. Does not change receipts, retry requests or verify output bytes. Resolve uncertain outcomes with the editor.',
    annotations: readHints, inputSchema: z.object({ requestId: ProposalHash }).strict(),
  }, ({ requestId }) => readReply(async () => observeProposal(await read(), root, requestId), 'RECONCILIATION_UNAVAILABLE'));

  server.registerTool('get_proposal_status', {
    title: 'Check operation receipt',
    description: 'Only applied indicates completion. For partial, stale or uncertain outcomes reconcile project state with the editor. Never retry uncertain actions automatically.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: z.object({ requestId: ProposalHash }).strict(),
  }, ({ requestId }) => readReply(() => proposalStatus(root, requestId), 'PROPOSAL_UNAVAILABLE'));

  return Object.assign(submit, { requiresEditorApproval: async () => !(await automaticDraftMode(root, env)) });
}
