import {
  SynthesizedDesignRule,
  SynthesizedDesignRuleSchema,
  LayoutProvenance,
} from '../../../contracts/src/index.ts';
import { ExtractedPublicationFeatures } from '../extractor/types.ts';

export function synthesizeDesignRules(
  publications: ExtractedPublicationFeatures[],
  designEraId = 'era-default'
): SynthesizedDesignRule[] {
  if (publications.length === 0) return [];

  const rules: SynthesizedDesignRule[] = [];
  const primaryPub = publications[0];
  const baselineTypo = primaryPub.aggregateBaselineTypography;
  const baselineGeom = primaryPub.aggregateBaselineGeometry;

  const baseProvenance: LayoutProvenance = {
    issueId: primaryPub.issueId,
    issueFileName: primaryPub.fileName,
    sourceSha256: primaryPub.sha256,
    spreadId: primaryPub.spreads[0]?.spreadId ?? 'spread-1',
    pageId: primaryPub.spreads[0]?.pages[0]?.pageId ?? 'page-1',
    pageNumber: 1,
    frameIds: ['frame-rule-anchor'],
    measurementConfidence: 0.95,
    extractedAt: new Date().toISOString(),
    reviewLifecycleStatus: 'inferred',
  };

  // 1. Typography Rule: Primary Body Font & Size
  rules.push(
    SynthesizedDesignRuleSchema.parse({
      ruleId: `rule-typo-body-${designEraId}`,
      designEraId,
      category: 'typography',
      title: 'Ana Metin Tipografi Standardı',
      rationale: `Yayın standart gövde metni fontu ${baselineTypo.primaryBodyFontFamily} ${baselineTypo.primaryBodySizePt}pt / ${baselineTypo.primaryLeadingPt}pt satır aralığı olmalıdır.`,
      enforcement: 'hard',
      predicate: {
        metricName: 'primaryBodyPointSizePt',
        operator: 'equals',
        expectedValue: baselineTypo.primaryBodySizePt,
        unit: 'pt',
      },
      provenance: baseProvenance,
      supportCount: publications.length,
      confidence: 0.98,
      status: 'inferred-candidate',
    })
  );

  // 2. Grid Rule: Standard Column Count
  rules.push(
    SynthesizedDesignRuleSchema.parse({
      ruleId: `rule-grid-cols-${designEraId}`,
      designEraId,
      category: 'grid',
      title: 'Standart Sütun Izgarası',
      rationale: `Sayfa düzeni ${baselineGeom.defaultColumns}-sütunlu ızgara yapısına oturmalıdır.`,
      enforcement: 'soft',
      predicate: {
        metricName: 'defaultColumns',
        operator: 'equals',
        expectedValue: baselineGeom.defaultColumns,
        unit: 'count',
      },
      provenance: baseProvenance,
      supportCount: publications.length,
      confidence: 0.92,
      status: 'inferred-candidate',
    })
  );

  // 3. Margin Rule: Inside Margin Minimum
  rules.push(
    SynthesizedDesignRuleSchema.parse({
      ruleId: `rule-margin-inside-${designEraId}`,
      designEraId,
      category: 'margins',
      title: 'İç Kenar Boşluğu (Cilt Payı)',
      rationale: `Cilt payı için iç kenar boşluğu en az ${baselineGeom.defaultMarginsMm.inside} mm korunmalıdır.`,
      enforcement: 'hard',
      predicate: {
        metricName: 'insideMarginMm',
        operator: 'greaterThanOrEqual',
        expectedValue: baselineGeom.defaultMarginsMm.inside,
        unit: 'mm',
      },
      provenance: baseProvenance,
      supportCount: publications.length,
      confidence: 0.95,
      status: 'inferred-candidate',
    })
  );

  // 4. Hierarchy Rule: Headline Point Size
  const headSize = primaryPub.spreads[0]?.typography.primaryHeadingPointSizePt ?? 24;
  rules.push(
    SynthesizedDesignRuleSchema.parse({
      ruleId: `rule-hierarchy-head-${designEraId}`,
      designEraId,
      category: 'hierarchy',
      title: 'Başlık Hiyerarşi Skalası',
      rationale: `Ana başlık punto boyutu en az ${headSize}pt veya gövde metninin 2 katı olmalıdır.`,
      enforcement: 'soft',
      predicate: {
        metricName: 'headingPointSizePt',
        operator: 'greaterThanOrEqual',
        expectedValue: headSize,
        unit: 'pt',
      },
      provenance: baseProvenance,
      supportCount: publications.length,
      confidence: 0.88,
      status: 'inferred-candidate',
    })
  );

  return rules;
}
