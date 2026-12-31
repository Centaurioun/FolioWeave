import type { IdmlInspectionReport } from '../../packages/contracts/src/r14/idml-inspection.ts';
import { fingerprint } from './agent-proposal-store.ts';

type Sample = {
  issue: number;
  pageId: string;
  frameId: string;
  box: number[];
  size: number[];
  columns: number;
};

type TextFrame = IdmlInspectionReport['textFrames'][number];
type WorldBounds = NonNullable<TextFrame['worldBounds']>;
type EligibleBodyFrame = TextFrame & {
  parentStoryId: string;
  pageId: string;
  columnCount: number;
};

function hasActiveBodyStory(frame: TextFrame, activeStoryIds: ReadonlySet<string>): boolean {
  if (!frame.parentStoryResolved || !frame.parentStoryId) return false;
  return activeStoryIds.has(frame.parentStoryId);
}

function isEligibleBodyFrame(
  frame: TextFrame,
  activeStoryIds: ReadonlySet<string>,
): frame is EligibleBodyFrame {
  if (!frame.isVisible || !hasActiveBodyStory(frame, activeStoryIds)) return false;
  if (frame.spreadType !== 'document-spread') return false;
  if (!frame.pageId || !frame.columnCount) return false;
  return frame.resolutionConfidence === 'exact';
}

function hasMinimumBodyDimensions(frameBounds: WorldBounds, width: number, height: number): boolean {
  if (width <= 0 || height <= 0) return false;
  if (frameBounds.right - frameBounds.left < width * 0.2) return false;
  return frameBounds.bottom - frameBounds.top >= height * 0.4;
}

function isBoxWithinPage(box: readonly number[], width: number, height: number): boolean {
  if (box[0] < -0.01 || box[1] < -0.01) return false;
  return box[2] <= width + 0.01 && box[3] <= height + 0.01;
}

function buildBodySample(
  issue: number,
  frame: EligibleBodyFrame,
  pageBounds: WorldBounds | undefined,
): Sample | null {
  const frameBounds = frame.worldBounds;
  if (!pageBounds || !frameBounds) return null;
  const width = pageBounds.right - pageBounds.left;
  const height = pageBounds.bottom - pageBounds.top;
  if (!hasMinimumBodyDimensions(frameBounds, width, height)) return null;
  const box = [
    frameBounds.left - pageBounds.left,
    frameBounds.top - pageBounds.top,
    frameBounds.right - pageBounds.left,
    frameBounds.bottom - pageBounds.top,
  ];
  if (!isBoxWithinPage(box, width, height)) return null;
  return {
    issue,
    pageId: frame.pageId,
    frameId: frame.frameId,
    box: box.map((n) => +n.toFixed(2)),
    size: [width, height].map((n) => +n.toFixed(2)),
    columns: frame.columnCount,
  };
}

export function bodySamples(issue: number, report: IdmlInspectionReport) {
  const pages = new Map<string, WorldBounds>(
    report.spreads
      .filter((s) => s.spreadType === 'document-spread')
      .flatMap((s) =>
        s.pages.flatMap((p): readonly (readonly [string, WorldBounds])[] => {
          const bounds = p.worldBounds;
          return bounds ? [[JSON.stringify([s.spreadId, p.pageId]), bounds]] : [];
        }),
      ),
  );
  const active = new Set(
    report.stories
      .filter((s) => s.isActive && s.storyContext === 'document-active')
      .map((s) => s.storyId),
  );
  const samples: Sample[] = [];
  for (const frame of report.textFrames) {
    if (!isEligibleBodyFrame(frame, active)) continue;
    const sample = buildBodySample(issue, frame, pages.get(JSON.stringify([frame.spreadId, frame.pageId])));
    if (sample) samples.push(sample);
  }
  return samples;
}

export function bodyLibrary(samples: Sample[]) {
  const groups = new Map<string, Sample[]>();
  for (const s of samples) {
    const key = fingerprint([s.size, s.columns, s.box.map(Math.round)]);
    const group = groups.get(key) ?? [];
    group.push(s);
    groups.set(key, group);
  }
  return [...groups]
    .map(([reference, group]) => {
      const issues = [...new Set(group.map((s) => s.issue))];
      const { size, columns, box } = group[0];
      return {
        reference,
        size,
        columns,
        box,
        issues,
        occurrences: group.length,
        evidence: issues.map((i) => group.find((s) => s.issue === i)!),
      };
    })
    .sort(
      (a, b) =>
        b.issues.length - a.issues.length ||
        b.occurrences - a.occurrences ||
        a.reference.localeCompare(b.reference),
    );
}

function isValidCalibrationTolerance(tolerancePt: number): boolean {
  if (!Number.isFinite(tolerancePt)) return false;
  return tolerancePt >= 0 && tolerancePt <= 6;
}

function matchesBodyLibraryEntry(
  entry: ReturnType<typeof bodyLibrary>[number],
  sample: Sample,
  tolerancePt: number,
): boolean {
  if (entry.issues.length < 2 || entry.columns !== sample.columns) return false;
  if (!entry.size.every((n, i) => n === sample.size[i])) return false;
  return entry.box.every((n, i) => Math.abs(n - sample.box[i]) <= tolerancePt);
}

export function calibrateBody(
  samples: Sample[],
  library: ReturnType<typeof bodyLibrary>,
  tolerancePt: number,
) {
  const overlapsLibrary = samples.some((s) => library.some((l) => l.issues.includes(s.issue)));
  if (!isValidCalibrationTolerance(tolerancePt) || overlapsLibrary) {
    throw Error('INVALID_CALIBRATION');
  }
  const matches = samples.map((sample) => {
    const candidates = library.filter((entry) => matchesBodyLibraryEntry(entry, sample, tolerancePt));
    return { ...sample, candidates: candidates.map((c) => c.reference) };
  });
  return {
    tolerancePt,
    total: samples.length,
    unique: matches.filter((m) => m.candidates.length === 1).length,
    ambiguous: matches.filter((m) => m.candidates.length > 1).length,
    missing: matches.filter((m) => !m.candidates.length).length,
    matches,
  };
}
