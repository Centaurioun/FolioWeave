import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';
import {
  extractPublicationLayoutFeatures,
  extractLayoutFeatures,
  deriveLayoutArchetypes,
  synthesizeDesignRules,
  ArchetypeLibraryStore,
  partitionDesignEras,
  calculateStyleDrift,
  assertNoCrossEraContamination,
  rankArchetypesForContent,
  retrieveAndRankArchetypes,
  ExtractedPublicationFeatures,
} from '../packages/design-dna/src/index.ts';
import {
  ProvenanceRichLayoutArchetypeSchema,
  SynthesizedDesignRuleSchema,
  ArchetypeLibrarySchema,
  DesignEraSchema,
  StyleDriftReportSchema,
  ArchetypeRetrievalResultSchema,
  ArchetypeRetrievalRequest,
} from '../packages/contracts/src/index.ts';

test('Design DNA: Feature Extraction across single pages, spreads, and margins (#15)', async () => {
  const buf = await buildSyntheticIdmlBuffer('minimal-valid');
  const report = await inspectIdmlBuffer(buf, {
    fileId: 'test-minimal',
    fileName: 'minimal-valid.idml',
  });

  const features = extractPublicationLayoutFeatures(report);
  assert.equal(features.issueId, 'test-minimal');
  assert.equal(features.fileName, 'minimal-valid.idml');
  assert.ok(features.sha256.length === 64, 'SHA-256 must be 64 characters');
  assert.ok(features.spreads.length >= 1, 'Must extract at least one document spread');

  const spread = features.spreads[0];
  assert.equal(spread.pageCount, 2, 'Minimal valid fixture has 2 pages (verso + recto)');
  assert.equal(spread.pages[0].parity, 'unknown', 'Array order does not prove folio parity');
  assert.equal(spread.pages[1].parity, 'unknown', 'Array order does not prove folio parity');

  // Verify page dimensions
  assert.ok(spread.pages[0].widthPt === null || spread.pages[0].widthPt > 0, 'Known page width must be positive');
  assert.ok(spread.pages[0].heightPt === null || spread.pages[0].heightPt > 0, 'Known page height must be positive');
  assert.ok(spread.pages[0].widthMm === null || spread.pages[0].widthMm > 0, 'Known page width in mm must be positive');
  assert.ok(spread.pages[0].heightMm === null || spread.pages[0].heightMm > 0, 'Known page height in mm must be positive');

  // Verify inside/outside margins: page 0 has strictly inset visible frames (envelope-inferred),
  // while page 1 has no frames and stays unknown/null.
  assert.ok(spread.pages[0].marginsPt !== null, 'Strictly inset frames produce frame-envelope inferred margins');
  assert.equal(spread.pages[0].marginsSource, 'frame-envelope-inferred');
  assert.equal(spread.pages[1].marginsPt, null, 'Empty pages without inset frames keep marginsPt null');
  assert.equal(spread.pages[1].marginsSource, 'unknown');

  // Verify grid and whitespace
  assert.ok(spread.grid.columnCount === null || (spread.grid.columnCount >= 1 && spread.grid.columnCount <= 6));
  assert.ok(spread.whitespace.totalWhitespaceRatio === null || (spread.whitespace.totalWhitespaceRatio >= 0 && spread.whitespace.totalWhitespaceRatio <= 1));
  assert.ok(spread.whitespace.contentAreaPt2 === null || spread.whitespace.contentAreaPt2 >= 0);

  // Verify title placement zone
  assert.ok(spread.titleZone.availability === 'unknown' || spread.titleZone.availability === 'no-candidate' || spread.titleZone.availability === 'observed');
  if (spread.titleZone.availability !== 'observed') assert.equal(spread.titleZone.normalizedBounds, null);

  // Verify alias function works identically
  const aliasFeatures = extractLayoutFeatures(report);
  assert.equal(aliasFeatures.sha256, features.sha256);
});

