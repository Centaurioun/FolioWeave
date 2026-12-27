import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { inspectIdmlBuffer } from '../packages/idml-core/src/index.ts';

test('IDML inspection assigns the transformed page and refuses missing ItemTransform identities', async () => {
  const source = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const zip = await JSZip.loadAsync(source);
  const spreadFile = zip.file('Spreads/Spread_u300.xml');
  assert.ok(spreadFile);
  const original = await spreadFile.async('string');
  const moved = original.replace(
    'Self="tf_opener_24" ParentStory="u310" PreviousTextFrame="n" NextTextFrame="n" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" GeometricBounds="64 48 180 548" ItemTransform="1 0 0 1 0 0"',
    'Self="tf_opener_24" ParentStory="u310" PreviousTextFrame="n" NextTextFrame="n" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" GeometricBounds="64 48 180 548" ItemTransform="1 0 0 1 600 0"'
  );
  assert.notEqual(moved, original);
  zip.file('Spreads/Spread_u300.xml', moved);
  const report = await inspectIdmlBuffer(await zip.generateAsync({ type: 'nodebuffer' }), { fileId: 'geometry-shift', fileName: 'synthetic.idml' });
  const frame = report.textFrames.find(({ frameId }) => frameId === 'tf_opener_24');
  assert.equal(frame?.pageId, 'p25');
  assert.equal(frame?.bounds?.left, 48, 'legacy bounds remain raw GeometricBounds');
  assert.equal(frame?.rawBounds?.left, 48);
  assert.equal(frame?.worldBounds?.left, 648);
  assert.equal(frame?.geometry?.version, '1.0.0');
  assert.equal(frame?.geometry?.coordinateFrame, 'raw-object');
  assert.equal(frame?.geometry?.pageAssignment?.status, 'resolved');

  const missingTransform = moved.replace(' ItemTransform="1 0 0 1 600 0"', '');
  zip.file('Spreads/Spread_u300.xml', missingTransform);
  const unresolved = await inspectIdmlBuffer(await zip.generateAsync({ type: 'nodebuffer' }), { fileId: 'geometry-missing', fileName: 'synthetic.idml' });
  const missingFrame = unresolved.textFrames.find(({ frameId }) => frameId === 'tf_opener_24');
  assert.equal(missingFrame?.pageId, undefined);
  assert.equal(missingFrame?.bounds?.left, 48);
  assert.equal(missingFrame?.rawBounds?.left, 48);
  assert.equal(missingFrame?.worldBounds, null);
  assert.equal(missingFrame?.geometry?.geometryResolution, 'ambiguous');
  assert.equal(missingFrame?.resolutionConfidence, 'ambiguous');
});

test('legacy stored inspection reports parse unchanged without additive geometry evidence', async () => {
  const source = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const report = await inspectIdmlBuffer(source, { fileId: 'legacy-readable', fileName: 'synthetic.idml' });
  const legacyShape = {
    ...report,
    textFrames: report.textFrames.map(({ rawBounds, worldBounds, geometry, ...frame }) => frame),
    imageFrames: report.imageFrames.map(({ rawBounds, worldBounds, geometry, ...frame }) => frame),
    spreads: report.spreads.map(({ pages, ...spread }) => ({
      ...spread,
      pages: pages.map(({ rawBounds, worldBounds, coordinateFrame, ...page }) => page),
    })),
  };
  const { IdmlInspectionReportSchema } = await import('../packages/contracts/src/index.ts');
  assert.equal(IdmlInspectionReportSchema.safeParse(legacyShape).success, true);
});

test('IDML facing-page geometry crossing the gutter remains unattributed', async () => {
  const source = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const zip = await JSZip.loadAsync(source);
  const spreadFile = zip.file('Spreads/Spread_u300.xml');
  assert.ok(spreadFile);
  const original = await spreadFile.async('string');
  const crossing = original.replace(
    'Self="tf_opener_24" ParentStory="u310" PreviousTextFrame="n" NextTextFrame="n" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" GeometricBounds="64 48 180 548" ItemTransform="1 0 0 1 0 0"',
    'Self="tf_opener_24" ParentStory="u310" PreviousTextFrame="n" NextTextFrame="n" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" GeometricBounds="64 48 180 548" ItemTransform="1 0 0 1 520 0"'
  );
  assert.notEqual(crossing, original);
  zip.file('Spreads/Spread_u300.xml', crossing);
  const report = await inspectIdmlBuffer(await zip.generateAsync({ type: 'nodebuffer' }), { fileId: 'geometry-gutter', fileName: 'synthetic.idml' });
  const frame = report.textFrames.find(({ frameId }) => frameId === 'tf_opener_24');
  assert.equal(frame?.pageId, undefined);
  assert.equal(frame?.resolutionConfidence, 'ambiguous');
});

