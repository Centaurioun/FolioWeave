import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  LayoutSelection,
  ProposalHash,
  ProposalId,
  type ProposalReceipt,
} from '../../../packages/contracts/src/agent-proposals.ts';
import { isIssueCompositionRecordComplete } from '../../../packages/contracts/src/r14/issue-composition.ts';
import type { IdmlInspectionReport } from '../../../packages/contracts/src/r14/idml-inspection.ts';
import {
  appliedCompositionRequests,
  fingerprint,
  loadProposal,
  proposalStatus,
} from '../agent-proposal-store.ts';
import { loadLayout, styleRef } from '../agent-layout.ts';
import { previewTransfer } from '../issue-transfer-preview.ts';
import type { ProjectRepository } from '../repository.ts';
import { proposalReply } from './agent-proposals.ts';

type Style = IdmlInspectionReport['styles'][number];
type ComposeAction = Extract<
  Awaited<ReturnType<typeof loadProposal>>['action'],
  { kind: 'compose_idml' }
>;
type AppliedCompositionReceipt = ProposalReceipt & {
  state: 'applied';
  compositionId: string;
};
type TransferPreview = Awaited<ReturnType<typeof previewTransfer>>;

function signature(style: Style) {
  return fingerprint([
    style.kind,
    style.name,
    style.basedOn,
    style.fontFamily,
    style.pointSize,
    style.leading,
  ]);
}

function isAppliedCompositionReceipt(
  receipt: Awaited<ReturnType<typeof proposalStatus>>,
  projectId: string
): receipt is AppliedCompositionReceipt {
  return (
    receipt.state === 'applied' &&
    receipt.projectId === projectId &&
    Boolean(receipt.compositionId)
  );
}

function isMatchingCompositionRecord(
  action: ComposeAction,
  record: ReturnType<ProjectRepository['getIssueComposition']>,
  receipt: AppliedCompositionReceipt,
  projectId: string
): boolean {
  if (!isIssueCompositionRecordComplete(record) || record.projectId !== projectId) return false;
  if (record.requestDigest !== action.digest) return false;
  if (record.planId !== action.planId || record.planVersion !== action.expectedVersion) return false;
  if (record.derivativeSha256 !== receipt.derivativeSha256) return false;
  return (
    record.idmlSourceSha256 === action.layoutSha256 &&
    record.idmlSourceFileId === action.layoutFileId
  );
}

function isMatchingHistoricalComposition(
  action: Awaited<ReturnType<typeof loadProposal>>['action'],
  record: ReturnType<ProjectRepository['getIssueComposition']>,
  receipt: AppliedCompositionReceipt,
  projectId: string
): action is ComposeAction {
  if (action.kind !== 'compose_idml' || action.projectId !== projectId) return false;
  return isMatchingCompositionRecord(action, record, receipt, projectId);
}

function isMatchingLayoutFile(
  file: ReturnType<ProjectRepository['getFile']>,
  projectId: string,
  layoutSha256: string
): file is NonNullable<ReturnType<ProjectRepository['getFile']>> {
  if (!file || file.projectId !== projectId) return false;
  return file.sha256 === layoutSha256;
}

function loadVerifiedHistoricalLayout(
  repo: ProjectRepository,
  projectId: string,
  layoutFileId: string,
  layoutSha256: string
): IdmlInspectionReport | null {
  const file = repo.getFile(layoutFileId);
  if (!isMatchingLayoutFile(file, projectId, layoutSha256)) return null;
  const previous = repo.getIdmlReport(layoutFileId);
  if (!previous || previous.fileId !== file.fileId) return null;
  if (previous.sha256 !== file.sha256) return null;
  if (previous.status !== 'parsed' || previous.isSampleData) return null;
  return previous;
}

function indexStyles(styles: Style[], keyOf: (style: Style) => string): Map<string, Style[]> {
  const grouped = new Map<string, Style[]>();
  for (const style of styles) {
    const key = keyOf(style);
    grouped.set(key, [...(grouped.get(key) ?? []), style]);
  }
  return grouped;
}

function createStyleMatcher(previous: IdmlInspectionReport, report: IdmlInspectionReport) {
  const old = indexStyles(previous.styles, (style) => styleRef(previous, style));
  const current = indexStyles(report.styles, signature);
  return (ref: string | undefined, kind: string): string | null => {
    if (!ref) return null;
    const prior = old.get(ref);
    if (!prior || prior.length !== 1) return null;
    if (prior[0].kind !== kind) return null;
    const candidates = current.get(signature(prior[0]));
    if (!candidates || candidates.length !== 1) return null;
    return styleRef(report, candidates[0]);
  };
}

