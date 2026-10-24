import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  NATIVE_INSPECTION_CAPABILITIES,
  NativeInspectionExtensionSchema,
  inspectSyntheticNativeMetadata,
  safeParseNativeInspectionExtension,
} from '../packages/renderer-contracts/src/native-inspection.ts';

function fixture(): unknown {
  const baseInspection = JSON.parse(readFileSync(resolve('tests/fixtures/native-inspection-synthetic.json'), 'utf8')) as unknown;
  const details = JSON.parse(readFileSync(resolve('tests/fixtures/native-inspection-extensions-synthetic.json'), 'utf8')) as Record<string, unknown>;
  return { ...details, baseInspection };
}

test('synthetic native metadata covers fonts, links, master overrides and uncertainty explicitly', () => {
  const input = fixture();
  const parsed = NativeInspectionExtensionSchema.safeParse(input);
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
  if (!parsed.success) return;
  assert.equal(parsed.data.provenance, 'synthetic');
  assert.deepEqual(parsed.data.requestedCapabilities, NATIVE_INSPECTION_CAPABILITIES);
  assert.equal(Object.isFrozen(NATIVE_INSPECTION_CAPABILITIES), true);
  assert.equal(parsed.data.fonts[0]?.availability, 'available');
  assert.equal(parsed.data.links[0]?.state, 'missing');
  assert.equal(parsed.data.masterOverrides[0]?.state, 'unknown');
  assert.equal(parsed.data.masterOverrides[0]?.masterItemId.status, 'not-measured');
});

test('synthetic metadata harness binds the entire base target and refuses mutation capabilities', () => {
  const input = fixture();
  const target = (input as { baseInspection: { target: Record<string, unknown> } }).baseInspection.target;
  const request = {
    ...target,
    mode: 'inspect',
    capabilities: [...NATIVE_INSPECTION_CAPABILITIES],
  };
  const result = inspectSyntheticNativeMetadata(request, input);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.envelope.provenance, 'synthetic');
    assert.equal(result.envelope.baseInspection.provenance.kind, 'mock');
    assert.equal(result.envelope.baseInspection.target.derivativeSha256, target.derivativeSha256);
    assert.equal(result.digest.length, 64);
  }

  const unknownTarget = inspectSyntheticNativeMetadata({ ...request, nativeDocumentId: 'frontmost' }, input);
  assert.equal(unknownTarget.ok, false);

  const mutation = inspectSyntheticNativeMetadata({ ...request, capabilities: ['execute-script'] }, input);
  assert.equal(mutation.ok, false);

  const wrongFingerprint = inspectSyntheticNativeMetadata({ ...request, derivativeSha256: 'c'.repeat(64) }, input);
  assert.equal(wrongFingerprint.ok, false);
});

test('extension schema rejects dangling references, invented unavailable values and native provenance claims', () => {
  const input = fixture() as Record<string, any>;
  assert.equal(NativeInspectionExtensionSchema.safeParse(input).success, true);

  const danglingFrame = structuredClone(input);
  danglingFrame.fonts[0].frameId = 'foreign-frame';
  assert.equal(NativeInspectionExtensionSchema.safeParse(danglingFrame).success, false);

  const inventedUnknown = structuredClone(input);
  inventedUnknown.masterOverrides[0].masterItemId = { status: 'not-measured', value: 'made-up' };
  assert.equal(NativeInspectionExtensionSchema.safeParse(inventedUnknown).success, false);

  const falseNative = structuredClone(input);
  falseNative.provenance = 'native';
  assert.equal(NativeInspectionExtensionSchema.safeParse(falseNative).success, false);

  const duplicateOverride = structuredClone(input);
  duplicateOverride.masterOverrides.push({ ...duplicateOverride.masterOverrides[0] });
  assert.equal(NativeInspectionExtensionSchema.safeParse(duplicateOverride).success, false);

  const oversized = {
    ...input,
    fonts: Array.from({ length: 3_000 }, (_, index) => ({
      id: `font-large-${index}`,
      frameId: 'frame-synthetic-001',
      family: { status: 'measured', value: 'f'.repeat(256) },
      postScriptName: { status: 'measured', value: 'p'.repeat(256) },
      availability: 'available',
    })),
  };
  assert.equal(NativeInspectionExtensionSchema.safeParse(oversized).success, true);
  const bounded = safeParseNativeInspectionExtension(oversized);
  assert.equal(bounded.success, false);

  const accessor = structuredClone(input);
  Object.defineProperty(accessor, 'fonts', { enumerable: true, get: () => { throw new Error('getter invoked'); } });
  const request = { ...accessor.baseInspection.target, mode: 'inspect', capabilities: [...NATIVE_INSPECTION_CAPABILITIES] };
  assert.equal(inspectSyntheticNativeMetadata(request, accessor).ok, false);

  const hostile = new Proxy({}, { getPrototypeOf: () => { throw new Error('proxy trap invoked'); } });
  assert.equal(inspectSyntheticNativeMetadata(request, hostile).ok, false);
});
