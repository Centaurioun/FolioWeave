import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  ProposalHash,
  LayoutSelection,
  type ProposalReceipt,
} from '../../../packages/contracts/src/agent-proposals.ts';
import { isIssueCompositionRecordComplete, type IdmlInspectionReport } from '../../../packages/contracts/src/index.ts';
import { appliedCompositionRequests, fingerprint, loadProposal, proposalStatus } from '../agent-proposal-store.ts';
import { loadLayout, styleRef } from '../agent-layout.ts';
import { previewTransfer } from '../issue-transfer-preview.ts';
import type { ProjectRepository } from '../repository.ts';
import { IssueError } from './issue.ts';
import { AutomaticStyles } from './drafts.ts';

export const StyleHistory = z.array(ProposalHash).min(1).max(6);
export const ReusableStyleProfile=z.object({
  layoutSha256:ProposalHash,history:StyleHistory,digest:ProposalHash
}).strict();

type Style = IdmlInspectionReport['styles'][number];
type Selection = z.infer<typeof LayoutSelection>;
type ManualOverrides = z.infer<typeof AutomaticStyles>['overrides'];
type Mapping = {
  kind: 'paragraph' | 'character' | 'emphasis';
  key: string;
  target: string | null;
  support: number;
  reason: string;
};
type ComposeAction = Extract<Awaited<ReturnType<typeof loadProposal>>['action'], { kind: 'compose_idml' }>;
type Receipt = Awaited<ReturnType<typeof proposalStatus>>;
type AppliedReceipt = ProposalReceipt & { state: 'applied'; compositionId: string; derivativeSha256: string };
type VoteContext = {
  priorStyles: ReadonlyMap<string, Style | null>;
  current: ReadonlyMap<string, string[]>;
  evidence: Map<string, (string | null)[]>;
  used: Set<string>;
};

function signature(s: Style): string {
  return fingerprint([s.kind, s.name, s.basedOn, s.fontFamily, s.pointSize, s.leading]);
}

function indexCurrentStyles(report: IdmlInspectionReport): Map<string, string[]> {
  const current = new Map<string, string[]>();
  for (const s of report.styles) {
    const key = signature(s);
    current.set(key, [...(current.get(key) ?? []), styleRef(report, s)]);
  }
  return current;
}

function indexUniqueReportStyles(report: IdmlInspectionReport): Map<string, Style | null> {
  const styles = new Map<string, Style | null>();
  for (const s of report.styles) {
    const ref = styleRef(report, s);
    styles.set(ref, styles.has(ref) ? null : s);
  }
  return styles;
}

function isAppliedReceipt(receipt: Receipt, projectId: string): receipt is AppliedReceipt {
  if (receipt.state !== 'applied') return false;
  if (receipt.projectId !== projectId) return false;
  return Boolean(receipt.compositionId && receipt.derivativeSha256);
}

function isIndependentHistoryAction(
  action: Awaited<ReturnType<typeof loadProposal>>['action'],
  selection: Selection,
  seenPlans: ReadonlySet<string>,
  receipt: AppliedReceipt,
): action is ComposeAction {
  if (action.kind !== 'compose_idml') return false;
  if (receipt.planId !== action.planId || receipt.planVersion !== action.expectedVersion) return false;
  if (action.projectId !== selection.projectId || action.planId === selection.planId) return false;
  return !seenPlans.has(action.planId);
}

function matchesCompositionRecord(
  record: ReturnType<ProjectRepository['getIssueComposition']>,
  action: ComposeAction,
  receipt: ProposalReceipt,
  projectId: string,
): boolean {
  if (!isIssueCompositionRecordComplete(record)) return false;
  if (record.requestDigest !== action.digest || record.planId !== action.planId) return false;
  if (record.planVersion !== action.expectedVersion || record.projectId !== projectId) return false;
  if (record.derivativeSha256 !== receipt.derivativeSha256) return false;
  return record.idmlSourceFileId === action.layoutFileId && record.idmlSourceSha256 === action.layoutSha256;
}

function isValidHistoryReport(
  report: ReturnType<ProjectRepository['getIdmlReport']>,
  layoutSha256: string,
): report is IdmlInspectionReport {
  if (!report) return false;
  if (report.status !== 'parsed') return false;
  if (report.isSampleData) return false;
  return report.sha256 === layoutSha256;
}

function isValidHistoryFile(
  file: ReturnType<ProjectRepository['getFile']>,
  projectId: string,
): file is NonNullable<ReturnType<ProjectRepository['getFile']>> {
  if (!file) return false;
  if (file.isSampleData) return false;
  if (file.projectId !== projectId) return false;
  return file.kind === 'idml';
}

