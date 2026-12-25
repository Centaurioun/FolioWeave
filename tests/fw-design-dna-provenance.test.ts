import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import { IssueCompositionRoleStyleMappingSchema } from '../packages/contracts/src/composition.ts';
import {
  ArchetypeLibrarySchema,
  DesignEraSchema,
  LayoutProvenanceSchema,
  type ProvenanceRichLayoutArchetype,
  type SynthesizedDesignRule,
} from '../packages/contracts/src/design-dna.ts';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import {
  LiveDesignDnaAdapter,
  isVerifiedRealProvenance,
} from '../packages/issue-planner/src/design-dna-adapter.ts';
import {
  ArchetypeLibraryStore,
  type DesignDnaCorpusEntry,
  DesignDnaCorpusEntrySchema,
  admitDesignDnaCorpusManifest,
  admitDesignDnaCorpusSource,
  assertNoCrossEraContamination,
  assertNoPrivateCorpusLeakageToSyntheticOutput,
  buildDesignDnaConstraintBundle,
  calculateStyleDrift,
  computeDesignDnaSha256,
  deriveLayoutArchetypes,
  extractDeterministicDesignDnaGrammar,
  extractPublicationLayoutFeatures,
  filterByDesignEraStrict,
  parseDesignDnaConstraintBundle,
  partitionDesignEras,
  queryEraScopedRecords,
  rankArchetypesForContent,
  synthesizeDesignRules,
  toOfflinePlanningArchetype,
  toOfflinePlanningLibrary,
  validateDesignDnaConstraintBundle,
} from '../packages/design-dna/src/index.ts';

const SHA_SYNTH = 'a'.repeat(64);
const SHA_REAL_1 = 'b'.repeat(64);
const SHA_REAL_2 = 'c'.repeat(64);
const SHA_RECEIPT = 'd'.repeat(64);
const ISO_VERIFIED = '2026-12-23T12:00:00.000Z';

function makeSyntheticCorpusEntry(
  overrides: Partial<DesignDnaCorpusEntry> = {}
): DesignDnaCorpusEntry {
  return {
    schemaVersion: SCHEMA_VERSION,
    entryId: 'corpus-synth-01',
    issueId: 'issue-synth-01',
    publicationName: 'FolioWeave Synthetic',
    fileName: 'minimal-valid.idml',
    sourceSha256: SHA_SYNTH,
    corpusKind: 'synthetic-fixture',
    originPathKind: 'tracked-synthetic-fixture',
    chronologyOrder: 1,
    designEraId: 'era-synth-2026',
    eraVerificationStatus: 'verified',
    eraTagEvidence: 'Synthetic fixture era assignment',
    reviewLifecycleStatus: 'sample',
    rights: {
      licenseStatus: 'synthetic-redistributable',
      licenseRef: 'MIT-FIXTURE-SYNTHETIC',
      rightsHolder: 'FolioWeave Synthetic Fixtures',
      consentEvidence: 'Repository-authored redistributable synthetic IDML fixture',
      redistributable: true,
      allowSyntheticDerivedOutput: true,
      verifiedAt: ISO_VERIFIED,
    },
    ...overrides,
  };
}

function makePrivateCorpusEntry(
  overrides: Partial<DesignDnaCorpusEntry> = {}
): DesignDnaCorpusEntry {
  return {
    schemaVersion: SCHEMA_VERSION,
    entryId: 'corpus-priv-01',
    issueId: 'issue-priv-87',
    publicationName: 'Private Magazine',
    fileName: 'private-issue-87.idml',
    sourceSha256: SHA_REAL_1,
    corpusKind: 'private-local-corpus',
    originPathKind: 'gitignored-local-private',
    chronologyOrder: 87,
    designEraId: 'era-real-2024',
    eraVerificationStatus: 'verified',
    eraTagEvidence: 'Reviewed colophon & issue 87 masthead verification',
    reviewLifecycleStatus: 'approved',
    rights: {
      licenseStatus: 'private-local-only',
      licenseRef: 'LOCAL-PRIVATE-NON-REDISTRIBUTABLE',
      rightsHolder: 'Private Publisher',
      consentEvidence: 'Local editorial archive permission (non-redistributable)',
      redistributable: false,
      allowSyntheticDerivedOutput: false,
      verifiedAt: ISO_VERIFIED,
    },
    ...overrides,
  };
}