test('Design DNA: Strict Active vs Orphan Story Resolution (Self="uc29" Guard) (#15)', async () => {
  const buf = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const report = await inspectIdmlBuffer(buf, {
    fileId: 'test-orphan-guard',
    fileName: 'two-stories-with-orphan.idml',
  });

  // Verify inspection report found the orphan story
  const orphanStory = report.stories.find((s) => s.storyId === 'uc29');
  assert.ok(orphanStory, 'Fixture must contain orphan story uc29');
  assert.equal(orphanStory.isActive, false, 'uc29 must have isActive: false');
  assert.equal(orphanStory.storyContext, 'orphan', 'uc29 must have storyContext: "orphan"');

  // Extract features
  const features = extractPublicationLayoutFeatures(report);
  const spread = features.spreads[0];

  // Invariant: Orphan story uc29 MUST NOT appear in extracted active story threading
  const threadedStoryIds = spread.threads.map((t) => t.storyId);
  assert.ok(!threadedStoryIds.includes('uc29'), 'Orphan story uc29 must be completely excluded from threads');

  for (const thread of spread.threads) {
    assert.equal(thread.isActive, true, 'All extracted threads must be active');
    assert.equal(thread.storyContext, 'document-active', 'All extracted threads must be document-active');
  }
});

test('Design DNA: Multi-Frame Threading and Cycle Detection (#15)', async () => {
  const buf = await buildSyntheticIdmlBuffer('threaded-story');
  const report = await inspectIdmlBuffer(buf, {
    fileId: 'test-threaded',
    fileName: 'threaded-story.idml',
  });

  const features = extractPublicationLayoutFeatures(report);
  const spread = features.spreads[0];
  assert.ok(spread.threads.length >= 1, 'Must extract threaded story');

  const mainThread = spread.threads[0];
  assert.ok(mainThread.frameCount >= 2, 'Threaded story must have multiple frames');
  assert.equal(mainThread.hasCycle, false, 'Clean threaded story must not have cycles');
  assert.equal(mainThread.isReciprocal, true, 'Clean thread must have reciprocal links');
  assert.ok(mainThread.estimatedWordCapacity !== null && mainThread.estimatedWordCapacity > 0, 'Estimated word capacity must be calculated');
});

test('Design DNA: Provenance-Rich Layout Archetype Derivation & Zod Validation (#16)', async () => {
  const buf = await buildSyntheticIdmlBuffer('minimal-valid');
  const report = await inspectIdmlBuffer(buf, {
    fileId: 'issue-87',
    fileName: 'Karabatak_87_Synthetic.idml',
  });

  const features = extractPublicationLayoutFeatures(report);
  const archetypes = deriveLayoutArchetypes(features, 'era-karabatak-2024');

  assert.ok(archetypes.length >= 1, 'Must derive at least one archetype from spread');
  const arch = archetypes[0];

  // 1. Validate full archetype against Zod schema
  const parsed = ProvenanceRichLayoutArchetypeSchema.parse(arch);
  assert.equal(parsed.schemaVersion, '1.0.0');
  assert.equal(parsed.designEraId, 'era-karabatak-2024');

  // 2. Validate 9-field provenance lineage
  const prov = parsed.provenance;
  assert.equal(prov.issueId, 'issue-87');
  assert.equal(prov.issueFileName, 'Karabatak_87_Synthetic.idml');
  assert.equal(prov.sourceSha256, report.sha256);
  assert.ok(prov.spreadId.length > 0);
  assert.ok(prov.pageId === undefined || prov.pageId.length > 0);
  assert.equal(prov.pageNumber, undefined, 'Page number is unavailable without explicit folio chronology');
  assert.ok(prov.frameIds.length > 0);
  assert.equal(prov.measurementConfidence, undefined, 'No calibrated measurement confidence is available');
  assert.ok(parsed.measurementAvailability);
  assert.equal(prov.reviewLifecycleStatus, 'inferred');

  // 3. Validate slots
  assert.ok(parsed.slots.every((slot) => slot.relativeBounds === null || Object.values(slot.relativeBounds).every((n) => n >= 0 && n <= 1)));

  // 4. Validate hard & soft constraints
  assert.ok(parsed.hardConstraints.minWords === undefined || parsed.hardConstraints.minWords > 0);
  assert.ok(parsed.hardConstraints.maxWords === undefined || parsed.hardConstraints.maxWords > 0);
  assert.ok(parsed.softConstraints.optimalWords === undefined || parsed.softConstraints.optimalWords > 0);
});