function matchesHistoryBytes(
  report: IdmlInspectionReport,
  file: NonNullable<ReturnType<ProjectRepository['getFile']>>,
  bytes: ReturnType<ProjectRepository['getFileBuffer']>,
): boolean {
  if (!bytes) return false;
  if (report.fileId !== file.fileId) return false;
  if (file.sha256 !== report.sha256) return false;
  if (file.sizeBytes !== bytes.length) return false;
  return createHash('sha256').update(bytes).digest('hex') === file.sha256;
}

function loadVerifiedHistoryReport(
  repo: ProjectRepository,
  projectId: string,
  layoutFileId: string,
  layoutSha256: string,
): IdmlInspectionReport {
  const file = repo.getFile(layoutFileId);
  const report = repo.getIdmlReport(layoutFileId);
  const bytes = repo.getFileBuffer(layoutFileId);
  if (!isValidHistoryReport(report, layoutSha256)) throw new IssueError('STYLE_HISTORY_CHANGED');
  if (!isValidHistoryFile(file, projectId)) throw new IssueError('STYLE_HISTORY_CHANGED');
  if (!matchesHistoryBytes(report, file, bytes)) throw new IssueError('STYLE_HISTORY_CHANGED');
  return report;
}

function resolveUniqueCurrentRef(
  prior: Style | null | undefined,
  kind: Mapping['kind'],
  current: ReadonlyMap<string, string[]>,
): string | null {
  const expectedKind = kind === 'paragraph' ? 'paragraph' : 'character';
  if (!prior || prior.kind !== expectedKind) return null;
  const matches = current.get(signature(prior));
  return matches?.length === 1 ? matches[0] : null;
}

function recordVote(ctx: VoteContext, kind: Mapping['kind'], key: string, ref: string): void {
  const row = `${kind}/${key}`;
  if (ctx.used.has(row)) throw new IssueError('AMBIGUOUS_PRIOR_MAPPING');
  ctx.used.add(row);
  const match = resolveUniqueCurrentRef(ctx.priorStyles.get(ref), kind, ctx.current);
  const prev = ctx.evidence.get(row) ?? [];
  ctx.evidence.set(row, [...prev, match]);
}

function recordActionVotes(
  action: ComposeAction,
  priorStyles: ReadonlyMap<string, Style | null>,
  current: ReadonlyMap<string, string[]>,
  evidence: Map<string, (string | null)[]>,
): void {
  const ctx: VoteContext = { priorStyles, current, evidence, used: new Set<string>() };
  for (const row of action.styles) recordVote(ctx, 'paragraph', row.sourceRef, row.paragraphRef);
  for (const row of action.characterStyles ?? []) recordVote(ctx, 'character', row.sourceRef, row.characterRef);
  for (const [key, ref] of Object.entries(action.emphasis ?? {})) {
    if (ref) recordVote(ctx, 'emphasis', key, ref);
  }
}

async function verifiedHistoryEntry(
  root: string,
  repo: ProjectRepository,
  selection: Selection,
  prior: { id: string; plans: ReadonlySet<string> },
) {
  const receipt = await proposalStatus(root, prior.id);
  if (!isAppliedReceipt(receipt, selection.projectId)) throw new IssueError('APPLIED_STYLE_HISTORY_REQUIRED');
  const { action } = await loadProposal(root, prior.id);
  if (!isIndependentHistoryAction(action, selection, prior.plans, receipt)) {
    throw new IssueError('INDEPENDENT_COMPOSITIONS_REQUIRED');
  }
  const record = repo.getIssueComposition(receipt.compositionId);
  if (!matchesCompositionRecord(record, action, receipt, selection.projectId)) {
    throw new IssueError('INDEPENDENT_COMPOSITIONS_REQUIRED');
  }
  return { action, derivative: receipt.derivativeSha256 };
}

async function collectHistoryEvidence(
  root: string,
  repo: ProjectRepository,
  selection: Selection,
  input: { history: readonly string[]; current: ReadonlyMap<string, string[]> },
): Promise<Map<string, (string | null)[]>> {
  const plans = new Set<string>();
  const requestIds = new Set<string>();
  const actionDigests = new Set<string>();
  const derivativeDigests = new Set<string>();
  const evidence = new Map<string, (string | null)[]>();
  for (const id of input.history) {
    if (requestIds.has(id)) throw new IssueError('INDEPENDENT_COMPOSITIONS_REQUIRED');
    requestIds.add(id);
    const { action, derivative } = await verifiedHistoryEntry(root, repo, selection, { id, plans });
    if (actionDigests.has(action.digest) || derivativeDigests.has(derivative)) {
      throw new IssueError('INDEPENDENT_COMPOSITIONS_REQUIRED');
    }
    plans.add(action.planId);
    actionDigests.add(action.digest);
    derivativeDigests.add(derivative);
    const report = loadVerifiedHistoryReport(repo, selection.projectId, action.layoutFileId, action.layoutSha256);
    recordActionVotes(action, indexUniqueReportStyles(report), input.current, evidence);
  }
  return evidence;
}

