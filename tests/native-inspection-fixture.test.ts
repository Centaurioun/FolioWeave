import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { NativeInspectionEnvelopeSchema, safeParseNativeInspectionEnvelope } from '../packages/contracts/src/native-authority.ts';

const fixturePath = resolve('tests/fixtures/native-inspection-synthetic.json');

function readFixture(): unknown {
  return JSON.parse(readFileSync(fixturePath, 'utf8')) as unknown;
}

test('synthetic native inspection fixture is a strict, complete two-page mock envelope', () => {
  const fixture = readFixture();
  const parsed = safeParseNativeInspectionEnvelope(fixture);
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
  if (!parsed.success) return;

  const envelope = parsed.data;
  assert.equal(envelope.provenance.kind, 'mock');
  assert.equal(envelope.provenance.host.status, 'not-measured');
  assert.equal(envelope.provenance.version.status, 'not-measured');
  assert.equal(envelope.target.nativeDocumentId, undefined);
  assert.deepEqual(envelope.spreads.map((spread) => spread.id), ['spread-synthetic-001']);
  assert.deepEqual(envelope.spreads[0]?.pageIds, ['page-synthetic-001', 'page-synthetic-002']);
  assert.deepEqual(envelope.pages.map((page) => page.index), [0, 1]);
  assert.equal(envelope.stories.length, 1);
  assert.deepEqual(envelope.stories[0]?.frameIds, { status: 'measured', value: ['frame-synthetic-001', 'frame-synthetic-002'] });
  assert.deepEqual(envelope.frames.map((frame) => [frame.previousFrameId, frame.nextFrameId]), [
    [{ status: 'measured', value: null }, { status: 'measured', value: 'frame-synthetic-002' }],
    [{ status: 'measured', value: 'frame-synthetic-001' }, { status: 'measured', value: null }],
  ]);
  assert.equal(envelope.coordinates.units.status, 'measured');
  assert.equal(envelope.coordinates.units.value, 'pt');
  assert.ok(envelope.fieldAvailability.some((field) => field.status === 'unknown' || field.status === 'unsupported'));
  for (const [name, rows] of Object.entries({
    spreads: envelope.spreads,
    pages: envelope.pages,
    objects: envelope.objects,
    frames: envelope.frames,
    stories: envelope.stories,
    styles: envelope.styles,
  })) {
    assert.deepEqual(envelope.collections[name as keyof typeof envelope.collections], {
      observedCount: rows.length,
      totalCount: rows.length,
      completeness: 'complete',
    });
  }
});

test('synthetic fixture rejects page, thread, uncertainty and provenance contradictions', () => {
  const fixture = readFixture() as Record<string, any>;
  assert.equal(NativeInspectionEnvelopeSchema.safeParse(fixture).success, true);

  const wrongPageCount = structuredClone(fixture);
  wrongPageCount.spreads[0].pageCount = 1;
  assert.equal(NativeInspectionEnvelopeSchema.safeParse(wrongPageCount).success, false);

  const wrongPageLink = structuredClone(fixture);
  wrongPageLink.spreads[0].pageIds = ['page-synthetic-001'];
  assert.equal(NativeInspectionEnvelopeSchema.safeParse(wrongPageLink).success, false);

  const nonReciprocalThread = structuredClone(fixture);
  nonReciprocalThread.frames[1].previousFrameId = { status: 'measured', value: null };
  assert.equal(NativeInspectionEnvelopeSchema.safeParse(nonReciprocalThread).success, false);

  const unreportedUncertainty = structuredClone(fixture);
  unreportedUncertainty.objects[0].masterContext = { status: 'unsupported' };
  assert.equal(NativeInspectionEnvelopeSchema.safeParse(unreportedUncertainty).success, false);

  const fakeNativeProvenance = structuredClone(fixture);
  fakeNativeProvenance.target.nativeDocumentId = 'synthetic-native-id';
  assert.equal(NativeInspectionEnvelopeSchema.safeParse(fakeNativeProvenance).success, false);
  fakeNativeProvenance.target.nativeDocumentId = undefined;
  fakeNativeProvenance.provenance.host = { status: 'measured', value: 'Adobe InDesign' };
  assert.equal(NativeInspectionEnvelopeSchema.safeParse(fakeNativeProvenance).success, false);
});
