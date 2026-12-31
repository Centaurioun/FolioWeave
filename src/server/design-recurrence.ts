import { bodyLibrary, bodySamples } from './body-layouts.ts';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ProposalHash, ProposalId } from '../../packages/contracts/src/agent-proposals.ts';
import type { IdmlInspectionReport } from '../../packages/contracts/src/r14/idml-inspection.ts';
import { fingerprint } from './agent-proposal-store.ts';
import { designSignals } from './issue-template-ranking.ts';
import { openingEvidence } from './recurring-openings.ts';
import type { ProjectRepository } from './repository.ts';

export const RecurrenceRequest = z.object({
  projectId: ProposalId,
  references: z
    .array(
      z
        .object({
          issue: z.number().int().positive().max(999999),
          fileId: ProposalId,
          sourceSha256: ProposalHash,
        })
        .strict(),
    )
    .min(2)
    .max(6),
  view: z.enum(['body', 'rules', 'openings', 'exceptions']).default('openings'),
  offset: z.number().int().min(0).max(100000).default(0),
  expectedSnapshot: ProposalHash.optional(),
}).strict();

type RecurrenceInput = z.infer<typeof RecurrenceRequest>;
type RecurrenceRef = RecurrenceInput['references'][number];

type InteriorInput = { issue: number; report: IdmlInspectionReport };

function assertDistinctInteriors(rows: readonly InteriorInput[]): void {
  if (rows.length < 2) throw Error('DISTINCT_INTERIORS_REQUIRED');
  if (new Set(rows.map((r) => r.issue)).size !== rows.length) throw Error('DISTINCT_INTERIORS_REQUIRED');
  if (new Set(rows.map((r) => r.report.sha256)).size !== rows.length) throw Error('DISTINCT_INTERIORS_REQUIRED');
  if (rows.some((r) => r.report.status !== 'parsed' || r.report.isSampleData)) {
    throw Error('DISTINCT_INTERIORS_REQUIRED');
  }
}

function groupDesignSignals(rows: readonly InteriorInput[]) {
  const groups = new Map<string, { reference: string; kind: string; untrustedLabel: string; issues: number[] }>();
  for (const { issue, report } of rows) {
    for (const [reference, { kind, untrustedLabel }] of designSignals(report)) {
      const group = groups.get(reference) ?? { reference, kind, untrustedLabel, issues: [] as number[] };
      group.issues.push(issue);
      groups.set(reference, group);
    }
  }
  return [...groups.values()].sort(
    (a, b) => b.issues.length - a.issues.length || a.reference.localeCompare(b.reference),
  );
}

export function designDraft(inputs: InteriorInput[]) {
  const rows = [...inputs].sort((a, b) => a.issue - b.issue);
  assertDistinctInteriors(rows);
  const references = rows.map(({ issue, report }) => ({ issue, sha256: report.sha256, pages: report.counts.pages }));
  const signals = groupDesignSignals(rows);
  const layouts = openingEvidence(rows.map((r) => r.report)).map(({ sources, examples, ...geometry }) => ({
    ...geometry,
    issues: sources.map((i) => rows[i - 1].issue),
    evidence: sources.map((i) => {
      const e = examples.find((x) => x.referenceIndex === i)!;
      return { issue: rows[i - 1].issue, pageId: e.pageId, frameId: e.frameId, storyRef: e.storyRef };
    }),
  }));
  const body = bodyLibrary(rows.flatMap((r) => bodySamples(r.issue, r.report)));
  const draft = {
    version: 2,
    validationStatus: 'unapproved',
    evidence: 'approximate-structural-idml',
    settings: {
      bodyUnit: 'pt',
      bodyGroupingPt: 1,
      minWidthFraction: 0.2,
      minHeightFraction: 0.4,
      minimumIssues: 2,
      boxResolutionPercent: 1,
      pageResolutionPt: 1,
    },
    references,
    body: body.filter((r) => r.issues.length >= 2),
    rules: signals.filter((row) => row.issues.length >= 2),
    openings: layouts.filter((r) => r.issues.length >= 2),
    exceptions: [...signals, ...layouts, ...body].filter((r) => r.issues.length === 1),
  };
  return { ...draft, snapshot: fingerprint(draft) };
}

function isValidRecurrenceFile(
  file: ReturnType<ProjectRepository['getFile']>,
  projectId: string,
  sourceSha256: string,
): file is NonNullable<ReturnType<ProjectRepository['getFile']>> {
  if (!file || file.projectId !== projectId) return false;
  if (file.isSampleData || file.kind !== 'idml') return false;
  if (file.status !== 'parsed') return false;
  return file.sha256 === sourceSha256;
}

function isValidRecurrenceReport(
  report: ReturnType<ProjectRepository['getIdmlReport']>,
  fileId: string,
  sourceSha256: string,
): report is IdmlInspectionReport {
  if (!report || report.fileId !== fileId) return false;
  return report.sha256 === sourceSha256;
}

function matchesRecurrenceBytes(
  bytes: ReturnType<ProjectRepository['getFileBuffer']>,
  expectedSize: number,
  sourceSha256: string,
): boolean {
  if (!bytes || bytes.length !== expectedSize) return false;
  return createHash('sha256').update(bytes).digest('hex') === sourceSha256;
}

function loadVerifiedRecurrenceReference(
  repo: ProjectRepository,
  projectId: string,
  ref: RecurrenceRef,
): { issue: number; report: IdmlInspectionReport } {
  const file = repo.getFile(ref.fileId);
  const report = repo.getIdmlReport(ref.fileId);
  const bytes = repo.getFileBuffer(ref.fileId);
  if (!isValidRecurrenceFile(file, projectId, ref.sourceSha256)) throw Error('STALE_REFERENCE');
  if (!isValidRecurrenceReport(report, ref.fileId, ref.sourceSha256)) throw Error('STALE_REFERENCE');
  if (!matchesRecurrenceBytes(bytes, file.sizeBytes, ref.sourceSha256)) throw Error('STALE_REFERENCE');
  return { issue: ref.issue, report };
}

function assertRecurrenceSnapshot(input: RecurrenceInput, snapshot: string): void {
  const requiresSnapshot = input.offset > 0 || Boolean(input.expectedSnapshot);
  if (requiresSnapshot && input.expectedSnapshot !== snapshot) {
    throw Error('STALE_SNAPSHOT');
  }
}

export function inspectRecurrence(repo: ProjectRepository, input: RecurrenceInput) {
  const verified = input.references.map((ref) => loadVerifiedRecurrenceReference(repo, input.projectId, ref));
  const draft = designDraft(verified);
  const { snapshot, references, validationStatus, evidence, settings } = draft;
  assertRecurrenceSnapshot(input, snapshot);
  const rows = draft[input.view];
  const end = input.offset + 4;
  const result = {
    snapshot,
    references,
    validationStatus,
    evidence,
    settings,
    total: rows.length,
    items: rows.slice(input.offset, end),
    nextOffset: end < rows.length ? end : null,
  };
  if (Buffer.byteLength(JSON.stringify(result)) > 24000) throw Error('OVERSIZE');
  return result;
}