export interface ReferenceStyleVoteSummary {
  signatureKey: string;
  kind: Style['kind'];
  fontFamily: string | null;
  pointSize: number | null;
  leading: string | null;
  voteCount: number;
  supportingSha256s: string[];
}

function deduplicateReportsBySha(reports: readonly IdmlInspectionReport[]): {
  uniqueReports: Map<string, IdmlInspectionReport>;
  deduplicatedDuplicateFiles: number;
} {
  const uniqueReports = new Map<string, IdmlInspectionReport>();
  let deduplicatedDuplicateFiles = 0;
  for (const report of reports) {
    const sha = report.sha256.toLowerCase();
    if (uniqueReports.has(sha)) {
      deduplicatedDuplicateFiles += 1;
      continue;
    }
    uniqueReports.set(sha, report);
  }
  return { uniqueReports, deduplicatedDuplicateFiles };
}

function tallyReportStyleVotes(
  sha: string,
  report: IdmlInspectionReport,
  tally: Map<string, ReferenceStyleVoteSummary>,
): void {
  const seenInReport = new Set<string>();
  for (const style of report.styles) {
    const key = fingerprint([style.kind, style.fontFamily, style.pointSize, style.leading]);
    if (seenInReport.has(key)) continue;
    seenInReport.add(key);
    const existing = tally.get(key) ?? {
      signatureKey: key,
      kind: style.kind,
      fontFamily: style.fontFamily,
      pointSize: style.pointSize,
      leading: style.leading,
      voteCount: 0,
      supportingSha256s: [],
    };
    existing.voteCount += 1;
    existing.supportingSha256s.push(sha);
    tally.set(key, existing);
  }
}

/**
 * P29 Style Consensus across reference IDML reports:
 * - Identical SHA-256 bytes can cast AT MOST ONE independent vote regardless of filename.
 * - Style names/filenames are never treated as design evidence; votes group by structural typography signature.
 */
export function collectReferenceStyleConsensus(
  reports: readonly IdmlInspectionReport[],
): {
  distinctSourceCount: number;
  deduplicatedDuplicateFiles: number;
  votes: ReferenceStyleVoteSummary[];
} {
  const { uniqueReports, deduplicatedDuplicateFiles } = deduplicateReportsBySha(reports);
  const tally = new Map<string, ReferenceStyleVoteSummary>();
  for (const [sha, report] of uniqueReports.entries()) {
    tallyReportStyleVotes(sha, report, tally);
  }

  const votes = [...tally.values()].sort(
    (a, b) => b.voteCount - a.voteCount || a.signatureKey.localeCompare(b.signatureKey),
  );
  return {
    distinctSourceCount: uniqueReports.size,
    deduplicatedDuplicateFiles,
    votes,
  };
}

function resolveConsensusReason(
  explicit: string | undefined,
  collision: boolean,
  votes: readonly (string | null)[],
  exact: string | null | undefined,
  unanimous: string | null,
): string {
  if (explicit) return 'manual';
  if (collision) return 'current-name-conflict';
  if (!votes.length) return exact ? 'unique-name' : 'no-history';
  return unanimous ? 'consistent-history' : 'unresolved-history';
}

function resolveConsensusRow(
  evidence: ReadonlyMap<string, (string | null)[]>,
  rows: Map<string, Mapping>,
  entry: { kind: Mapping['kind']; key: string; explicit?: string; exact?: string | null },
): void {
  const id = `${entry.kind}/${entry.key}`;
  if (rows.has(id)) return;
  const votes = evidence.get(id) ?? [];
  const unanimous = votes.length > 0 && new Set(votes).size === 1 ? votes[0] : null;
  const collision = Boolean(entry.exact && unanimous && entry.exact !== unanimous);
  const target = entry.explicit ?? (votes.length ? (collision ? null : unanimous) : entry.exact ?? null);
  const reason = resolveConsensusReason(entry.explicit, collision, votes, entry.exact, unanimous);
  rows.set(id, { kind: entry.kind, key: entry.key, target, support: votes.length, reason });
}

