import { createHash } from 'node:crypto';
import {
  type ReferenceCandidateAssessment,
  ReferenceCandidateAssessmentSchema,
  type ReferenceCandidateKind,
  type ReferenceDuplicateLink,
  type ReferenceFolderAssessmentResult,
  ReferenceFolderAssessmentResultSchema,
} from '../../contracts/src/r14/reference-assessment.ts';
import { SCHEMA_VERSION } from '../../contracts/src/r14/schema-version.ts';
import {
  classifyCandidateKind,
  computeFolderBaselines,
  deriveLinkedAssets,
  deriveStyleSummary,
  type NeighborIssueBaseline,
  type ReferenceCandidateInput,
  selectPrimaryCandidateIdsBySha,
} from './reference-selector-baselines.ts';
import { computeCandidateSignals } from './reference-selector-scoring.ts';

export type { NeighborIssueBaseline, ReferenceCandidateInput };

export interface ReferenceSelectorOptions {
  assessmentId?: string;
  issueIdentifier?: string;
  assessedAt?: string;
  neighbors?: readonly NeighborIssueBaseline[];
  tiebreakMarginThreshold?: number;
  autoSelectConfidenceThreshold?: number;
}

export interface AssessedCandidateBundle {
  assessment: ReferenceFolderAssessmentResult;
  selectedBy: 'auto-confident' | 'human-tiebreak-required' | 'none';
}

const sha256Hex = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

function buildDuplicateLinks(
  currentId: string,
  currentInput: ReferenceCandidateInput,
  currentPageCount: number | null,
  allEntries: ReadonlyArray<{ id: string; input: ReferenceCandidateInput; pageCount: number | null }>,
): ReferenceDuplicateLink[] {
  const links: ReferenceDuplicateLink[] = [];
  for (const other of allEntries) {
    if (other.id === currentId) continue;
    if (other.input.sha256 === currentInput.sha256) {
      links.push({
        relatedCandidateId: other.id,
        relationship: 'exact-sha256',
        sha256: other.input.sha256,
      });
      continue;
    }
    const isCompanionPdf =
      other.input.format === 'pdf' &&
      currentInput.format !== 'pdf' &&
      currentPageCount !== null &&
      other.pageCount !== null &&
      Math.abs(currentPageCount - other.pageCount) <= 2;
    if (isCompanionPdf) {
      links.push({
        relatedCandidateId: other.id,
        relationship: 'companion-proof',
        sha256: other.input.sha256,
      });
    }
  }
  return links.slice(0, 64);
}

function decideCanonicalSelection(
  ranked: ReferenceCandidateAssessment[],
  options: ReferenceSelectorOptions,
): {
  selectedCandidateId: string | null;
  requiresHumanTiebreak: boolean;
  tiebreakReason: string | undefined;
  selectedBy: AssessedCandidateBundle['selectedBy'];
} {
  const eligibleInteriors = ranked.filter(
    (c) => c.classification === 'interior' && (c.format === 'indd' || c.format === 'idml'),
  );
  if (eligibleInteriors.length === 0) {
    return {
      selectedCandidateId: null,
      requiresHumanTiebreak: ranked.length > 0,
      tiebreakReason:
        ranked.length > 0
          ? 'No confident multi-page interior candidate found; human review required.'
          : undefined,
      selectedBy: ranked.length > 0 ? 'human-tiebreak-required' : 'none',
    };
  }

  const top = eligibleInteriors[0]!;
  const runnerUp = eligibleInteriors[1];
  const minConf = options.autoSelectConfidenceThreshold ?? 0.65;
  const marginThreshold = options.tiebreakMarginThreshold ?? 0.05;

  if (top.confidenceScore < minConf) {
    return {
      selectedCandidateId: null,
      requiresHumanTiebreak: true,
      tiebreakReason: `Top interior candidate confidence (${top.confidenceScore}) is below threshold (${minConf}).`,
      selectedBy: 'human-tiebreak-required',
    };
  }

  if (runnerUp && runnerUp.sha256 !== top.sha256) {
    const gap = Number((top.confidenceScore - runnerUp.confidenceScore).toFixed(4));
    const pageConflict =
      top.pageCount !== null &&
      runnerUp.pageCount !== null &&
      Math.abs(top.pageCount - runnerUp.pageCount) >= 4;
    if (gap < marginThreshold || (pageConflict && gap < marginThreshold * 2)) {
      return {
        selectedCandidateId: null,
        requiresHumanTiebreak: true,
        tiebreakReason: `Ambiguous interior candidates "${top.displayName}" (${top.confidenceScore}) vs "${runnerUp.displayName}" (${runnerUp.confidenceScore}); score gap=${gap} is below ${marginThreshold}.`,
        selectedBy: 'human-tiebreak-required',
      };
    }
  }

  return {
    selectedCandidateId: top.candidateId,
    requiresHumanTiebreak: false,
    tiebreakReason: undefined,
    selectedBy: 'auto-confident',
  };
}

