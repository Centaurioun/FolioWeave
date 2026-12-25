import { SCHEMA_VERSION } from '../../contracts/src/common.ts';
import type { ProvenanceRichLayoutArchetype, SynthesizedDesignRule } from '../../contracts/src/design-dna.ts';
import type { IdmlInspectionReport } from '../../contracts/src/idml.ts';
import {
  DETERMINISTIC_EXTRACTION_TIMESTAMP,
  canonicalDesignDnaJson,
  canonicalizeDesignDnaValue,
  computeDesignDnaSha256,
} from './canonical.ts';
import { extractPublicationLayoutFeatures } from './extractor/index.ts';
import { type ExtractedPublicationFeatures } from './extractor/types.ts';
import { deriveLayoutArchetypes } from './archetypes/derivation.ts';
import { synthesizeDesignRules } from './archetypes/rules.ts';
import {
  type DesignDnaCorpusEntry,
  type DesignDnaCorpusTargetUsage,
  assertAdmittedDesignDnaCorpusSource,
} from './corpus/admission.ts';
import { assertNoCrossEraContamination } from './eras/barrier.ts';

export {
  DETERMINISTIC_EXTRACTION_TIMESTAMP,
  canonicalizeDesignDnaValue,
  canonicalDesignDnaJson,
  computeDesignDnaSha256,
};

export interface DeterministicGrammarExtractionOptions {
  designEraId: string;
  corpusEntry?: unknown;
  requireCorpusAdmission?: boolean;
  targetUsage?: DesignDnaCorpusTargetUsage;
  corpusOrigin?: 'synthetic' | 'real-held-out';
  extractedAt?: string;
}

export interface DeterministicDesignDnaGrammarSnapshot {
  schemaVersion: typeof SCHEMA_VERSION;
  designEraId: string;
  corpusOrigin: 'synthetic' | 'real-held-out';
  calibrationStatus: 'uncalibrated-synthetic' | 'uncalibrated-real-held-out';
  calibratedNativeMeasurement: false;
  features: ExtractedPublicationFeatures;
  archetypes: ProvenanceRichLayoutArchetype[];
  rules: SynthesizedDesignRule[];
  extractionSha256: string;
  admittedCorpusEntry: DesignDnaCorpusEntry | null;
}

/**
 * Deterministically extracts layout features, archetypes, and candidate rules
 * from an inspected IDML report, producing an identical SHA-256 across repeated runs.
 */
export function extractDeterministicDesignDnaGrammar(
  report: IdmlInspectionReport,
  options: DeterministicGrammarExtractionOptions
): DeterministicDesignDnaGrammarSnapshot {
  if (!options.designEraId || options.designEraId.trim().length === 0) {
    throw new Error('CROSS_ERA_CONTAMINATION_PREVENTED: designEraId is required.');
  }

  let admittedCorpusEntry: DesignDnaCorpusEntry | null = null;
  if (options.requireCorpusAdmission && options.corpusEntry === undefined) {
    throw new Error(
      'CORPUS_ADMISSION_DENIED [MISSING_CORPUS_ENTRY]: corpusEntry is required when requireCorpusAdmission=true.'
    );
  }

  if (options.corpusEntry !== undefined) {
    const admission = assertAdmittedDesignDnaCorpusSource(options.corpusEntry, {
      targetEraId: options.designEraId,
      actualSourceSha256: report.sha256,
      targetUsage: options.targetUsage,
    });
    admittedCorpusEntry = admission.entry;
  }

  const corpusOrigin: 'synthetic' | 'real-held-out' =
    admittedCorpusEntry !== null
      ? admittedCorpusEntry.corpusKind === 'synthetic-fixture'
        ? 'synthetic'
        : 'real-held-out'
      : options.corpusOrigin ?? (report.isSampleData ? 'synthetic' : 'real-held-out');

  if (
    options.corpusOrigin !== undefined &&
    admittedCorpusEntry !== null &&
    ((options.corpusOrigin === 'synthetic' && admittedCorpusEntry.corpusKind !== 'synthetic-fixture') ||
      (options.corpusOrigin === 'real-held-out' && admittedCorpusEntry.corpusKind === 'synthetic-fixture'))
  ) {
    throw new Error(
      `PRIVATE_CORPUS_SYNTHETIC_LEAKAGE: Declared corpusOrigin "${options.corpusOrigin}" contradicts admitted corpusKind "${admittedCorpusEntry.corpusKind}".`
    );
  }

  const extractedAt = options.extractedAt ?? DETERMINISTIC_EXTRACTION_TIMESTAMP;
  const features = extractPublicationLayoutFeatures(report);
  const archetypes = deriveLayoutArchetypes(features, options.designEraId, { extractedAt }).sort(
    (a, b) => a.archetypeId.localeCompare(b.archetypeId)
  );
  const rules = synthesizeDesignRules(
    [features],
    { eraId: options.designEraId, contributingIssueHashes: [features.sha256] },
    { extractedAt }
  ).sort((a, b) => a.ruleId.localeCompare(b.ruleId));

  assertNoCrossEraContamination(options.designEraId, archetypes);
  assertNoCrossEraContamination(options.designEraId, rules);

  const calibrationStatus =
    corpusOrigin === 'synthetic' ? 'uncalibrated-synthetic' : 'uncalibrated-real-held-out';

  const extractionSha256 = computeDesignDnaSha256({
    schemaVersion: SCHEMA_VERSION,
    designEraId: options.designEraId,
    corpusOrigin,
    calibrationStatus,
    calibratedNativeMeasurement: false,
    features,
    archetypes,
    rules,
  });

  return {
    schemaVersion: SCHEMA_VERSION,
    designEraId: options.designEraId,
    corpusOrigin,
    calibrationStatus,
    calibratedNativeMeasurement: false,
    features,
    archetypes,
    rules,
    extractionSha256,
    admittedCorpusEntry,
  };
}
