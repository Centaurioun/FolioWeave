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
  publicationName = 'FolioWeave Magazine',
  chronology: Readonly<Record<string, number>> = {}
): DesignEra[] {
  if (items.length === 0) return [];

  // Convert any IdmlInspectionReports to ExtractedPublicationFeatures
  const pubs: ExtractedPublicationFeatures[] = items.map((item) =>
    isInspectionReport(item) ? extractPublicationLayoutFeatures(item) : item
  );

  // Chronology must come from an explicit reviewed source; array position and filename digits
  // are not publication chronology. Incomplete measurements cannot support change-point claims.
  if (pubs.some((p) => !Number.isInteger(chronology[p.issueId]) || chronology[p.issueId] <= 0)) return [];
  const ordered = [...pubs].sort((a, b) => chronology[a.issueId] - chronology[b.issueId]);
  if (new Set(ordered.map((p) => chronology[p.issueId])).size !== ordered.length) return [];
  const complete = ordered.every((p) => Number.isFinite(p.aggregateBaselineGeometry.trimWidthMm) && Number.isFinite(p.aggregateBaselineGeometry.trimHeightMm) && Number.isFinite(p.aggregateBaselineGeometry.defaultColumns) && p.aggregateBaselineGeometry.defaultMarginsMm !== null && p.aggregateBaselineTypography.primaryBodyFontFamily !== null && Number.isFinite(p.aggregateBaselineTypography.primaryBodySizePt) && Number.isFinite(p.aggregateBaselineTypography.primaryLeadingPt) && p.aggregateBaselineTypography.primaryHeadlineFontFamily !== null);
  if (!complete) return [];

  // Group issues into eras by explicit chronology.
  const eras: DesignEra[] = [];
  let currentEraIssues: ExtractedPublicationFeatures[] = [ordered[0]];
  let eraIndex = 1;

  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1];
    const curr = ordered[i];

    const prevGeom = prev.aggregateBaselineGeometry;
    const currGeom = curr.aggregateBaselineGeometry;
    const prevTypo = prev.aggregateBaselineTypography;
    const currTypo = curr.aggregateBaselineTypography;

    // Detect shift
    const trimShift =
      Math.abs(prevGeom.trimWidthMm! - currGeom.trimWidthMm!) > 2.0 ||
      Math.abs(prevGeom.trimHeightMm! - currGeom.trimHeightMm!) > 2.0;

    const gridShift = prevGeom.defaultColumns !== currGeom.defaultColumns;

    const marginDiff = Math.sqrt(
      (prevGeom.defaultMarginsMm!.top - currGeom.defaultMarginsMm!.top) ** 2 +
      (prevGeom.defaultMarginsMm!.bottom - currGeom.defaultMarginsMm!.bottom) ** 2 +
      (prevGeom.defaultMarginsMm!.inside - currGeom.defaultMarginsMm!.inside) ** 2 +
      (prevGeom.defaultMarginsMm!.outside - currGeom.defaultMarginsMm!.outside) ** 2
    );
    const marginShift = marginDiff > 2.0;

    const typoShift =
      prevTypo.primaryBodyFontFamily!.trim().toLowerCase() !==
        currTypo.primaryBodyFontFamily!.trim().toLowerCase() ||
      Math.abs(prevTypo.primaryBodySizePt! - currTypo.primaryBodySizePt!) > 1.0 ||
      Math.abs(prevTypo.primaryLeadingPt! - currTypo.primaryLeadingPt!) > 1.5;

    const isChangePoint = trimShift || gridShift || marginShift || typoShift;

    if (isChangePoint) {
      // Finalize current era
      eras.push(buildEraFromIssues(currentEraIssues, eraIndex, publicationName, false, chronology));
      eraIndex++;
      currentEraIssues = [curr];
    } else {
      currentEraIssues.push(curr);
    }
  }

  // Finalize last era
  eras.push(buildEraFromIssues(currentEraIssues, eraIndex, publicationName, true, chronology));

  return eras;
}

function buildEraFromIssues(
  issues: ExtractedPublicationFeatures[],
  eraIndex: number,
  publicationName: string,
  isLatest: boolean,
  chronology: Readonly<Record<string, number>>
): DesignEra {
  const first = issues[0];
  const last = issues[issues.length - 1];

  const startIssueNumber = chronology[first.issueId];
  const endIssueNumber = isLatest ? null : chronology[last.issueId];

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
    baselineGeometry: baselineGeometry as DesignEra['baselineGeometry'],
    baselineTypography: baselineTypography as DesignEra['baselineTypography'],
    archetypeIds: Array.from(new Set(archetypeIds)).sort(),
    status: isLatest ? 'active-current' : 'historical-locked',
  };

  return DesignEraSchema.parse(era);
}
