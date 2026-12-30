import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { LayoutSelection, ProposalHash, ProposalId } from '../../../packages/contracts/src/agent-proposals.ts';
import { isIssueCompositionRecordComplete, type IdmlInspectionReport } from '../../../packages/contracts/src/index.ts';
import { appliedCompositionRequests, fingerprint, loadProposal, proposalStatus } from '../agent-proposal-store.ts';
import { loadLayout, styleRef } from '../agent-layout.ts';
import { previewTransfer } from '../issue-transfer-preview.ts';
import type { ProjectRepository } from '../repository.ts';
import { proposalReply } from './agent-proposals.ts';

type Style = IdmlInspectionReport['styles'][number];
function signature(style: Style) {
  return fingerprint([style.kind, style.name, style.basedOn, style.fontFamily, style.pointSize, style.leading]);
}

export function registerStyleHistory(server: McpServer, read: () => Promise<ProjectRepository>, root: string) {
  const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  server.registerTool('list_issue_style_history', {
    title: 'Find applied local composition requests',
    description: 'Local editor-approved composition records for one project. Continue with nextCursor even if the page is empty. Historical selections are not approval for the next issue.',
    annotations, inputSchema: z.object({ projectId: ProposalId, cursor: ProposalHash.optional() }).strict(),
  }, async input => {
    try {
      const repo = await read();
      if (repo.getProject(input.projectId)?.isSampleData !== false) return proposalReply('PROJECT_UNAVAILABLE', true);
      return proposalReply(await appliedCompositionRequests(root, input.projectId, input.cursor));
    } catch { return proposalReply('STYLE_HISTORY_UNAVAILABLE', true); }
  });
  server.registerTool('suggest_previous_styles', {
    title: 'Suggest previously used styles for a planned manuscript',
    description: 'Exact same-project source keys and matching style metadata only. Never transfers approval, spacer policy or Word conversion consent. Review visual equivalence in InDesign. Return unresolved mappings for manual selection.',
    annotations, inputSchema: LayoutSelection.extend({ previousRequestId: ProposalHash, position: z.number().int().positive(),
      offset: z.number().int().nonnegative().max(100000).default(0), expectedSnapshot: ProposalHash.optional() }),
  }, async input => {
    try {
      const repo = await read();
      const layout = loadLayout(repo, input);
      const { report, plan } = layout;
      const receipt = await proposalStatus(root, input.previousRequestId);
      if (receipt.state !== 'applied' || receipt.projectId !== plan.projectId || !receipt.compositionId) {
        return proposalReply('APPLIED_COMPOSITION_REQUIRED', true);
      }
      const { action } = await loadProposal(root, input.previousRequestId);
      const record = repo.getIssueComposition(receipt.compositionId);
      if (action.kind !== 'compose_idml' || action.projectId !== plan.projectId || !isIssueCompositionRecordComplete(record) ||
          record.projectId !== plan.projectId || record.requestDigest !== action.digest ||
          record.planId !== action.planId || record.planVersion !== action.expectedVersion ||
          record.derivativeSha256 !== receipt.derivativeSha256 || record.idmlSourceSha256 !== action.layoutSha256 ||
          record.idmlSourceFileId !== action.layoutFileId) return proposalReply('HISTORY_IDENTITY_CHANGED', true);
      const file = repo.getFile(action.layoutFileId);
      const previous = repo.getIdmlReport(action.layoutFileId);
      if (!file || file.projectId !== plan.projectId || file.sha256 !== action.layoutSha256 || !previous ||
          previous.fileId !== file.fileId || previous.sha256 !== file.sha256 || previous.status !== 'parsed' || previous.isSampleData) {
        return proposalReply('HISTORICAL_LAYOUT_UNAVAILABLE', true);
      }
      const source = await previewTransfer(repo, input, input.position, undefined, layout);
      const old = new Map<string, Style[]>();
      const current = new Map<string, Style[]>();
      for (const style of previous.styles) {
        const key = styleRef(previous, style);
        old.set(key, [...(old.get(key) ?? []), style]);
      }
      for (const style of report.styles) {
        const key = signature(style);
        current.set(key, [...(current.get(key) ?? []), style]);
      }
      function match(ref: string | undefined, kind: string) {
        const prior = ref ? old.get(ref) : undefined;
        if (!prior || prior.length !== 1 || prior[0].kind !== kind) return null;
        const candidates = current.get(signature(prior[0]));
        if (!candidates || candidates.length !== 1) return null;
        return styleRef(report, candidates[0]);
      }
      const emphasis = new Map(Object.entries(action.emphasis ?? {}));
      const rows = [
        ...source.styles.map(s => {
          const ref = s.kind === 'paragraph' ? action.styles.find(m => m.sourceRef === s.sourceRef)?.paragraphRef :
            action.characterStyles?.find(m => m.sourceRef === s.sourceRef)?.characterRef;
          return { kind: s.kind, sourceRef: s.sourceRef, suggestedRef: match(ref, s.kind), occurrences: s.occurrences };
        }),
        ...source.emphasis.map(key => ({ kind: 'emphasis', key, suggestedRef: match(emphasis.get(key), 'character') })),
      ];
      const snapshot = fingerprint([plan, report.sha256, source.sourceSha256, input.previousRequestId, rows]);
      if ((input.offset || input.expectedSnapshot) && input.expectedSnapshot !== snapshot) return proposalReply('RESTART_PAGINATION', true);
      const end = input.offset + 12;
      return proposalReply({ snapshot, total: rows.length, unresolved: rows.filter(r => !r.suggestedRef).length,
        items: rows.slice(input.offset, end), nextOffset: end < rows.length ? end : null, requiresEditorApproval: true,
        sameLayoutBytes: previous.sha256 === report.sha256, visualEquivalenceVerified: false });
    } catch { return proposalReply('STYLE_SUGGESTIONS_UNAVAILABLE', true); }
  });
}