function buildConsensusOverrides(items: readonly Mapping[], manual?: ManualOverrides) {
  if (!items.some(row => row.kind === 'paragraph') || items.some(row => !row.target)) return null;
  return AutomaticStyles.shape.overrides.parse({
    styles: items.flatMap((r) => (r.kind === 'paragraph' ? [{ sourceRef: r.key, paragraphRef: r.target }] : [])),
    characterStyles: items.flatMap((r) =>
      r.kind === 'character' ? [{ sourceRef: r.key, characterRef: r.target }] : [],
    ),
    emphasis: Object.fromEntries(items.filter((r) => r.kind === 'emphasis').map((r) => [r.key, r.target])),
    templateTypography: manual?.templateTypography,
  });
}

function findExplicitStyleRef(
  row: { kind: 'paragraph' | 'character'; sourceRef: string },
  manual?: ManualOverrides,
): string | undefined {
  if (row.kind === 'paragraph') {
    return manual?.styles?.find((m) => m.sourceRef === row.sourceRef)?.paragraphRef;
  }
  return manual?.characterStyles?.find((m) => m.sourceRef === row.sourceRef)?.characterRef;
}

function collectArticleConsensusRows(
  transfer: Awaited<ReturnType<typeof previewTransfer>>,
  evidence: ReadonlyMap<string, (string | null)[]>,
  rows: Map<string, Mapping>,
  manual?: ManualOverrides,
): void {
  for (const row of transfer.styles) {
    // Table and note segments are structural objects, never body paragraph targets.
    if (row.role && ['table', 'footnote', 'endnote'].includes(row.role)) continue;
    const explicit = findExplicitStyleRef(row, manual);
    resolveConsensusRow(evidence, rows, {
      kind: row.kind,
      key: row.sourceRef,
      explicit,
      exact: row.reference,
    });
  }
  for (const key of transfer.emphasis) {
    const explicit = Object.entries(manual?.emphasis ?? {}).find(([k]) => k === key)?.[1];
    resolveConsensusRow(evidence, rows, { kind: 'emphasis', key, explicit });
  }
}

// Count independent issues, never successive exports of the same plan.
export async function styleConsensus(
  root: string,
  repo: ProjectRepository,
  selection: Selection,
  history: string[],
  manual?: ManualOverrides,
) {
  const layout = loadLayout(repo, selection);
  const current = indexCurrentStyles(layout.report);
  const evidence = await collectHistoryEvidence(root, repo, selection, { history, current });
  const rows = new Map<string, Mapping>();

  for (const article of layout.plan.articles) {
    const transfer = await previewTransfer(
      repo,
      selection,
      article.position,
      manual?.templateTypography?.spacerParagraphRef,
      layout,
    );
    collectArticleConsensusRows(transfer, evidence, rows, manual);
  }

  const items = [...rows.values()];
  const unresolved = items.filter((row) => !row.target);
  const overrides = buildConsensusOverrides(items, manual);
  return {
    profile: !manual && overrides && items.length ? {
      layoutSha256: selection.layoutSha256, history,
      digest: fingerprint([selection.projectId,selection.layoutSha256,history,
        items.map(({kind,key,target})=>[kind,key,target]).sort((a,b)=>JSON.stringify(a)<JSON.stringify(b)?-1:1)]),
    }:null,
    items,
    unresolved,
    overrides,
    snapshot: fingerprint([selection, history, items, manual ?? null]),
  };
}

// Applied receipts are evidence, not an authorization for a new composition.
type SourceReceipt = {planId:string;requestId:string;created:number;layoutSha256:string};
export function recentStyleHistory(rows:readonly SourceReceipt[], currentPlan:string, layoutSha256:string, limit:number) {
  const used=new Set([currentPlan]);
  const history:string[]=[];
  for (const row of [...rows].sort((a,b)=>b.created-a.created || a.requestId.localeCompare(b.requestId))) {
    if (row.layoutSha256!==layoutSha256 || used.has(row.planId)) continue;
    used.add(row.planId);
    history.push(row.requestId);
    if (history.length===limit) break;
  }
  return history;
}

export async function discoverStyleHistory(root:string, selection:Selection, limit:number) {
  const rows:SourceReceipt[]=[];
  let cursor:string|undefined;
  for (let page=0;page<16;page++) {
    const result=await appliedCompositionRequests(root,selection.projectId,cursor);
    rows.push(...result.items);
    if (!result.nextCursor) {
      const history=recentStyleHistory(rows,selection.planId,selection.layoutSha256,limit);
      if (!history.length) throw new IssueError('NO_APPLIED_TEMPLATE_HISTORY');
      return history;
    }
    cursor=result.nextCursor;
  }
  throw new IssueError('SELECT_STYLE_HISTORY_EXPLICITLY');
}
