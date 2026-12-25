import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  A4NativeInspectionFoundationSchema,
  A4NativeInspectionRequestSchema,
  NATIVE_INSPECTION_CAPABILITIES,
  safeParseA4NativeInspectionResponse,
} from '../packages/renderer-contracts/src/native-inspection.ts';
import { SCHEMA_VERSION } from '../packages/contracts/src/common.ts';
import { NativeInspectionBoundedRequestSchema } from '../packages/contracts/src/native-authority.ts';

function inspection(): Record<string, unknown> {
  const baseInspection = JSON.parse(readFileSync(resolve('tests/fixtures/native-inspection-synthetic.json'), 'utf8')) as unknown;
  const details = JSON.parse(readFileSync(resolve('tests/fixtures/native-inspection-extensions-synthetic.json'), 'utf8')) as Record<string, unknown>;
  return { ...details, baseInspection };
}

test('A4 bounded read request rejects mutation, duplicate capability, and unbounded budgets', () => {
  const base = (inspection().baseInspection as { target: Record<string, unknown> }).target;
  const request = { ...base, mode: 'inspect', capabilities: [...NATIVE_INSPECTION_CAPABILITIES] };
  const parsed = A4NativeInspectionRequestSchema.safeParse(request);
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
  if (parsed.success) assert.deepEqual(parsed.data.limits, { maxRecords: 250, maxPayloadBytes: 262144, deadlineMs: 5000 });
  assert.equal(A4NativeInspectionRequestSchema.safeParse({ ...request, capabilities: ['execute-script'] }).success, false);
  assert.equal(A4NativeInspectionRequestSchema.safeParse({ ...request, capabilities: [...request.capabilities, 'inspect-fonts'] }).success, false);
  assert.equal(A4NativeInspectionRequestSchema.safeParse({ ...request, limits: { maxRecords: 1001, maxPayloadBytes: 1000, deadlineMs: 30001 } }).success, false);
});

test('shared bounded request is additive and limits are finite and capped', () => {
  const request = (inspection().baseInspection as { request: Record<string, unknown> }).request;
  assert.equal(NativeInspectionBoundedRequestSchema.safeParse(request).success, true);
  assert.equal(NativeInspectionBoundedRequestSchema.safeParse({ ...request, limits: { maxRecords: 1001, maxPayloadBytes: 1024, deadlineMs: 100 } }).success, false);
});

test('A4 foundation declares every native capability unavailable and stays synthetic', () => {
  const value = inspection();
  const foundation = {
    schemaVersion: SCHEMA_VERSION,
    adapter: 'adobe-indesign-uxp-bridge',
    adapterStatus: 'not-configured',
    provenance: 'synthetic',
    hostObservation: 'not-measured',
    capabilities: NATIVE_INSPECTION_CAPABILITIES.map((capability) => ({ capability, supported: false, reason: 'Host adapter disabled by contract foundation.' })),
    inspection: value,
  };
  assert.equal(A4NativeInspectionFoundationSchema.safeParse(foundation).success, true);
  assert.equal(A4NativeInspectionFoundationSchema.safeParse({ ...foundation, adapterStatus: 'enabled' }).success, false);
  assert.equal(A4NativeInspectionFoundationSchema.safeParse({ ...foundation, capabilities: foundation.capabilities.slice(1) }).success, false);
  const falselyNative = structuredClone(foundation);
  falselyNative.inspection.provenance = 'host-reported-untrusted';
  assert.equal(A4NativeInspectionFoundationSchema.safeParse(falselyNative).success, false);
  const enabledCapability = structuredClone(foundation);
  enabledCapability.capabilities[0].supported = true;
  assert.equal(A4NativeInspectionFoundationSchema.safeParse(enabledCapability).success, false);
});

test('A4 response validation binds identity and enforces request record, byte, and deadline limits', () => {
  const source = inspection();
  const baseInspection = source.baseInspection as { request: Record<string, unknown> };
  const request = {
    ...baseInspection.request,
    capabilities: [...NATIVE_INSPECTION_CAPABILITIES],
    limits: { maxRecords: 250, maxPayloadBytes: 256 * 1024, deadlineMs: 5_000 },
  };
  const withinLimits = safeParseA4NativeInspectionResponse(source, request, 4_999);
  assert.equal(withinLimits.ok, true, withinLimits.ok ? '' : withinLimits.reason);
  if (withinLimits.ok) assert.ok(withinLimits.recordCount > 0);

  const recordBound = safeParseA4NativeInspectionResponse(source, {
    ...request, limits: { ...request.limits, maxRecords: 1 },
  }, 1);
  assert.deepEqual(recordBound, { ok: false, reason: 'record-limit-exceeded' });

  const byteBound = safeParseA4NativeInspectionResponse(source, {
    ...request, limits: { ...request.limits, maxPayloadBytes: 1024 },
  }, 1);
  assert.deepEqual(byteBound, { ok: false, reason: 'payload-limit-exceeded' });

  const deadlineBound = safeParseA4NativeInspectionResponse(source, {
    ...request, limits: { ...request.limits, deadlineMs: 100 },
  }, 100);
  assert.deepEqual(deadlineBound, { ok: false, reason: 'deadline-exceeded' });

  const wrongRequest = { ...request, requestId: '00000000-0000-4000-8000-000000000099' };
  const identityBound = safeParseA4NativeInspectionResponse(source, wrongRequest, 1);
  assert.deepEqual(identityBound, { ok: false, reason: 'request-identity-mismatch' });
});