test('Design DNA: In-Memory Archetype Library Store and Serialization (#16)', async () => {
  const store = new ArchetypeLibraryStore('lib-test', 'Karabatak Dergisi');

  const buf = await buildSyntheticIdmlBuffer('minimal-valid');
  const report = await inspectIdmlBuffer(buf, { fileId: 'issue-01', fileName: 'issue-01.idml' });
  const features = extractPublicationLayoutFeatures(report);
  const archetypes = deriveLayoutArchetypes(features, 'era-2024');
  const rules = synthesizeDesignRules([features], { eraId: 'era-2024', contributingIssueHashes: [features.sha256] });

  for (const a of archetypes) store.registerArchetype(a);
  for (const r of rules) store.registerRule(r);

  assert.equal(store.getAllArchetypes().length, archetypes.length);
  assert.equal(store.getArchetypesForEra('era-2024').length, archetypes.length);
  assert.equal(store.getArchetypesForEra('non-existent-era').length, 0);

  // Test full JSON serialization and deserialization
  const json = store.toJSON();
  const validatedJson = ArchetypeLibrarySchema.parse(json);
  assert.equal(validatedJson.libraryId, 'lib-test');
  assert.equal(validatedJson.archetypes.length, archetypes.length);

  const restoredStore = ArchetypeLibraryStore.fromJSON(json);
  assert.equal(restoredStore.getAllArchetypes().length, archetypes.length);
  assert.equal(restoredStore.getAllRules().length, rules.length);
});

test('Design DNA: Design Rule Synthesis with Support Counts and Provenance (#16)', async () => {
  const buf = await buildSyntheticIdmlBuffer('minimal-valid');
  const report = await inspectIdmlBuffer(buf, { fileId: 'issue-01', fileName: 'issue-01.idml' });
  const features = extractPublicationLayoutFeatures(report);

  const rules = synthesizeDesignRules([features], { eraId: 'era-2024', contributingIssueHashes: [features.sha256] });
  assert.ok(rules.length <= 3, 'Only source-observed, cross-issue-agreed rules are synthesized');

  for (const rule of rules) {
    const parsed = SynthesizedDesignRuleSchema.parse(rule);
    assert.equal(parsed.designEraId, 'era-2024');
    assert.ok(parsed.supportCount >= 1);
    assert.equal(parsed.confidence, undefined, 'Candidate confidence is uncalibrated');
    assert.equal(parsed.confidenceAvailability, 'uncalibrated');
    assert.equal(parsed.supportingSources?.length, parsed.supportCount);
    assert.ok(parsed.predicate.metricName.length > 0);
  }

  assert.ok(rules.every((rule) => rule.provenance.frameIds.length === 0 || rule.provenance.frameIds.every((id) => !id.startsWith('virtual-'))));
});

test('Design DNA: Design Era Partitioning & Change-Point Detection (#17)', async () => {
  // Construct two distinct synthetic publication feature records
  const bufA = await buildSyntheticIdmlBuffer('minimal-valid');
  const reportA = await inspectIdmlBuffer(bufA, { fileId: 'issue-10', fileName: 'Issue_10.idml' });
  const extractedA = extractPublicationLayoutFeatures(reportA);
  const pubA: ExtractedPublicationFeatures = {
    ...extractedA,
    aggregateBaselineGeometry: { trimWidthMm: 210, trimHeightMm: 297, defaultColumns: 2, defaultMarginsMm: { top: 12, bottom: 12, inside: 14, outside: 12 } },
    aggregateBaselineTypography: { primaryBodyFontFamily: 'Minion Pro', primaryBodySizePt: 10, primaryLeadingPt: 14, primaryHeadlineFontFamily: 'Minion Pro' },
  };

  // Issue B with redesigned trim size and column structure (e.g. 200x270 mm, 3 cols)
  const pubB: ExtractedPublicationFeatures = {
    ...pubA,
    issueId: 'issue-25',
    fileName: 'Issue_25.idml',
    sha256: 'b'.repeat(64),
    aggregateBaselineGeometry: {
      trimWidthMm: 200,
      trimHeightMm: 270,
      defaultColumns: 3,
      defaultMarginsMm: { top: 12, bottom: 12, inside: 14, outside: 12 },
    },
    aggregateBaselineTypography: {
      primaryBodyFontFamily: 'Source Serif 4',
      primaryBodySizePt: 9.5,
      primaryLeadingPt: 13.5,
      primaryHeadlineFontFamily: 'Minion Pro',
    },
  };

  const eras = partitionDesignEras([pubB, pubA], 'Karabatak', { 'issue-10': 10, 'issue-25': 25 });
  assert.equal(eras.length, 2, 'Change-point detection must partition into 2 distinct eras');

  const era1 = DesignEraSchema.parse(eras[0]);
  const era2 = DesignEraSchema.parse(eras[1]);

  assert.equal(era1.status, 'historical-locked');
  assert.equal(era2.status, 'active-current');
  assert.notEqual(era1.baselineGeometry.trimWidthMm, era2.baselineGeometry.trimWidthMm);
  assert.notEqual(era1.baselineGeometry.defaultColumns, era2.baselineGeometry.defaultColumns);
  assert.notEqual(era1.baselineTypography.primaryBodyFontFamily, era2.baselineTypography.primaryBodyFontFamily);
});