function buildStyleSuggestionRows(
  source: TransferPreview,
  action: ComposeAction,
  match: (ref: string | undefined, kind: string) => string | null
) {
  const emphasis = new Map(Object.entries(action.emphasis ?? {}));
  return [
    ...source.styles.map((s) => {
      const ref =
        s.kind === 'paragraph'
          ? action.styles.find((m) => m.sourceRef === s.sourceRef)?.paragraphRef
          : action.characterStyles?.find((m) => m.sourceRef === s.sourceRef)?.characterRef;
      return { kind: s.kind, sourceRef: s.sourceRef, suggestedRef: match(ref, s.kind), occurrences: s.occurrences };
    }),
    ...source.emphasis.map((key) => ({
      kind: 'emphasis',
      key,
      suggestedRef: match(emphasis.get(key), 'character'),
    })),
  ];
}

async function handleSuggestPreviousStyles(
  read: () => Promise<ProjectRepository>,
  root: string,
  input: z.infer<typeof LayoutSelection> & {
    previousRequestId: string;
    position: number;
    offset: number;
    expectedSnapshot?: string;
  }
) {
  const repo = await read();
  const layout = loadLayout(repo, input);
  const { report, plan } = layout;
  const receipt = await proposalStatus(root, input.previousRequestId);
  if (!isAppliedCompositionReceipt(receipt, plan.projectId)) {
    return proposalReply('APPLIED_COMPOSITION_REQUIRED', true);
  }
  const { action } = await loadProposal(root, input.previousRequestId);
  const record = repo.getIssueComposition(receipt.compositionId);
  if (!isMatchingHistoricalComposition(action, record, receipt, plan.projectId)) {
    return proposalReply('HISTORY_IDENTITY_CHANGED', true);
  }
  const previous = loadVerifiedHistoricalLayout(
    repo,
    plan.projectId,
    action.layoutFileId,
    action.layoutSha256
  );
  if (!previous) {
    return proposalReply('HISTORICAL_LAYOUT_UNAVAILABLE', true);
  }

  const source = await previewTransfer(repo, input, input.position, undefined, layout);
  const match = createStyleMatcher(previous, report);
  const rows = buildStyleSuggestionRows(source, action, match);

  const snapshot = fingerprint([plan, report.sha256, source.sourceSha256, input.previousRequestId, rows]);
  const isStalePage = Boolean(input.offset || input.expectedSnapshot) && input.expectedSnapshot !== snapshot;
  if (isStalePage) return proposalReply('RESTART_PAGINATION', true);

  const end = input.offset + 12;
  return proposalReply({
    snapshot,
    total: rows.length,
    unresolved: rows.filter((r) => !r.suggestedRef).length,
    items: rows.slice(input.offset, end),
    nextOffset: end < rows.length ? end : null,
    requiresEditorApproval: true,
    sameLayoutBytes: previous.sha256 === report.sha256,
    visualEquivalenceVerified: false,
  });
}

export function registerStyleHistory(
  server: McpServer,
  read: () => Promise<ProjectRepository>,
  root: string
) {
  const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

  server.registerTool(
    'list_issue_style_history',
    {
      title: 'Find applied local composition requests',
      description:
        'Local editor-approved composition records for one project. Continue with nextCursor even if the page is empty. Historical selections are not approval for the next issue.',
      annotations,
      inputSchema: z.object({ projectId: ProposalId, cursor: ProposalHash.optional() }).strict(),
    },
    async (input) => {
      try {
        const repo = await read();
        if (repo.getProject(input.projectId)?.isSampleData !== false) {
          return proposalReply('PROJECT_UNAVAILABLE', true);
        }
        return proposalReply(await appliedCompositionRequests(root, input.projectId, input.cursor));
      } catch {
        return proposalReply('STYLE_HISTORY_UNAVAILABLE', true);
      }
    }
  );

  server.registerTool(
    'suggest_previous_styles',
    {
      title: 'Suggest previously used styles for a planned manuscript',
      description:
        'Exact same-project source keys and matching style metadata only. Never transfers approval, spacer policy or Word conversion consent. Review visual equivalence in InDesign. Return unresolved mappings for manual selection.',
      annotations,
      inputSchema: LayoutSelection.extend({
        previousRequestId: ProposalHash,
        position: z.number().int().positive(),
        offset: z.number().int().nonnegative().max(100000).default(0),
        expectedSnapshot: ProposalHash.optional(),
      }),
    },
    async (input) => {
      try {
        return await handleSuggestPreviousStyles(read, root, input);
      } catch {
        return proposalReply('STYLE_SUGGESTIONS_UNAVAILABLE', true);
      }
    }
  );
}
