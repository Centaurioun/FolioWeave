import {
  SynthesizedDesignRule,
  SynthesizedDesignRuleSchema,
  LayoutProvenance,
  DesignEra,
} from '../../../contracts/src/index.ts';
import { ExtractedPublicationFeatures } from '../extractor/types.ts';
import { DETERMINISTIC_EXTRACTION_TIMESTAMP } from '../canonical.ts';

export function synthesizeDesignRules(
  publications: ExtractedPublicationFeatures[],
  designEra: Pick<DesignEra, 'eraId' | 'contributingIssueHashes'>,
  options: { extractedAt?: string } = {}
): SynthesizedDesignRule[] {
  const rules: SynthesizedDesignRule[] = [];
  const eraHashes = new Set(designEra.contributingIssueHashes.map((hash) => hash.toLowerCase()));
  if (
    publications.some(
      (publication) =>
        !/^[0-9a-f]{64}$/i.test(publication.sha256) || !eraHashes.has(publication.sha256.toLowerCase())
    )
  ) {
    return rules;
  }
  const distinct = [...new Map(publications.map((p) => [p.sha256.toLowerCase(), p])).values()].sort(
    (a, b) => a.sha256.toLowerCase().localeCompare(b.sha256.toLowerCase()) || a.issueId.localeCompare(b.issueId)
  );
  const extractedAt = options.extractedAt ?? DETERMINISTIC_EXTRACTION_TIMESTAMP;

  const provenanceFor = (pub: ExtractedPublicationFeatures): LayoutProvenance | null => {
    const spread = pub.spreads.find((s) => s.pages.length > 0);
    if (!spread) return null;
    return {
      issueId: pub.issueId,
      issueFileName: pub.fileName,
      sourceSha256: pub.sha256,
      spreadId: spread.spreadId,
      pageId: spread.pages[0].pageId || undefined,
      frameIds: [],
      extractedAt,
      reviewLifecycleStatus: 'inferred',
    };
  };
  const sourceReference = (pub: ExtractedPublicationFeatures) => {
    const spread = pub.spreads.find((candidate) => candidate.pages.length > 0)!;
    return {
      issueId: pub.issueId,
      pageIndex: spread.pages[0].pageIndex,
      sourceFileHash: pub.sha256,
      spreadId: spread.spreadId,
    };
  };
  const emit = (
    category: SynthesizedDesignRule['category'],
    suffix: string,
    title: string,
    metricName: string,
    value: number | string,
    unit: 'pt' | 'mm' | 'ratio' | 'count' | 'string',
    sources: ExtractedPublicationFeatures[]
  ) => {
    const first = sources[0];
    const provenance = provenanceFor(first);
    if (!provenance || distinct.length === 0) return;
    rules.push(
      SynthesizedDesignRuleSchema.parse({
        ruleId: `rule-${suffix}-${designEra.eraId}`,
        designEraId: designEra.eraId,
        category,
        title,
        rationale: `Observed value ${value} ${unit} in ${sources.length} distinct source issue(s) assigned to this era; candidate requires editorial review.`,
        enforcement: 'soft',
        predicate: { metricName, operator: 'equals', expectedValue: value, unit },
        provenance,
        supportCount: sources.length,
        supportingSources: sources.map(sourceReference),
        confidenceAvailability: 'uncalibrated',
        status: 'inferred-candidate',
      })
    );
  };
  const numericAgreement = (
    read: (p: ExtractedPublicationFeatures) => number | null
  ): { value: number; sources: ExtractedPublicationFeatures[] } | null => {
    const observed = distinct
      .map((p) => ({ p, value: read(p) }))
      .filter((x): x is { p: ExtractedPublicationFeatures; value: number } => typeof x.value === 'number' && Number.isFinite(x.value));
    if (!observed.length || observed.length !== distinct.length) return null;
    if (observed.some((x) => x.value !== observed[0].value)) return null;
    return { value: observed[0].value, sources: observed.map((x) => x.p) };
  };
  const bodySize = numericAgreement((p) => p.aggregateBaselineTypography.primaryBodySizePt);
  if (bodySize) {
    emit('typography', 'typo-body', 'Observed body point size', 'primaryBodyPointSizePt', bodySize.value, 'pt', bodySize.sources);
  }
  const columns = numericAgreement((p) => p.aggregateBaselineGeometry.defaultColumns);
  if (columns) {
    emit('grid', 'grid-cols', 'Observed column count', 'defaultColumns', columns.value, 'count', columns.sources);
  }
  const headingSizeForPublication = (p: ExtractedPublicationFeatures): number | null => {
    const counts = new Map<number, number>();
    for (const spread of p.spreads) {
      const size = spread.typography?.primaryHeadingPointSizePt;
      if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
        counts.set(size, (counts.get(size) ?? 0) + 1);
      }
    }
    if (counts.size === 0) return null;
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]![0];
  };
  const heading = numericAgreement(headingSizeForPublication);
  if (heading) {
    emit('hierarchy', 'hierarchy-head', 'Observed headline point size', 'headingPointSizePt', heading.value, 'pt', heading.sources);
  }
  return rules;
}