test('Design DNA: Cross-Era Anti-Contamination Runtime Barrier (#17)', async () => {
  const buf = await buildSyntheticIdmlBuffer('minimal-valid');
  const report = await inspectIdmlBuffer(buf, { fileId: 'issue-01', fileName: 'issue-01.idml' });
  const features = extractPublicationLayoutFeatures(report);
  const [archEra1] = deriveLayoutArchetypes(features, 'era-classic');

  // Asserting same era succeeds
  assert.doesNotThrow(() => {
    assertNoCrossEraContamination('era-classic', archEra1);
  });

  // Asserting different era throws actionable barrier exception
  assert.throws(
    () => {
      assertNoCrossEraContamination('era-modern-2026', archEra1);
    },
    (err: Error) => {
      assert.ok(err.message.includes('CROSS_ERA_CONTAMINATION_PREVENTED'));
      assert.ok(err.message.includes('era-classic'));
      assert.ok(err.message.includes('era-modern-2026'));
      return true;
    }
  );
});

test('Design DNA: Style Drift Metric Calculation & Redesign Warning (#17)', async () => {
  const buf = await buildSyntheticIdmlBuffer('minimal-valid');
  const report = await inspectIdmlBuffer(buf, { fileId: 'issue-01', fileName: 'issue-01.idml' });
  const features = extractPublicationLayoutFeatures(report);

  const measuredFeatures: ExtractedPublicationFeatures = { ...features, aggregateBaselineGeometry: { trimWidthMm: 210, trimHeightMm: 297, defaultColumns: 2, defaultMarginsMm: { top: 12, bottom: 12, inside: 14, outside: 12 } }, aggregateBaselineTypography: { primaryBodyFontFamily: 'Minion Pro', primaryBodySizePt: 10, primaryLeadingPt: 14, primaryHeadlineFontFamily: 'Minion Pro' } };
  const [era1, era2] = partitionDesignEras([
    measuredFeatures,
    {
      ...measuredFeatures,
      issueId: 'issue-50',
      fileName: 'Issue_50.idml',
      sha256: 'c'.repeat(64),
      aggregateBaselineGeometry: {
        trimWidthMm: 195,
        trimHeightMm: 260,
        defaultColumns: 3,
        defaultMarginsMm: { top: 12, bottom: 12, inside: 14, outside: 12 },
      },
      aggregateBaselineTypography: {
        primaryBodyFontFamily: 'Garamond',
        primaryBodySizePt: 9.0,
        primaryLeadingPt: 12.0,
        primaryHeadlineFontFamily: 'Futura',
      },
    },
  ], 'FolioWeave Magazine', { 'issue-01': 1, 'issue-50': 50 });

  const drift = calculateStyleDrift(era1, era2);
  const validatedDrift = StyleDriftReportSchema.parse(drift);

  assert.equal(validatedDrift.classification, 'breaking-redesign');
  assert.ok(validatedDrift.compositeDriftScore >= 0.35);
  assert.equal(validatedDrift.geometricShift.pageSizeChanged, true);
  assert.equal(validatedDrift.gridShift.columnCountChanged, true);
  assert.equal(validatedDrift.typographicShift.bodyFontChanged, true);
  assert.ok(validatedDrift.warnings.length >= 2, 'Must issue warnings for breaking design changes');

  // Drift between identical eras
  const selfDrift = calculateStyleDrift(era1, era1);
  assert.equal(selfDrift.classification, 'identical');
  assert.ok(selfDrift.compositeDriftScore < 0.05);
});