function buildAssessmentRecord(
  entry: {
    id: string;
    input: ReferenceCandidateInput;
    pageCount: number | null;
    linked: ReturnType<typeof deriveLinkedAssets>;
    styles: ReturnType<typeof deriveStyleSummary>;
    classification: ReferenceCandidateKind;
    signals: ReturnType<typeof computeCandidateSignals>;
  },
  duplicateLinks: ReferenceDuplicateLink[],
): ReferenceCandidateAssessment {
  const rawName = entry.input.displayName ?? entry.input.relativePath.split('/').at(-1) ?? entry.input.relativePath;
  const rationale = [
    `classification=${entry.classification}`,
    `score=${entry.signals.totalScore}`,
    ...entry.signals.rationaleParts,
    ...(entry.input.nativeMetadataNote ? [entry.input.nativeMetadataNote] : []),
  ]
    .join('; ')
    .slice(0, 1024);

  return {
    schemaVersion: SCHEMA_VERSION,
    candidateId: entry.id,
    relativePath: entry.input.relativePath.slice(0, 256),
    displayName: rawName.slice(0, 256),
    format: entry.input.format,
    sha256: entry.input.sha256,
    fileSizeBytes: entry.input.fileSizeBytes,
    ...(entry.input.modifiedAt ? { modifiedAt: entry.input.modifiedAt } : {}),
    classification: entry.classification,
    pageCount: entry.pageCount,
    linkedAssets: entry.linked,
    styles: entry.styles,
    duplicateLinks,
    confidenceScore: entry.signals.totalScore,
    selectionRationale: rationale || 'Candidate inspected structurally.',
    selectedAsCanonical: false,
    disqualificationReasons: entry.signals.disqualificationReasons.slice(0, 32),
  };
}

export function assessReferenceCandidates(
  rawCandidates: readonly ReferenceCandidateInput[],
  options: ReferenceSelectorOptions = {},
): AssessedCandidateBundle {
  const sortedInputs = [...rawCandidates].sort(
    (a, b) => a.relativePath.localeCompare(b.relativePath) || a.sha256.localeCompare(b.sha256),
  );
  const baselines = computeFolderBaselines(sortedInputs, options.neighbors ?? []);
  const staged = sortedInputs.map((input, idx) => {
    const shaLower = input.sha256.toLowerCase();
    const id = input.candidateId ?? `cand-${idx + 1}-${shaLower.slice(0, 10)}`;
    const pageCount = input.idmlReport ? input.idmlReport.counts.pages : (input.pageCount ?? null);
    const linked = deriveLinkedAssets(input);
    const styles = deriveStyleSummary(input);
    const normalizedInput = { ...input, sha256: shaLower };
    return { id, input: normalizedInput, pageCount, linked, styles };
  });

  const primaryBySha = selectPrimaryCandidateIdsBySha(staged, baselines);

  const prepared = staged.map((entry) => {
    const isExactDuplicateSecondary = primaryBySha.get(entry.input.sha256) !== entry.id;
    const classification = classifyCandidateKind(
      entry.input,
      entry.pageCount,
      baselines,
      isExactDuplicateSecondary,
    );
    const signals = computeCandidateSignals({
      input: entry.input,
      classification,
      pageCount: entry.pageCount,
      linked: entry.linked,
      styles: entry.styles,
      baselines,
      isExactDuplicateSecondary,
      issueIdentifier: options.issueIdentifier,
    });
    return { ...entry, classification, signals };
  });

  const preliminary = prepared.map((entry) =>
    buildAssessmentRecord(entry, buildDuplicateLinks(entry.id, entry.input, entry.pageCount, prepared)),
  );
  const ranked = [...preliminary].sort(
    (a, b) =>
      b.confidenceScore - a.confidenceScore ||
      a.relativePath.localeCompare(b.relativePath) ||
      a.sha256.localeCompare(b.sha256),
  );

  const decision = decideCanonicalSelection(ranked, options);
  const finalized = ranked.map((c) =>
    ReferenceCandidateAssessmentSchema.parse({
      ...c,
      selectedAsCanonical: c.candidateId === decision.selectedCandidateId,
    }),
  );
  const preservedAlternatives = finalized.filter((c) => !c.selectedAsCanonical);
  const folderDigest = sha256Hex(finalized.map((c) => [c.relativePath, c.sha256, c.fileSizeBytes]));
  const assessedAt = options.assessedAt ?? new Date().toISOString();

  const assessment = ReferenceFolderAssessmentResultSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    assessmentId: options.assessmentId ?? `refassess-${folderDigest.slice(0, 16)}`,
    folderDigest,
    selectedCandidateId: decision.selectedCandidateId,
    requiresHumanTiebreak: decision.requiresHumanTiebreak,
    ...(decision.tiebreakReason ? { tiebreakReason: decision.tiebreakReason } : {}),
    candidates: finalized.slice(0, 256),
    preservedAlternatives: preservedAlternatives.slice(0, 256),
    assessedAt,
  });

  return { assessment, selectedBy: decision.selectedBy };
}
