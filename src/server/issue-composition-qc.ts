import crypto from 'node:crypto';
import {
  inspectIdmlArchiveSession,
  type ValidatedArchiveSession,
} from '../../packages/idml-core/src/index.ts';
import {
  verifySingleStoryXml,
  type ExpectedStoryParagraph,
  type ExpectedStoryReplacement,
} from './production/qc-story-verification.ts';

export type { ExpectedStoryParagraph, ExpectedStoryReplacement };

export interface IssueCompositionQcReport {
  status: 'passed';
  sourceSha256: string;
  outputSha256: string;
  sourceBytesPreserved: true;
  verifiedStories: string[];
  unchangedEntryCount: number;
  nativeLayoutVerified: false;
}

export interface ValidateIssueCompositionOptions {
  sourceSession?: ValidatedArchiveSession;
  outputSession?: ValidatedArchiveSession;
  /** Allow multi-frame overflow producers to update Spreads/* and designmap.xml while still enforcing full Story XML & per-run QC. */
  allowLayoutSpreadChanges?: boolean;
  /** Allow structured IDML <Table> and endnote XML emitted by overflow-safe-dna-v3 while verifying exact cell/character parity. */
  allowStructuredTablesAndEndnotes?: boolean;
}

const sha = (value: Buffer) => crypto.createHash('sha256').update(value).digest('hex');

async function resolveVerifiedSession(
  bytes: Buffer,
  provided: ValidatedArchiveSession | undefined,
  mismatchCode: string,
  meta: { fileId: string; fileName: string },
): Promise<ValidatedArchiveSession> {
  if (!provided) return inspectIdmlArchiveSession(bytes, meta);
  if (provided.sha256 !== sha(bytes)) throw new Error(mismatchCode);
  return provided;
}

async function resolveComparisonSessions(
  sourceBytes: Buffer,
  outputBytes: Buffer,
  options: ValidateIssueCompositionOptions,
): Promise<{ sourceSession: ValidatedArchiveSession; outputSession: ValidatedArchiveSession }> {
  const [sourceSession, outputSession] = await Promise.all([
    resolveVerifiedSession(sourceBytes, options.sourceSession, 'QC_SOURCE_SESSION_SHA256_MISMATCH', { fileId: 'qc-source', fileName: 'source.idml' }),
    resolveVerifiedSession(outputBytes, options.outputSession, 'QC_OUTPUT_SESSION_SHA256_MISMATCH', { fileId: 'qc-output', fileName: 'composed.idml' }),
  ]);
  return { sourceSession, outputSession };
}

function assertStoryFrameIdentitiesPreserved(
  beforeFrames: readonly string[],
  afterFrames: readonly string[],
  storyId: string,
  allowLayoutSpreadChanges: boolean,
): void {
  const frameRemoved = beforeFrames.some((frameId) => !afterFrames.includes(frameId));
  const changed = !allowLayoutSpreadChanges && JSON.stringify(beforeFrames) !== JSON.stringify(afterFrames);
  if (frameRemoved || changed) {
    throw new Error(`QC_TARGET_FRAME_IDENTITY_CHANGED:${storyId}`);
  }
}

function resolveAndVerifyTargetStories(
  sourceSession: ValidatedArchiveSession,
  outputSession: ValidatedArchiveSession,
  replacements: readonly ExpectedStoryReplacement[],
  allowLayoutSpreadChanges: boolean,
): Map<string, ExpectedStoryReplacement> {
  const mapTargets = new Map<string, ExpectedStoryReplacement>();
  for (const item of replacements) {
    const sourceStories = sourceSession.storiesById.get(item.storyId) ?? [];
    if (sourceStories.length === 0) throw new Error(`QC_TARGET_STORY_MISSING:${item.storyId}`);
    mapTargets.set(sourceStories[0]!.filePath, item);

    const source = sourceStories[0]!;
    if (sourceStories.length !== 1 || !source.isActive || source.editSafety !== 'safe-editable') {
      throw new Error(`QC_TARGET_STORY_NOT_ACTIVE_OR_SAFE:${item.storyId}`);
    }
    const outputStories = outputSession.storiesById.get(item.storyId) ?? [];
    if (outputStories.length !== 1 || !outputStories[0]!.isActive) {
      throw new Error(`QC_OUTPUT_STORY_NOT_ACTIVE_OR_SAFE:${item.storyId}`);
    }
    assertStoryFrameIdentitiesPreserved(
      [...source.referencedByFrameIds].sort(),
      [...outputStories[0]!.referencedByFrameIds].sort(),
      item.storyId,
      allowLayoutSpreadChanges,
    );
  }
  return mapTargets;
}

function isAllowedLayoutEntry(entryPath: string, allowLayoutSpreadChanges: boolean): boolean {
  if (!allowLayoutSpreadChanges) return false;
  return entryPath === 'designmap.xml' || (entryPath.startsWith('Spreads/') && entryPath.toLowerCase().endsWith('.xml'));
}

