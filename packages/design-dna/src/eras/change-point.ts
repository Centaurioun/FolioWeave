import {
  SCHEMA_VERSION,
  DesignEra,
  DesignEraSchema,
} from '../../../contracts/src/index.ts';
import { ExtractedPublicationFeatures } from '../extractor/types.ts';
import { extractPublicationLayoutFeatures } from '../extractor/index.ts';
import { IdmlInspectionReport } from '../../../contracts/src/index.ts';

function isInspectionReport(item: unknown): item is IdmlInspectionReport {
  return typeof item === 'object' && item !== null && 'previewMode' in item;
}

export function partitionDesignEras(
  items: (ExtractedPublicationFeatures | IdmlInspectionReport)[],
  publicationName = 'FolioWeave Magazine'
): DesignEra[] {
  if (items.length === 0) return [];

  // Convert any IdmlInspectionReports to ExtractedPublicationFeatures
  const pubs: ExtractedPublicationFeatures[] = items.map((item) =>
    isInspectionReport(item) ? extractPublicationLayoutFeatures(item) : item
  );

  // Group issues into eras by change-point detection
  const eras: DesignEra[] = [];
  let currentEraIssues: ExtractedPublicationFeatures[] = [pubs[0]];
  let eraIndex = 1;

  for (let i = 1; i < pubs.length; i++) {
    const prev = pubs[i - 1];
    const curr = pubs[i];

    const prevGeom = prev.aggregateBaselineGeometry;
    const currGeom = curr.aggregateBaselineGeometry;
    const prevTypo = prev.aggregateBaselineTypography;
    const currTypo = curr.aggregateBaselineTypography;

    // Detect shift
    const trimShift =
      Math.abs(prevGeom.trimWidthMm - currGeom.trimWidthMm) > 2.0 ||
      Math.abs(prevGeom.trimHeightMm - currGeom.trimHeightMm) > 2.0;

    const gridShift = prevGeom.defaultColumns !== currGeom.defaultColumns;

    const typoShift =
      prevTypo.primaryBodyFontFamily.trim().toLowerCase() !==
        currTypo.primaryBodyFontFamily.trim().toLowerCase() ||
      Math.abs(prevTypo.primaryBodySizePt - currTypo.primaryBodySizePt) > 1.0 ||
      Math.abs(prevTypo.primaryLeadingPt - currTypo.primaryLeadingPt) > 1.5;

    const isChangePoint = trimShift || gridShift || typoShift;

    if (isChangePoint) {
      // Finalize current era
      eras.push(buildEraFromIssues(currentEraIssues, eraIndex, publicationName, false));
      eraIndex++;
      currentEraIssues = [curr];
    } else {
      currentEraIssues.push(curr);
    }
  }

  // Finalize last era
  eras.push(buildEraFromIssues(currentEraIssues, eraIndex, publicationName, true));

  return eras;
}

function buildEraFromIssues(
  issues: ExtractedPublicationFeatures[],
  eraIndex: number,
  publicationName: string,
  isLatest: boolean
): DesignEra {
  const first = issues[0];
  const last = issues[issues.length - 1];

  const startIssueNumber = extractIssueNumber(first.fileName, eraIndex);
  const endIssueNumber = isLatest ? null : extractIssueNumber(last.fileName, eraIndex);

  const eraId = `era-${publicationName.toLowerCase().replace(/[^a-z0-9]/g, '-')}-regime-${eraIndex}`;
  const contributingIssueHashes = issues.map((p) => p.sha256);

  const baselineGeometry = first.aggregateBaselineGeometry;
  const baselineTypography = first.aggregateBaselineTypography;

  const archetypeIds = issues.flatMap((p) =>
    p.spreads.map(
      (s) => `arch-${p.issueId}-${s.spreadId}`.toLowerCase().replace(/[^a-z0-9_-]/g, '_')
    )
  );

  const era: DesignEra = {
    schemaVersion: SCHEMA_VERSION,
    eraId,
    publicationName,
    label: `Dönem ${eraIndex}: ${baselineGeometry.trimWidthMm}x${baselineGeometry.trimHeightMm}mm ${baselineTypography.primaryBodyFontFamily} (${baselineGeometry.defaultColumns} Kolon)`,
    startIssueNumber,
    endIssueNumber,
    issueCount: issues.length,
    contributingIssueHashes,
    baselineGeometry,
    baselineTypography,
    archetypeIds: Array.from(new Set(archetypeIds)),
    status: isLatest ? 'active-current' : 'historical-locked',
  };

  return DesignEraSchema.parse(era);
}

function extractIssueNumber(fileName: string, fallback: number): number {
  const match = fileName.match(/(\d+)/);
  if (match) {
    return parseInt(match[1], 10);
  }
  return fallback;
}