test('IDML inspection composes frame and nested group ItemTransforms inner-to-outer', async () => {
  const source = await buildSyntheticIdmlBuffer('nested-groups-and-master');
  const zip = await JSZip.loadAsync(source);
  const spreadFile = zip.file('Spreads/Spread_u600.xml');
  assert.ok(spreadFile);
  const original = await spreadFile.async('string');
  const transformed = original
    .replace('Self="grp_outer" ItemTransform="1 0 0 1 0 0"', 'Self="grp_outer" ItemTransform="1.1 0 0 1.1 0 0"')
    .replace('Self="grp_inner" ItemTransform="1 0 0 1 0 0"', 'Self="grp_inner" ItemTransform="1 0 0 1 10 0"')
    .replace('Self="tf_nested_caption" ParentStory="u_grouped" PreviousTextFrame="n" NextTextFrame="n" GeometricBounds="520 60 580 500" ItemTransform="1 0 0 1 0 0"', 'Self="tf_nested_caption" ParentStory="u_grouped" PreviousTextFrame="n" NextTextFrame="n" GeometricBounds="520 60 580 500" ItemTransform="1 0 0 1 5 0"');
  assert.notEqual(transformed, original);
  zip.file('Spreads/Spread_u600.xml', transformed);
  const report = await inspectIdmlBuffer(await zip.generateAsync({ type: 'nodebuffer' }), { fileId: 'geometry-nested', fileName: 'synthetic.idml' });
  const frame = report.textFrames.find(({ frameId }) => frameId === 'tf_nested_caption');
  assert.equal(frame?.bounds?.left, 60, 'legacy bounds remain raw GeometricBounds');
  assert.equal(frame?.worldBounds?.left, 82.5);
  assert.equal(frame?.pageId, 'p40');
  assert.equal(frame?.resolutionConfidence, 'nested-group-approximate');
});

test('IDML inspection leaves overflowing transformed geometry ambiguous instead of serializing infinity', async () => {
  const source = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const zip = await JSZip.loadAsync(source);
  const spreadFile = zip.file('Spreads/Spread_u300.xml');
  assert.ok(spreadFile);
  const original = await spreadFile.async('string');
  const overflowing = original.replace(
    'Self="tf_opener_24" ParentStory="u310" PreviousTextFrame="n" NextTextFrame="n" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" GeometricBounds="64 48 180 548" ItemTransform="1 0 0 1 0 0"',
    'Self="tf_opener_24" ParentStory="u310" PreviousTextFrame="n" NextTextFrame="n" AppliedObjectStyle="ObjectStyle/Metin_Sutunu" GeometricBounds="64 48 180 548" ItemTransform="1e308 0 0 1 0 0"'
  );
  assert.notEqual(overflowing, original);
  zip.file('Spreads/Spread_u300.xml', overflowing);
  const report = await inspectIdmlBuffer(await zip.generateAsync({ type: 'nodebuffer' }), { fileId: 'geometry-overflow', fileName: 'synthetic.idml' });
  const frame = report.textFrames.find(({ frameId }) => frameId === 'tf_opener_24');
  assert.equal(frame?.pageId, undefined);
  assert.equal(frame?.bounds, null);
  assert.equal(frame?.resolutionConfidence, 'ambiguous');
});

test('IDML inspection extracts finite Page MarginPreference attributes into marginsPt and omits when absent or invalid', async () => {
  const source = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
  const zip = await JSZip.loadAsync(source);
  const spreadFile = zip.file('Spreads/Spread_u300.xml');
  assert.ok(spreadFile);
  const original = await spreadFile.async('string');

  // Inject valid MarginPreference on p24, invalid/non-finite MarginPreference on p25
  const withMargins = original
    .replace(
      '<Page Self="p24" Name="24" AppliedMaster="u_master_A" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"/>',
      '<Page Self="p24" Name="24" AppliedMaster="u_master_A" GeometricBounds="0 0 841.89 595.28" ItemTransform="1 0 0 1 0 0"><MarginPreference Top="42" Bottom="54" Left="36" Right="48" ColumnCount="3" ColumnGutter="12"/></Page>'
    )
    .replace(
      '<Page Self="p25" Name="25" AppliedMaster="u_master_A" GeometricBounds="0 595.28 841.89 1190.55" ItemTransform="1 0 0 1 0 0"/>',
      '<Page Self="p25" Name="25" AppliedMaster="u_master_A" GeometricBounds="0 595.28 841.89 1190.55" ItemTransform="1 0 0 1 0 0"><MarginPreference Top="NaN" Bottom="54" Left="36" Right="48"/></Page>'
    );
  assert.notEqual(withMargins, original);
  zip.file('Spreads/Spread_u300.xml', withMargins);

  const report = await inspectIdmlBuffer(await zip.generateAsync({ type: 'nodebuffer' }), {
    fileId: 'margin-pref-test',
    fileName: 'margins.idml',
  });
  const spread = report.spreads.find((s) => s.spreadId === 'u300');
  assert.ok(spread);

  const p24 = spread.pages.find((p) => p.pageId === 'p24');
  assert.deepEqual(p24?.marginsPt, {
    top: 42,
    bottom: 54,
    left: 36,
    right: 48,
    columnCount: 3,
    columnGutter: 12,
  });

  const p25 = spread.pages.find((p) => p.pageId === 'p25');
  assert.equal(p25?.marginsPt, undefined, 'invalid non-finite MarginPreference should omit marginsPt');

  // Verify default synthetic archive without MarginPreference omits marginsPt cleanly
  const baseline = await inspectIdmlBuffer(source, { fileId: 'no-margin-pref', fileName: 'baseline.idml' });
  const baselineSpread = baseline.spreads.find((s) => s.spreadId === 'u300');
  assert.ok(baselineSpread);
  for (const page of baselineSpread.pages) {
    assert.equal(page.marginsPt, undefined);
  }

  // Contract schema rejects negative or non-finite marginsPt while keeping optional field backward-compatible
  const { IdmlPageMarginsPtSchema } = await import('../packages/contracts/src/index.ts');
  assert.equal(IdmlPageMarginsPtSchema.safeParse({ top: 36, bottom: 36, left: 36, right: 36 }).success, true);
  assert.equal(IdmlPageMarginsPtSchema.safeParse({ top: -5, bottom: 36, left: 36, right: 36 }).success, false);
  assert.equal(IdmlPageMarginsPtSchema.safeParse({ top: 36, bottom: 36, left: 36, right: 36, columnCount: 0 }).success, false);
});