test('Design DNA: Explainable Retrieval & Multi-Factor Compatibility Scoring (#22)', async () => {
  const buf = await buildSyntheticIdmlBuffer('minimal-valid');
  const report = await inspectIdmlBuffer(buf, { fileId: 'issue-87', fileName: 'issue-87.idml' });
  const features = extractPublicationLayoutFeatures(report);
  const derivedArchetypes = deriveLayoutArchetypes(features, 'era-target');
  assert.ok(derivedArchetypes.length > 0, 'Synthetic IDML contains frame evidence for a review candidate');
  const archetypes = [{ ...derivedArchetypes[0], status: 'approved' as const, provenance: { ...derivedArchetypes[0].provenance, measurementConfidence: 0.8, reviewLifecycleStatus: 'approved' as const }, hardConstraints: { ...derivedArchetypes[0].hardConstraints, minWords: 200, maxWords: 1200 }, softConstraints: { ...derivedArchetypes[0].softConstraints, optimalWords: 500 } }];

  const store = new ArchetypeLibraryStore('lib-retrieval');
  for (const a of archetypes) store.registerArchetype(a);

  const request: ArchetypeRetrievalRequest = {
    schemaVersion: '1.0.0',
    requestId: 'req-article-essay-1',
    targetDesignEraId: 'era-target',
    editorialContentRole: archetypes[0].contentRole,
    manuscriptMetrics: {
      wordCount: archetypes[0].softConstraints.optimalWords!,
      characterCount: archetypes[0].softConstraints.optimalWords! * 6,
      paragraphCount: 8,
      imageCount: archetypes[0].hardConstraints.minImages,
      tableCount: 0,
      footnoteCount: 0,
      hasSubtitle: true,
      hasByline: true,
      pullquoteCount: 0,
    },
    editorialPreferences: {
      targetPageBudget: archetypes[0].pageCount,
      allowPageBudgetFlexibility: false,
      minimumConfidenceThreshold: 0.50,
    },
  };

  const unverifiedStore = new ArchetypeLibraryStore('lib-unverified');
  unverifiedStore.registerArchetype(derivedArchetypes[0]);
  assert.equal(rankArchetypesForContent({ ...request, editorialPreferences: { ...request.editorialPreferences, minimumConfidenceThreshold: 0 }, requestId: 'req-unverified' }, unverifiedStore).status, 'no-match', 'Unknown measurements must not be promoted even with a zero caller threshold');

  const result = rankArchetypesForContent(request, store);
  const validated = ArchetypeRetrievalResultSchema.parse(result);

  assert.equal(validated.status, 'matched');
  if (validated.status === 'matched') {
    assert.ok(validated.candidates.length >= 1);
    const top = validated.candidates[0];
    assert.equal(top.rank, 1);
    assert.ok(top.overallScore >= 0.70, 'Overall score for exact match should be high');
    assert.ok(top.confidence > 0 && top.confidence <= top.overallScore);

    // Verify 5-factor breakdown
    assert.equal(top.factorBreakdown.roleFit.score, 1.0);
    assert.ok(top.factorBreakdown.wordCountFit.score >= 0.90);
    assert.ok(top.factorBreakdown.imageFit.score >= 0 && top.factorBreakdown.imageFit.score <= 1);
    assert.ok(top.factorBreakdown.pageBudgetFit.score === 1.0);

    // Verify rationales exist
    assert.ok(top.factorBreakdown.roleFit.rationale.length > 0);
    assert.ok(top.factorBreakdown.wordCountFit.rationale.length > 0);

    // Verify source provenance
    assert.equal(top.provenance.issueId, 'issue-87');
  }

  // Verify alias function works identically
  const aliasResult = retrieveAndRankArchetypes(request, store);
  assert.equal(aliasResult.status, 'matched');
});