function compareSourceEntries(
  sourceSession: ValidatedArchiveSession,
  outputSession: ValidatedArchiveSession,
  mapTargets: ReadonlyMap<string, ExpectedStoryReplacement>,
  allowLayoutSpreadChanges: boolean,
): number {
  let unchangedEntryCount = 0;
  for (const [entryPath, oldEntry] of sourceSession.entries) {
    const newEntry = outputSession.entries.get(entryPath);
    if (!newEntry) throw new Error(`QC_PACKAGE_ENTRY_REMOVED:${entryPath}`);
    if (oldEntry.buffer.equals(newEntry.buffer)) {
      unchangedEntryCount += 1;
    } else if (!mapTargets.has(entryPath) && !isAllowedLayoutEntry(entryPath, allowLayoutSpreadChanges)) {
      throw new Error(`QC_UNEXPECTED_ENTRY_CHANGE:${entryPath}`);
    }
  }
  return unchangedEntryCount;
}

function countUnchangedEntries(
  sourceSession: ValidatedArchiveSession,
  outputSession: ValidatedArchiveSession,
  mapTargets: ReadonlyMap<string, ExpectedStoryReplacement>,
  allowLayoutSpreadChanges: boolean,
): number {
  const unchangedEntryCount = compareSourceEntries(sourceSession, outputSession, mapTargets, allowLayoutSpreadChanges);
  for (const entryPath of outputSession.entries.keys()) {
    if (!sourceSession.entries.has(entryPath) && !isAllowedLayoutEntry(entryPath, allowLayoutSpreadChanges)) {
      throw new Error(`QC_PACKAGE_ENTRY_ADDED:${entryPath}`);
    }
  }
  return unchangedEntryCount;
}

/** Independently checks a writer result against the original IDML package and approved paragraph ledger. */
export async function validateIssueCompositionOutput(
  sourceBytes: Buffer,
  outputBytes: Buffer,
  replacements: ExpectedStoryReplacement[],
  options: ValidateIssueCompositionOptions = {},
): Promise<IssueCompositionQcReport> {
  if (!replacements.length || new Set(replacements.map((item) => item.storyId)).size !== replacements.length) {
    throw new Error('QC_TARGET_STORY_IDS_INVALID');
  }
  const allowLayoutSpreadChanges = Boolean(options.allowLayoutSpreadChanges);
  const allowStructuredTablesAndEndnotes = Boolean(options.allowStructuredTablesAndEndnotes);
  const { sourceSession, outputSession } = await resolveComparisonSessions(sourceBytes, outputBytes, options);
  const mapTargets = resolveAndVerifyTargetStories(sourceSession, outputSession, replacements, allowLayoutSpreadChanges);
  for (const [entryPath, expected] of mapTargets) {
    verifySingleStoryXml({
      entryPath,
      expected,
      sourceSession,
      outputSession,
      allowStructuredTablesAndEndnotes,
    });
  }
  const unchangedEntryCount = countUnchangedEntries(sourceSession, outputSession, mapTargets, allowLayoutSpreadChanges);
  return {
    status: 'passed',
    sourceSha256: sourceSession.sha256,
    outputSha256: outputSession.sha256,
    sourceBytesPreserved: true,
    verifiedStories: replacements.map((item) => item.storyId),
    unchangedEntryCount,
    nativeLayoutVerified: false,
  };
}

export interface StructuralQcLintCheck {
  checkId: string;
  status: 'PASS' | 'NOT_TESTED';
  detail: string;
}

export interface StructuralQcLintSummary {
  proofKind: 'approximate-structural-idml';
  sourceSha256: string;
  outputSha256: string;
  sourceBytesPreserved: true;
  nativeLayoutVerified: false;
  verifiedStoryCount: number;
  unchangedEntryCount: number;
  checks: StructuralQcLintCheck[];
}

/**
 * Produces an honest structural QC lint summary from a verified composition QC report.
 * Always keeps nativeLayoutVerified=false and marks visual/print checks NOT_TESTED.
 */
export function buildStructuralQcLintSummary(report: IssueCompositionQcReport): StructuralQcLintSummary {
  return {
    proofKind: 'approximate-structural-idml',
    sourceSha256: report.sourceSha256,
    outputSha256: report.outputSha256,
    sourceBytesPreserved: true,
    nativeLayoutVerified: false,
    verifiedStoryCount: report.verifiedStories.length,
    unchangedEntryCount: report.unchangedEntryCount,
    checks: [
      {
        checkId: 'structural-source-immutability',
        status: 'PASS',
        detail: `Source SHA-256 preserved (${report.sourceSha256}); derivative SHA-256 (${report.outputSha256}).`,
      },
      {
        checkId: 'structural-story-binding',
        status: 'PASS',
        detail: `Verified ${report.verifiedStories.length} active safe-editable story target(s) with unchanged frame identities.`,
      },
      {
        checkId: 'structural-package-diff',
        status: 'PASS',
        detail: `${report.unchangedEntryCount} non-target archive entries remained byte-identical.`,
      },
      {
        checkId: 'native-indesign-layout-and-overset',
        status: 'NOT_TESTED',
        detail: 'Native Adobe InDesign pagination, typography, and overset rendering were not performed.',
      },
    ],
  };
}
