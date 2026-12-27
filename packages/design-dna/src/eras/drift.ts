import {
  SCHEMA_VERSION,
  DesignEra,
  StyleDriftReport,
  StyleDriftReportSchema,
} from '../../../contracts/src/index.ts';

export function calculateStyleDrift(
  eraA: DesignEra,
  eraB: DesignEra,
  options: { calculatedAt?: string } = {}
): StyleDriftReport {
  const warnings: string[] = [];

  const geomA = eraA.baselineGeometry;
  const geomB = eraB.baselineGeometry;

  const typoA = eraA.baselineTypography;
  const typoB = eraB.baselineTypography;

  // 1. Geometric Drift
  const widthDeltaMm = Number(Math.abs(geomA.trimWidthMm - geomB.trimWidthMm).toFixed(2));
  const heightDeltaMm = Number(Math.abs(geomA.trimHeightMm - geomB.trimHeightMm).toFixed(2));
  const maxW = Math.max(geomA.trimWidthMm, geomB.trimWidthMm, 1);
  const maxH = Math.max(geomA.trimHeightMm, geomB.trimHeightMm, 1);

  const hasBothMargins = geomA.defaultMarginsMm !== null && geomB.defaultMarginsMm !== null;
  let marginDiff = 0;
  let marginDriftComponent = 0;
  if (hasBothMargins) {
    const marginsA = geomA.defaultMarginsMm!;
    const marginsB = geomB.defaultMarginsMm!;
    const marginNormA = Math.sqrt(
      marginsA.top ** 2 + marginsA.bottom ** 2 + marginsA.inside ** 2 + marginsA.outside ** 2
    );
    const marginNormB = Math.sqrt(
      marginsB.top ** 2 + marginsB.bottom ** 2 + marginsB.inside ** 2 + marginsB.outside ** 2
    );
    marginDiff = Math.sqrt(
      (marginsA.top - marginsB.top) ** 2 +
      (marginsA.bottom - marginsB.bottom) ** 2 +
      (marginsA.inside - marginsB.inside) ** 2 +
      (marginsA.outside - marginsB.outside) ** 2
    );
    marginDriftComponent = marginDiff / (marginNormA + marginNormB || 1);
  }

  const geometricDrift = Number(
    Math.min(
      1.0,
      hasBothMargins
        ? (widthDeltaMm / maxW + heightDeltaMm / maxH + marginDriftComponent) / 3.0
        : (widthDeltaMm / maxW + heightDeltaMm / maxH) / 2.0
    ).toFixed(4)
  );

  const pageSizeChanged = widthDeltaMm > 1.0 || heightDeltaMm > 1.0;
  if (pageSizeChanged) {
    warnings.push(
      `Sayfa ebadı değişti: [${geomA.trimWidthMm}x${geomA.trimHeightMm}mm] -> [${geomB.trimWidthMm}x${geomB.trimHeightMm}mm]`
    );
  }

  const marginsChanged = hasBothMargins ? marginDiff > 2.0 : null;
  if (!hasBothMargins) {
    warnings.push('Kenar boşluğu değişimi doğrulanamadı: karşılaştırılan dönemlerden en az birinde tam kenar boşluğu ölçümü yok.');
  }

  // 2. Typographic Drift
  const bodyFontChanged =
    typoA.primaryBodyFontFamily.trim().toLowerCase() !==
    typoB.primaryBodyFontFamily.trim().toLowerCase();

  const sizeDeltaPt = Number(Math.abs(typoA.primaryBodySizePt - typoB.primaryBodySizePt).toFixed(2));
  const leadingDeltaPt = Number(Math.abs(typoA.primaryLeadingPt - typoB.primaryLeadingPt).toFixed(2));
  const maxSize = Math.max(typoA.primaryBodySizePt, typoB.primaryBodySizePt, 1);
  const maxLeading = Math.max(typoA.primaryLeadingPt, typoB.primaryLeadingPt, 1);

  const typographicDrift = Number(
    Math.min(
      1.0,
      (bodyFontChanged ? 0.5 : 0.0) +
      0.25 * (sizeDeltaPt / maxSize) +
      0.25 * (leadingDeltaPt / maxLeading)
    ).toFixed(4)
  );

  if (bodyFontChanged) {
    warnings.push(`Gövde font ailesi değişti: "${typoA.primaryBodyFontFamily}" -> "${typoB.primaryBodyFontFamily}"`);
  }

  // 3. Layout / Grid Drift
  const columnCountChanged = geomA.defaultColumns !== geomB.defaultColumns;
  const colDrift = columnCountChanged ? 0.5 : 0.0;
  const layoutDrift = Number(colDrift.toFixed(4));

  if (columnCountChanged) {
    warnings.push(`Sütun yapısı değişti: ${geomA.defaultColumns} kolon -> ${geomB.defaultColumns} kolon`);
  }

  // 4. Composite Drift Score
  const compositeDriftScore = Number(
    (0.35 * geometricDrift + 0.40 * typographicDrift + 0.25 * layoutDrift).toFixed(4)
  );

  let classification: 'identical' | 'compatible-evolution' | 'breaking-redesign' = 'compatible-evolution';
  if (compositeDriftScore < 0.05 && !bodyFontChanged && !pageSizeChanged && !columnCountChanged && marginsChanged === false) {
    classification = 'identical';
  } else if (compositeDriftScore >= 0.35 || bodyFontChanged || pageSizeChanged) {
    classification = 'breaking-redesign';
  }

  const report: StyleDriftReport = {
    schemaVersion: SCHEMA_VERSION,
    reportId: `drift-${eraA.eraId}-to-${eraB.eraId}`,
    fromEraId: eraA.eraId,
    toEraId: eraB.eraId,
    calculatedAt: options.calculatedAt ?? '1970-01-01T00:00:00.000Z',
    classification,
    geometricDrift,
    typographicDrift,
    layoutDrift,
    compositeDriftScore,
    geometricShift: {
      pageSizeChanged,
      widthDeltaMm,
      heightDeltaMm,
      marginsChanged,
    },
    gridShift: {
      columnCountChanged,
      fromColumns: geomA.defaultColumns,
      toColumns: geomB.defaultColumns,
      gutterDeltaMm: 0,
    },
    typographicShift: {
      bodyFontChanged,
      fromBodyFont: typoA.primaryBodyFontFamily,
      toBodyFont: typoB.primaryBodyFontFamily,
      sizeDeltaPt,
      leadingDeltaPt,
    },
    warnings,
  };

  return StyleDriftReportSchema.parse(report);
}