test('Design DNA: Deterministic No-Match Refusal & Diagnostic Reasons (#22)', async () => {
  const buf = await buildSyntheticIdmlBuffer('minimal-valid');
  const report = await inspectIdmlBuffer(buf, { fileId: 'issue-87', fileName: 'issue-87.idml' });
  const features = extractPublicationLayoutFeatures(report);
  const archetypes = deriveLayoutArchetypes(features, 'era-modern');

  const store = new ArchetypeLibraryStore('lib-nomatch');
  for (const a of archetypes) store.registerArchetype(a);

  // 1. Refusal: Request targeting era with zero registered archetypes
  const emptyEraRequest: ArchetypeRetrievalRequest = {
    schemaVersion: '1.0.0',
    requestId: 'req-wrong-era',
    targetDesignEraId: 'era-non-existent',
    editorialContentRole: 'essay',
    manuscriptMetrics: {
      wordCount: 500,
      characterCount: 3000,
      paragraphCount: 4,
      imageCount: 0,
      tableCount: 0,
      footnoteCount: 0,
      hasSubtitle: false,
      hasByline: true,
      pullquoteCount: 0,
    },
    editorialPreferences: {
      targetPageBudget: 1,
      allowPageBudgetFlexibility: false,
      minimumConfidenceThreshold: 0.50,
    },
  };

  const emptyEraResult = rankArchetypesForContent(emptyEraRequest, store);
  assert.equal(emptyEraResult.status, 'no-match');
  if (emptyEraResult.status === 'no-match') {
    assert.equal(emptyEraResult.diagnosticReasons[0].code, 'NO_ARCHETYPES_IN_ERA');
    assert.ok(emptyEraResult.recommendedAction.length > 0);
  }

  // 2. Refusal: Excessive word overset (> 125% of max capacity)
  const approvedCandidate = { ...archetypes[0], status: 'approved' as const, provenance: { ...archetypes[0].provenance, measurementConfidence: 0.8, reviewLifecycleStatus: 'approved' as const }, hardConstraints: { ...archetypes[0].hardConstraints, minWords: 200, maxWords: 500 }, softConstraints: { ...archetypes[0].softConstraints, optimalWords: 300 } };
  const oversetStore = new ArchetypeLibraryStore('lib-overset');
  oversetStore.registerArchetype(approvedCandidate);
  const oversetRequest: ArchetypeRetrievalRequest = {
    ...emptyEraRequest,
    requestId: 'req-overset',
    targetDesignEraId: 'era-modern',
    manuscriptMetrics: {
      ...emptyEraRequest.manuscriptMetrics,
      wordCount: approvedCandidate.hardConstraints.maxWords! * 2, // Double maximum capacity
    },
    editorialPreferences: {
      targetPageBudget: approvedCandidate.pageCount,
      allowPageBudgetFlexibility: false,
      minimumConfidenceThreshold: 0.50,
    },
  };

  const oversetResult = rankArchetypesForContent(oversetRequest, oversetStore);
  assert.equal(oversetResult.status, 'no-match');
  if (oversetResult.status === 'no-match') {
    assert.ok(
      oversetResult.diagnosticReasons.some((r) => r.code === 'WORD_OVERSET_EXCESSIVE'),
      'Must diagnose WORD_OVERSET_EXCESSIVE'
    );
    assert.ok(
      oversetResult.closestDisqualifiedCandidates.length > 0,
      'Must include closest disqualified candidates'
    );
  }

  // 3. Refusal: Image deficit (manuscript has 10 images, archetype accepts 2)
  const imageDeficitRequest: ArchetypeRetrievalRequest = {
    ...emptyEraRequest,
    requestId: 'req-img-deficit',
    targetDesignEraId: 'era-modern',
    manuscriptMetrics: {
      ...emptyEraRequest.manuscriptMetrics,
      wordCount: approvedCandidate.softConstraints.optimalWords!,
      imageCount: 10,
    },
    editorialPreferences: {
      targetPageBudget: archetypes[0].pageCount,
      allowPageBudgetFlexibility: false,
      minimumConfidenceThreshold: 0.50,
    },
  };

  const imageDeficitResult = rankArchetypesForContent(imageDeficitRequest, oversetStore);
  assert.equal(imageDeficitResult.status, 'no-match');
  if (imageDeficitResult.status === 'no-match') {
    assert.ok(
      imageDeficitResult.diagnosticReasons.some((r) => r.code === 'IMAGE_SLOT_DEFICIT'),
      'Must diagnose IMAGE_SLOT_DEFICIT'
    );
  }
});