function makeLicensedArchiveEntry(
  overrides: Partial<DesignDnaCorpusEntry> = {}
): DesignDnaCorpusEntry {
  return {
    schemaVersion: SCHEMA_VERSION,
    entryId: 'corpus-licensed-01',
    issueId: 'issue-licensed-42',
    publicationName: 'Licensed Review',
    fileName: 'licensed-42.idml',
    sourceSha256: SHA_REAL_2,
    corpusKind: 'licensed-publication-archive',
    originPathKind: 'external-authorized-archive',
    chronologyOrder: 42,
    designEraId: 'era-real-2024',
    eraVerificationStatus: 'verified',
    eraTagEvidence: 'Editorial archive ledger v1',
    reviewLifecycleStatus: 'approved',
    rights: {
      licenseStatus: 'cleared',
      licenseRef: 'PUB-ARCHIVE-CONSENT-2026-42',
      rightsHolder: 'Licensed Review Editorial Board',
      consentEvidence: 'Signed publisher archive consent #2026-42',
      redistributable: false,
      allowSyntheticDerivedOutput: false,
      verifiedAt: ISO_VERIFIED,
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. FW-3.1.1 & FW-3.1.2: Corpus Provenance, Rights & Era Admission
// ---------------------------------------------------------------------------

test('FW-3.1.1/3.1.2 positive: admits synthetic fixtures, licensed archives, and local private corpus within proper usage boundaries', () => {
  const synth = makeSyntheticCorpusEntry();
  DesignDnaCorpusEntrySchema.parse(synth);

  const synthLocal = admitDesignDnaCorpusSource(synth, {
    targetUsage: 'local-analysis',
    targetEraId: 'era-synth-2026',
    actualSourceSha256: SHA_SYNTH,
  });
  assert.equal(synthLocal.admitted, true);
  if (synthLocal.admitted) {
    assert.equal(synthLocal.calibrationStatus, 'uncalibrated-synthetic');
    assert.equal(synthLocal.redistributable, true);
    assert.equal(synthLocal.offlineProvenanceVerified, false);
  }

  const synthForOutput = admitDesignDnaCorpusSource(synth, { targetUsage: 'synthetic-output' });
  assert.equal(synthForOutput.admitted, true);

  const synthForTracked = admitDesignDnaCorpusSource(synth, { targetUsage: 'tracked-fixture' });
  assert.equal(synthForTracked.admitted, true);

  const licensed = makeLicensedArchiveEntry();
  const licensedLocal = admitDesignDnaCorpusSource(licensed, {
    targetUsage: 'local-analysis',
    targetEraId: 'era-real-2024',
  });
  assert.equal(licensedLocal.admitted, true);
  if (licensedLocal.admitted) {
    assert.equal(licensedLocal.calibrationStatus, 'uncalibrated-real-held-out');
    assert.equal(licensedLocal.redistributable, false);
    assert.equal(licensedLocal.offlineProvenanceVerified, false);
  }

  const priv = makePrivateCorpusEntry();
  const privLocal = admitDesignDnaCorpusSource(priv, {
    targetUsage: 'local-analysis',
    targetEraId: 'era-real-2024',
  });
  assert.equal(privLocal.admitted, true);
  if (privLocal.admitted) {
    assert.equal(privLocal.calibrationStatus, 'uncalibrated-real-held-out');
    assert.equal(privLocal.redistributable, false);
  }

  // Offline trust boundary remains fail-closed per C:FW-0.4.2>FW-3.1.1
  assert.equal(
    isVerifiedRealProvenance({
      issueId: priv.issueId,
      sourceSha256: priv.sourceSha256,
      reviewLifecycleStatus: priv.reviewLifecycleStatus,
    }),
    false
  );
});

test('FW-3.1.1/3.1.2 negative: fails closed on missing/invalid SHA-256, missing/restricted rights, unverified era, and private-corpus leakage', () => {
  // Missing sourceSha256
  const { sourceSha256: _missingSha, ...withoutSha } = makeSyntheticCorpusEntry();
  const resMissingSha = admitDesignDnaCorpusSource(withoutSha);
  assert.equal(resMissingSha.admitted, false);
  assert.ok(resMissingSha.reasons.includes('MISSING_OR_INVALID_SOURCE_SHA256'));

  // Malformed sourceSha256 & mismatch with actual buffer sha256
  const resBadSha = admitDesignDnaCorpusSource(makeSyntheticCorpusEntry({ sourceSha256: 'deadbeef' }));
  assert.equal(resBadSha.admitted, false);
  assert.ok(resBadSha.reasons.includes('MISSING_OR_INVALID_SOURCE_SHA256'));

  const resMismatchSha = admitDesignDnaCorpusSource(makeSyntheticCorpusEntry(), {
    actualSourceSha256: SHA_REAL_1,
  });
  assert.equal(resMismatchSha.admitted, false);
  assert.ok(resMismatchSha.reasons.includes('SOURCE_SHA256_MISMATCH'));

  // Missing rights object & missing rightsHolder/consentEvidence
  const { rights: _missingRights, ...withoutRights } = makeSyntheticCorpusEntry();
  const resMissingRights = admitDesignDnaCorpusSource(withoutRights);
  assert.equal(resMissingRights.admitted, false);
  assert.ok(resMissingRights.reasons.includes('MISSING_OR_UNVERIFIED_RIGHTS'));

  const resUnknownLicense = admitDesignDnaCorpusSource(
    makeLicensedArchiveEntry({
      rights: { ...makeLicensedArchiveEntry().rights, licenseStatus: 'unknown' },
    })
  );
  assert.equal(resUnknownLicense.admitted, false);
  assert.ok(resUnknownLicense.reasons.includes('RESTRICTED_OR_UNKNOWN_LICENSE'));

  const resRestrictedLicense = admitDesignDnaCorpusSource(
    makeLicensedArchiveEntry({
      rights: { ...makeLicensedArchiveEntry().rights, licenseStatus: 'restricted' },
    })
  );
  assert.equal(resRestrictedLicense.admitted, false);
  assert.ok(resRestrictedLicense.reasons.includes('RESTRICTED_OR_UNKNOWN_LICENSE'));

  // Unverified era tag or missing eraTagEvidence on real corpus
  for (const status of ['unverified', 'proposed', 'rejected'] as const) {
    const resEra = admitDesignDnaCorpusSource(
      makeSyntheticCorpusEntry({ eraVerificationStatus: status })
    );
    assert.equal(resEra.admitted, false);
    assert.ok(resEra.reasons.includes('UNVERIFIED_ERA_TAG'));
  }

  const resRealNoEvidence = admitDesignDnaCorpusSource(
    makePrivateCorpusEntry({ eraTagEvidence: undefined })
  );
  assert.equal(resRealNoEvidence.admitted, false);
  assert.ok(resRealNoEvidence.reasons.includes('UNVERIFIED_ERA_TAG'));

  // Rejected provenance
  const resRejectedProv = admitDesignDnaCorpusSource(
    makeLicensedArchiveEntry({ reviewLifecycleStatus: 'rejected' })
  );
  assert.equal(resRejectedProv.admitted, false);
  assert.ok(resRejectedProv.reasons.includes('PROVENANCE_REJECTED'));

  // Cross-era mismatch & unknown era registry
  const resWrongEra = admitDesignDnaCorpusSource(makeSyntheticCorpusEntry(), {
    targetEraId: 'era-other',
  });
  assert.equal(resWrongEra.admitted, false);
  assert.ok(resWrongEra.reasons.includes('CROSS_ERA_CONTAMINATION_PREVENTED'));

  const resUnknownRegistryEra = admitDesignDnaCorpusSource(makeSyntheticCorpusEntry(), {
    knownEraIds: ['era-real-2024'],
  });
  assert.equal(resUnknownRegistryEra.admitted, false);
  assert.ok(resUnknownRegistryEra.reasons.includes('UNKNOWN_DESIGN_ERA'));

  // Private-corpus & non-redistributable leakage into synthetic outputs
  const priv = makePrivateCorpusEntry();
  const privIntoSynth = admitDesignDnaCorpusSource(priv, { targetUsage: 'synthetic-output' });
  assert.equal(privIntoSynth.admitted, false);
  assert.ok(privIntoSynth.reasons.includes('PRIVATE_CORPUS_SYNTHETIC_LEAKAGE'));

  const licensedNonRedistIntoSynth = admitDesignDnaCorpusSource(makeLicensedArchiveEntry(), {
    targetUsage: 'synthetic-output',
  });
  assert.equal(licensedNonRedistIntoSynth.admitted, false);
  assert.ok(licensedNonRedistIntoSynth.reasons.includes('PRIVATE_CORPUS_SYNTHETIC_LEAKAGE'));

  // Deceptive private source claiming redistributable=true or synthetic-fixture
  const deceptivePrivate = admitDesignDnaCorpusSource(
    makePrivateCorpusEntry({
      rights: {
        ...priv.rights,
        redistributable: true,
        allowSyntheticDerivedOutput: true,
      },
    })
  );
  assert.equal(deceptivePrivate.admitted, false);
  assert.ok(deceptivePrivate.reasons.includes('PRIVATE_CORPUS_SYNTHETIC_LEAKAGE'));

  const fakeSynthFromPrivatePath = admitDesignDnaCorpusSource(
    makeSyntheticCorpusEntry({ originPathKind: 'gitignored-local-private' })
  );
  assert.equal(fakeSynthFromPrivatePath.admitted, false);
  assert.ok(fakeSynthFromPrivatePath.reasons.includes('PRIVATE_CORPUS_SYNTHETIC_LEAKAGE'));

  // Runtime synthetic leakage guard catches private hash references
  assert.throws(
    () =>
      assertNoPrivateCorpusLeakageToSyntheticOutput([makeSyntheticCorpusEntry()], {
        privateCorpusRegistry: [priv],
        referencedSourceHashes: [priv.sourceSha256],
      }),
    /PRIVATE_CORPUS_SYNTHETIC_LEAKAGE_PREVENTED/
  );

  // Runtime synthetic leakage guard checks admittedEntries even when referencedSourceHashes is omitted
  assert.throws(
    () =>
      assertNoPrivateCorpusLeakageToSyntheticOutput(
        [makeSyntheticCorpusEntry({ sourceSha256: priv.sourceSha256 })],
        {
          privateCorpusRegistry: [priv],
        }
      ),
    /PRIVATE_CORPUS_SYNTHETIC_LEAKAGE_PREVENTED/
  );

  // Manifest rejects duplicate chronology order in the same publication
  const manifestRes = admitDesignDnaCorpusManifest(
    [
      makeSyntheticCorpusEntry({ entryId: 'e1', chronologyOrder: 5 }),
      makeSyntheticCorpusEntry({ entryId: 'e2', issueId: 'issue-synth-02', chronologyOrder: 5 }),
    ],
    { requireUniqueChronology: true }
  );
  assert.equal(manifestRes.allAdmitted, false);
  assert.ok(manifestRes.rejectedEntries[0].reasons.includes('DUPLICATE_CHRONOLOGY_ORDER'));
});

// ---------------------------------------------------------------------------
// 2. FW-3.2.1: Deterministic Grammar Extraction & Reproducibility
// ---------------------------------------------------------------------------

test('FW-3.2.1: repeated extractions on identical synthetic IDML spreads yield identical SHA-256 digests', async () => {
  const idmlA1 = await buildSyntheticIdmlBuffer('minimal-valid');
  const idmlA2 = await buildSyntheticIdmlBuffer('minimal-valid');
  const reportA1 = await inspectIdmlBuffer(idmlA1, {
    fileId: 'synth-min-1',
    fileName: 'minimal-valid.idml',
    isSampleData: true,
  });
  await delay(5);
  const reportA2 = await inspectIdmlBuffer(idmlA2, {
    fileId: 'synth-min-1',
    fileName: 'minimal-valid.idml',
    isSampleData: true,
  });

  // Even though inspectIdmlBuffer sets distinct inspectedAt wall-clock times,
  // Design DNA extraction and grammar snapshot hashes must be byte-for-byte identical.
  assert.equal(reportA1.sha256, reportA2.sha256);
  const corpusEntry = makeSyntheticCorpusEntry({
    issueId: 'synth-min-1',
    sourceSha256: reportA1.sha256,
  });

  const snap1 = extractDeterministicDesignDnaGrammar(reportA1, {
    designEraId: 'era-synth-2026',
    corpusEntry,
    requireCorpusAdmission: true,
    targetUsage: 'synthetic-output',
  });
  await delay(5);
  const snap2 = extractDeterministicDesignDnaGrammar(reportA2, {
    designEraId: 'era-synth-2026',
    corpusEntry,
    requireCorpusAdmission: true,
    targetUsage: 'synthetic-output',
  });

  assert.equal(snap1.extractionSha256, snap2.extractionSha256);
  assert.equal(snap1.calibrationStatus, 'uncalibrated-synthetic');
  assert.equal(snap1.calibratedNativeMeasurement, false);
  assert.equal(
    computeDesignDnaSha256(snap1.features),
    computeDesignDnaSha256(snap2.features)
  );
  assert.equal(
    computeDesignDnaSha256(snap1.archetypes),
    computeDesignDnaSha256(snap2.archetypes)
  );
  assert.equal(
    computeDesignDnaSha256(snap1.rules),
    computeDesignDnaSha256(snap2.rules)
  );

  // Orphan story guard (uc29) stays deterministically excluded
  const orphanBuf = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const orphanReport1 = await inspectIdmlBuffer(orphanBuf, {
    fileId: 'synth-orphan',
    fileName: 'two-stories-with-orphan.idml',
    isSampleData: true,
  });
  const orphanReport2 = await inspectIdmlBuffer(orphanBuf, {
    fileId: 'synth-orphan',
    fileName: 'two-stories-with-orphan.idml',
    isSampleData: true,
  });
  const orphanEntry = makeSyntheticCorpusEntry({
    entryId: 'corpus-orphan',
    issueId: 'synth-orphan',
    fileName: 'two-stories-with-orphan.idml',
    sourceSha256: orphanReport1.sha256,
  });
  const orphanSnap1 = extractDeterministicDesignDnaGrammar(orphanReport1, {
    designEraId: 'era-synth-2026',
    corpusEntry: orphanEntry,
    requireCorpusAdmission: true,
  });
  const orphanSnap2 = extractDeterministicDesignDnaGrammar(orphanReport2, {
    designEraId: 'era-synth-2026',
    corpusEntry: orphanEntry,
    requireCorpusAdmission: true,
  });
  assert.equal(orphanSnap1.extractionSha256, orphanSnap2.extractionSha256);
  assert.ok(
    orphanSnap1.features.spreads.every((s) => s.threads.every((t) => t.storyId !== 'uc29'))
  );

  // ArchetypeLibraryStore.toJSON() is deterministic regardless of registration order
  const store1 = new ArchetypeLibraryStore('lib-det', 'Synthetic Pub');
  const store2 = new ArchetypeLibraryStore('lib-det', 'Synthetic Pub');
  const arches = deriveLayoutArchetypes(snap1.features, 'era-synth-2026');
  const rules = synthesizeDesignRules([snap1.features], {
    eraId: 'era-synth-2026',
    contributingIssueHashes: [snap1.features.sha256],
  });
  for (const a of arches) store1.registerArchetype(a);
  for (const r of rules) store1.registerRule(r);
  for (const a of [...arches].reverse()) store2.registerArchetype(a);
  for (const r of [...rules].reverse()) store2.registerRule(r);

  assert.equal(
    computeDesignDnaSha256(store1.toJSON()),
    computeDesignDnaSha256(store2.toJSON())
  );
  ArchetypeLibrarySchema.parse(store1.toJSON());

  // Fail closed when requireCorpusAdmission=true without corpusEntry or with private corpus on synthetic-output
  assert.throws(
    () =>
      extractDeterministicDesignDnaGrammar(reportA1, {
        designEraId: 'era-synth-2026',
        requireCorpusAdmission: true,
      }),
    /CORPUS_ADMISSION_DENIED/
  );
  assert.throws(
    () =>
      extractDeterministicDesignDnaGrammar(reportA1, {
        designEraId: 'era-synth-2026',
        corpusEntry: makePrivateCorpusEntry({
          designEraId: 'era-synth-2026',
          sourceSha256: reportA1.sha256,
        }),
        targetUsage: 'synthetic-output',
      }),
    /PRIVATE_CORPUS_SYNTHETIC_LEAKAGE/
  );

  // StyleDriftReport is deterministic across repeated calls
  const pub1 = {
    ...snap1.features,
    aggregateBaselineGeometry: {
      trimWidthMm: 210,
      trimHeightMm: 297,
      defaultColumns: 2,
      defaultMarginsMm: { top: 12, bottom: 12, inside: 14, outside: 12 },
    },
    aggregateBaselineTypography: {
      primaryBodyFontFamily: 'Serif',
      primaryBodySizePt: 10,
      primaryLeadingPt: 14,
      primaryHeadlineFontFamily: 'Sans',
    },
  };
  const pub2 = {
    ...pub1,
    issueId: 'synth-min-2',
    sha256: SHA_REAL_1,
    aggregateBaselineGeometry: {
      ...pub1.aggregateBaselineGeometry,
      trimWidthMm: 195,
      defaultColumns: 3,
    },
  };
  const [eraA, eraB] = partitionDesignEras([pub1, pub2], 'Synthetic Pub', {
    'synth-min-1': 1,
    'synth-min-2': 2,
  });
  DesignEraSchema.parse(eraA);
  DesignEraSchema.parse(eraB);
  const drift1 = calculateStyleDrift(eraA, eraB);
  await delay(5);
  const drift2 = calculateStyleDrift(eraA, eraB);
  assert.equal(computeDesignDnaSha256(drift1), computeDesignDnaSha256(drift2));
});

// ---------------------------------------------------------------------------
// 3. FW-3.2.1: Strict Zero Cross-Era Leakage
// ---------------------------------------------------------------------------

test('FW-3.2.1: zero cross-era leakage across barrier, store, and retrieval engine', async () => {
  const buf = await buildSyntheticIdmlBuffer('minimal-valid');
  const report = await inspectIdmlBuffer(buf, {
    fileId: 'issue-era-test',
    fileName: 'minimal-valid.idml',
    isSampleData: true,
  });
  const features = extractPublicationLayoutFeatures(report);
  const [baseArch] = deriveLayoutArchetypes(features, 'era-2024');
  assert.ok(baseArch);

  const approvedEra2024: ProvenanceRichLayoutArchetype = {
    ...baseArch,
    archetypeId: 'arch-era-2024-only',
    designEraId: 'era-2024',
    status: 'approved',
    provenance: {
      ...baseArch.provenance,
      measurementConfidence: 0.85,
      reviewLifecycleStatus: 'approved',
    },
    hardConstraints: { ...baseArch.hardConstraints, minWords: 100, maxWords: 2000 },
    softConstraints: { ...baseArch.softConstraints, optimalWords: 500 },
  };
  const approvedEra2024V2: ProvenanceRichLayoutArchetype = {
    ...approvedEra2024,
    archetypeId: 'arch-era-2024-v2-only',
    designEraId: 'era-2024-v2',
  };
  const approvedEra2026: ProvenanceRichLayoutArchetype = {
    ...approvedEra2024,
    archetypeId: 'arch-era-2026-only',
    designEraId: 'era-2026',
  };

  // Strict exact-match filter: 'era-2024' must never match 'era-2024-v2' or 'era-2026'
  const filtered2024 = filterByDesignEraStrict('era-2024', [
    approvedEra2024,
    approvedEra2024V2,
    approvedEra2026,
  ]);
  assert.deepEqual(
    filtered2024.map((a) => a.archetypeId),
    ['arch-era-2024-only']
  );

  // Empty/whitespace era IDs fail closed
  assert.deepEqual(filterByDesignEraStrict('', [approvedEra2024]), []);
  assert.deepEqual(filterByDesignEraStrict('   ', [approvedEra2024]), []);
  assert.throws(
    () => queryEraScopedRecords('', [approvedEra2024], { rejectCrossEraInput: true }),
    /CROSS_ERA_CONTAMINATION_PREVENTED/
  );
  assert.throws(
    () =>
      queryEraScopedRecords('era-2024', [approvedEra2024, approvedEra2026], {
        rejectCrossEraInput: true,
      }),
    /CROSS_ERA_CONTAMINATION_PREVENTED/
  );

  // Rules are also guarded by assertNoCrossEraContamination
  const rule2024: SynthesizedDesignRule = {
    ruleId: 'rule-2024',
    designEraId: 'era-2024',
    category: 'typography',
    title: 'Body Leading',
    rationale: 'Era 2024 baseline',
    enforcement: 'soft',
    predicate: { metricName: 'bodyLeadingPt', operator: 'equals', expectedValue: 14, unit: 'pt' },
    provenance: approvedEra2024.provenance,
    supportCount: 1,
    confidenceAvailability: 'uncalibrated',
    status: 'inferred-candidate',
  };
  const rule2026: SynthesizedDesignRule = {
    ...rule2024,
    ruleId: 'rule-2026',
    designEraId: 'era-2026',
  };
  assert.doesNotThrow(() => assertNoCrossEraContamination('era-2024', rule2024));
  assert.throws(
    () => assertNoCrossEraContamination('era-2024', [rule2024, rule2026]),
    /CROSS_ERA_CONTAMINATION_PREVENTED/
  );

  // Store & retrieval yield 0 cross-era leakage
  const store = new ArchetypeLibraryStore('lib-era-isolation');
  store.registerArchetype(approvedEra2024);
  store.registerArchetype(approvedEra2024V2);
  store.registerArchetype(approvedEra2026);
  store.registerRule(rule2024);
  store.registerRule(rule2026);

  assert.deepEqual(
    store.getArchetypesForEra('era-2024').map((a) => a.designEraId),
    ['era-2024']
  );
  assert.deepEqual(
    store.getArchetypesForRole(approvedEra2024.contentRole, 'era-2024-v2').map((a) => a.designEraId),
    ['era-2024-v2']
  );
  assert.deepEqual(
    store.getRulesForEra('era-2026').map((r) => r.ruleId),
    ['rule-2026']
  );

  const retrieval = rankArchetypesForContent(
    {
      schemaVersion: SCHEMA_VERSION,
      requestId: 'req-era-2024',
      targetDesignEraId: 'era-2024',
      editorialContentRole: approvedEra2024.contentRole,
      manuscriptMetrics: {
        wordCount: 500,
        characterCount: 3000,
        paragraphCount: 5,
        imageCount: approvedEra2024.hardConstraints.minImages,
        tableCount: 0,
        footnoteCount: 0,
        hasSubtitle: false,
        hasByline: false,
        pullquoteCount: 0,
      },
      editorialPreferences: {
        targetPageBudget: approvedEra2024.pageCount,
        allowPageBudgetFlexibility: false,
        minimumConfidenceThreshold: 0.4,
      },
    },
    store
  );
  assert.equal(retrieval.status, 'matched');
  if (retrieval.status === 'matched') {
    assert.deepEqual(
      retrieval.candidates.map((c) => c.archetypeId),
      ['arch-era-2024-only']
    );
  }

  // No-match in an isolated era must NEVER leak disqualified candidates from other eras
  const noMatch = rankArchetypesForContent(
    {
      schemaVersion: SCHEMA_VERSION,
      requestId: 'req-era-missing',
      targetDesignEraId: 'era-empty',
      editorialContentRole: approvedEra2024.contentRole,
      manuscriptMetrics: {
        wordCount: 500,
        characterCount: 3000,
        paragraphCount: 5,
        imageCount: 0,
        tableCount: 0,
        footnoteCount: 0,
        hasSubtitle: false,
        hasByline: false,
        pullquoteCount: 0,
      },
      editorialPreferences: {
        targetPageBudget: 2,
        allowPageBudgetFlexibility: false,
        minimumConfidenceThreshold: 0.4,
      },
    },
    store
  );
  assert.equal(noMatch.status, 'no-match');
  if (noMatch.status === 'no-match') {
    assert.equal(noMatch.closestDisqualifiedCandidates.length, 0);
  }
});

// ---------------------------------------------------------------------------
// 4. FW-3.3.1: DesignDnaConstraintBundle & C:FW-0.4.2>FW-3.3.1 Compatibility
// ---------------------------------------------------------------------------

test('FW-3.3.1: DesignDnaConstraintBundle validates calibration labeling, tamper checks, and LiveDesignDnaAdapter compatibility', async () => {
  const buf = await buildSyntheticIdmlBuffer('minimal-valid');
  const report = await inspectIdmlBuffer(buf, {
    fileId: 'issue-bundle-01',
    fileName: 'minimal-valid.idml',
    isSampleData: true,
  });
  const synthEntry = makeSyntheticCorpusEntry({
    issueId: 'issue-bundle-01',
    sourceSha256: report.sha256,
    designEraId: 'era-synth-2026',
  });
  const snap = extractDeterministicDesignDnaGrammar(report, {
    designEraId: 'era-synth-2026',
    corpusEntry: synthEntry,
    requireCorpusAdmission: true,
    targetUsage: 'synthetic-output',
  });

  const synthBundle = buildDesignDnaConstraintBundle({
    bundleId: 'bundle-synth-01',
    designEraId: 'era-synth-2026',
    publicationName: 'FolioWeave Synthetic',
    corpusOrigin: 'synthetic',
    archetypes: snap.archetypes,
    rules: snap.rules,
    roleStyleMappings: [
      IssueCompositionRoleStyleMappingSchema.parse({
        role: 'body',
        paragraphStyleId: 'ParagraphStyle/Body',
      }),
    ],
    corpusEntries: [synthEntry],
  });

  assert.equal(synthBundle.schemaVersion, '1.0.0');
  assert.equal(synthBundle.calibrationStatus, 'uncalibrated-synthetic');
  assert.equal(synthBundle.calibratedNativeMeasurement, false);
  assert.equal(validateDesignDnaConstraintBundle(synthBundle).valid, true);

  // Project to LiveDesignDnaAdapter (C:FW-0.4.2>FW-3.3.1 consumer)
  const planningLib = toOfflinePlanningLibrary(synthBundle);
  const adapter = new LiveDesignDnaAdapter(planningLib);
  assert.equal(adapter.isAvailable(), true);
  assert.doesNotThrow(() =>
    adapter.assertEraCompatibility('era-synth-2026', [synthBundle.archetypes[0].archetypeId])
  );
  assert.throws(
    () =>
      adapter.assertEraCompatibility('era-other', [synthBundle.archetypes[0].archetypeId]),
    /CROSS_ERA_CONTAMINATION_PREVENTED/
  );
  assert.throws(
    () =>
      adapter.retrieveArchetypes(
        'era-synth-2026',
        'essay',
        {
          wordCount: 500,
          characterCount: 3000,
          paragraphCount: 4,
          imageCount: 0,
          tableCount: 0,
          footnoteCount: 0,
          hasSubtitle: false,
          hasByline: false,
          pullquoteCount: 0,
          referenceCount: 0,
        },
        { treatInferredConfidenceAsCalibrated: true }
      ),
    /UNCALIBRATED_DESIGN_DNA_CONFIDENCE_REJECTED/
  );

  // Real held-out uncalibrated & calibrated bundles
  const realEntry = makeLicensedArchiveEntry({
    issueId: 'issue-real-42',
    designEraId: 'era-real-2024',
    sourceSha256: report.sha256,
  });
  const realSnap = extractDeterministicDesignDnaGrammar(report, {
    designEraId: 'era-real-2024',
    corpusEntry: realEntry,
    requireCorpusAdmission: true,
    targetUsage: 'local-analysis',
  });
  assert.equal(realSnap.calibrationStatus, 'uncalibrated-real-held-out');

  const uncalibratedRealBundle = buildDesignDnaConstraintBundle({
    bundleId: 'bundle-real-uncal',
    designEraId: 'era-real-2024',
    publicationName: 'Licensed Review',
    corpusOrigin: 'real-held-out',
    calibrationStatus: 'uncalibrated-real-held-out',
    archetypes: realSnap.archetypes,
    rules: realSnap.rules,
    corpusEntries: [realEntry],
  });
  assert.equal(uncalibratedRealBundle.calibrationStatus, 'uncalibrated-real-held-out');

  const calibratedRealBundle = buildDesignDnaConstraintBundle({
    bundleId: 'bundle-real-cal',
    designEraId: 'era-real-2024',
    publicationName: 'Licensed Review',
    corpusOrigin: 'real-held-out',
    calibrationStatus: 'calibrated-real-held-out',
    heldOutCalibrationEvidence: {
      heldOutIssueCount: 12,
      calibrationReceiptSha256: SHA_RECEIPT,
      calibratedAt: ISO_VERIFIED,
    },
    archetypes: realSnap.archetypes,
    rules: realSnap.rules,
    corpusEntries: [realEntry],
  });
  assert.equal(calibratedRealBundle.calibrationStatus, 'calibrated-real-held-out');
  assert.equal(calibratedRealBundle.calibratedNativeMeasurement, false);

  // Negative cases on DesignDnaConstraintBundle
  // 1. Unsupported schemaVersion
  assert.equal(
    validateDesignDnaConstraintBundle({ ...synthBundle, schemaVersion: '2.0.0' }).valid,
    false
  );

  // 2. Synthetic bundle cannot claim real held-out calibration
  assert.throws(
    () =>
      buildDesignDnaConstraintBundle({
        bundleId: 'bad-synth-cal',
        designEraId: 'era-synth-2026',
        publicationName: 'FolioWeave Synthetic',
        corpusOrigin: 'synthetic',
        calibrationStatus: 'calibrated-real-held-out',
        heldOutCalibrationEvidence: {
          heldOutIssueCount: 5,
          calibrationReceiptSha256: SHA_RECEIPT,
          calibratedAt: ISO_VERIFIED,
        },
        archetypes: snap.archetypes,
        rules: snap.rules,
      }),
    /INVALID_DESIGN_DNA_CONSTRAINT_BUNDLE/
  );

  // 3. Real held-out bundle cannot claim uncalibrated-synthetic or omit evidence when calibrated
  assert.throws(
    () =>
      buildDesignDnaConstraintBundle({
        bundleId: 'bad-real-label',
        designEraId: 'era-real-2024',
        publicationName: 'Licensed Review',
        corpusOrigin: 'real-held-out',
        calibrationStatus: 'uncalibrated-synthetic',
        archetypes: realSnap.archetypes,
        rules: realSnap.rules,
      }),
    /INVALID_DESIGN_DNA_CONSTRAINT_BUNDLE/
  );
  assert.throws(
    () =>
      buildDesignDnaConstraintBundle({
        bundleId: 'bad-real-missing-evidence',
        designEraId: 'era-real-2024',
        publicationName: 'Licensed Review',
        corpusOrigin: 'real-held-out',
        calibrationStatus: 'calibrated-real-held-out',
        archetypes: realSnap.archetypes,
        rules: realSnap.rules,
      }),
    /INVALID_DESIGN_DNA_CONSTRAINT_BUNDLE/
  );

  // 4. Reject calibratedNativeMeasurement: true on bundle or archetype
  assert.equal(
    validateDesignDnaConstraintBundle({ ...synthBundle, calibratedNativeMeasurement: true }).valid,
    false
  );
  assert.equal(
    validateDesignDnaConstraintBundle({
      ...synthBundle,
      archetypes: [{ ...synthBundle.archetypes[0], calibratedNativeMeasurement: true }],
    }).valid,
    false
  );

  // 5. Tampering with bundle payload without updating contentSha256 fails closed
  assert.throws(
    () =>
      parseDesignDnaConstraintBundle({
        ...synthBundle,
        publicationName: 'Tampered Publication',
      }),
    /contentSha256 mismatch/
  );

  // 6. Cross-era item inside bundle fails closed
  const foreignArch = { ...realSnap.archetypes[0], designEraId: 'era-foreign' };
  assert.throws(
    () =>
      buildDesignDnaConstraintBundle({
        bundleId: 'bad-cross-era',
        designEraId: 'era-synth-2026',
        publicationName: 'FolioWeave Synthetic',
        corpusOrigin: 'synthetic',
        archetypes: [foreignArch],
        rules: snap.rules,
      }),
    /CROSS_ERA_CONTAMINATION_PREVENTED/
  );

  // 7. Contradictory rejected archetype status fails toOfflinePlanningArchetype & bundle validation
  const contradictoryArch = { ...snap.archetypes[0], status: 'rejected' as const };
  assert.equal(toOfflinePlanningArchetype(contradictoryArch), null);
  assert.throws(
    () =>
      buildDesignDnaConstraintBundle({
        bundleId: 'bad-rejected-arch',
        designEraId: 'era-synth-2026',
        publicationName: 'FolioWeave Synthetic',
        corpusOrigin: 'synthetic',
        archetypes: [contradictoryArch],
        rules: snap.rules,
      }),
    /contradictory rejected status/
  );

  // 8. Private corpus entry cannot back a synthetic DesignDnaConstraintBundle
  assert.throws(
    () =>
      buildDesignDnaConstraintBundle({
        bundleId: 'bad-private-leak',
        designEraId: 'era-real-2024',
        publicationName: 'Private Magazine',
        corpusOrigin: 'synthetic',
        archetypes: realSnap.archetypes,
        rules: realSnap.rules,
        corpusEntries: [makePrivateCorpusEntry({ sourceSha256: report.sha256 })],
      }),
    /PRIVATE_CORPUS_SYNTHETIC_LEAKAGE|CORPUS_ADMISSION_DENIED/
  );

  // 9. Provenance hash missing from sourceCorpusHashes fails closed
  const validShapeProv = LayoutProvenanceSchema.parse(synthBundle.archetypes[0].provenance);
  assert.equal(validShapeProv.sourceSha256, report.sha256);
  assert.equal(
    validateDesignDnaConstraintBundle({
      ...synthBundle,
      sourceCorpusHashes: ['f'.repeat(64)],
    }).valid,
    false
  );

  // 10. Invalid IssueCompositionRoleStyleMapping (neither paragraphStyleId nor characterStyleId) fails closed
  assert.equal(
    validateDesignDnaConstraintBundle({
      ...synthBundle,
      roleStyleMappings: [{ role: 'body' }],
    }).valid,
    false
  );

  // 11. When corpusEntries is provided, archetype, rule, and sourceCorpusHashes must match admitted entries
  assert.throws(
    () =>
      buildDesignDnaConstraintBundle({
        bundleId: 'bad-empty-corpus-entries',
        designEraId: 'era-synth-2026',
        publicationName: 'FolioWeave Synthetic',
        corpusOrigin: 'synthetic',
        archetypes: snap.archetypes,
        rules: snap.rules,
        corpusEntries: [],
      }),
    /CORPUS_ADMISSION_DENIED \[UNADMITTED_SOURCE_HASH\]/
  );
  assert.throws(
    () =>
      buildDesignDnaConstraintBundle({
        bundleId: 'bad-undeclared-corpus-hash',
        designEraId: 'era-synth-2026',
        publicationName: 'FolioWeave Synthetic',
        corpusOrigin: 'synthetic',
        archetypes: snap.archetypes,
        rules: snap.rules,
        corpusEntries: [synthEntry],
        sourceCorpusHashes: ['f'.repeat(64)],
      }),
    /CORPUS_ADMISSION_DENIED \[UNADMITTED_SOURCE_HASH\]/
  );
  const unadmittedRule: SynthesizedDesignRule = {
    ruleId: 'rule-unadmitted-hash',
    designEraId: 'era-synth-2026',
    category: 'typography',
    title: 'Unadmitted Hash Rule',
    rationale: 'Regression test for admitted corpus hash check on rules',
    enforcement: 'soft',
    predicate: { metricName: 'bodyLeadingPt', operator: 'equals', expectedValue: 14, unit: 'pt' },
    provenance: { ...synthBundle.archetypes[0].provenance, sourceSha256: 'e'.repeat(64) },
    supportCount: 1,
    confidenceAvailability: 'uncalibrated',
    status: 'inferred-candidate',
  };
  assert.throws(
    () =>
      buildDesignDnaConstraintBundle({
        bundleId: 'bad-rule-unadmitted-hash',
        designEraId: 'era-synth-2026',
        publicationName: 'FolioWeave Synthetic',
        corpusOrigin: 'synthetic',
        archetypes: snap.archetypes,
        rules: [unadmittedRule],
        corpusEntries: [synthEntry],
      }),
    /CORPUS_ADMISSION_DENIED \[UNADMITTED_SOURCE_HASH\]/
  );
});
