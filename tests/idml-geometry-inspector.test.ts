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
  assert.equal(frame?.bounds?.left, 648);

  const missingTransform = moved.replace(' ItemTransform="1 0 0 1 600 0"', '');
  zip.file('Spreads/Spread_u300.xml', missingTransform);
  const unresolved = await inspectIdmlBuffer(await zip.generateAsync({ type: 'nodebuffer' }), { fileId: 'geometry-missing', fileName: 'synthetic.idml' });
  const missingFrame = unresolved.textFrames.find(({ frameId }) => frameId === 'tf_opener_24');
  assert.equal(missingFrame?.pageId, undefined);
  assert.equal(missingFrame?.bounds, null);
  assert.equal(missingFrame?.resolutionConfidence, 'ambiguous');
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
  assert.equal(frame?.bounds?.left, 82.5);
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
