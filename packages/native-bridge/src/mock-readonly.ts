import { createHash } from 'node:crypto';
import {
  NativeInspectionErrorSchema,
  NativeInspectionRequestSchema,
  SCHEMA_VERSION,
  safeParseNativeInspectionEnvelope,
  type NativeInspectionError,
  type NativeInspectionRequest,
  type NativeInspectionEnvelope,
  type NativeTarget,
} from '../../contracts/src/index.ts';
import {
  NativeInspectionExtensionRequestSchema,
  safeParseNativeInspectionExtension,
  type SyntheticNativeMetadataResult,
} from '../../renderer-contracts/src/index.ts';

const CAPABILITIES = Object.freeze(['inspect-read-only', 'inspect-geometry', 'inspect-stories', 'inspect-styles'] as const);
const REQUEST_CAPABILITIES = new Set(['inspect-geometry', 'inspect-stories', 'inspect-styles']);
const REQUEST_BYTE_LIMIT = 16 * 1024;
const ENVELOPE_BYTE_LIMIT = 1024 * 1024;
const compareText = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;

export function discoverMockCapabilities(): readonly string[] { return CAPABILITIES; }

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

// Copy only plain JSON data without invoking getters or accepting executable objects.
function normalizeJson(input: unknown, maxBytes: number): { value: JsonValue; bytes: number } | undefined {
  const ancestors = new Set<object>();
  let nodes = 0;
  let bytes = 0;
  const add = (count: number): boolean => { bytes += count; return bytes <= maxBytes; };
  const walk = (value: unknown, depth: number): JsonValue | undefined => {
    if (++nodes > 25_000 || depth > 32) return undefined;
    if (value === null) return add(4) ? null : undefined;
    if (typeof value === 'boolean') return add(value ? 4 : 5) ? value : undefined;
    if (typeof value === 'number') return Number.isFinite(value) && add(String(value).length) ? value : undefined;
    if (typeof value === 'string') {
      const encoded = JSON.stringify(value);
      return add(new TextEncoder().encode(encoded).byteLength) ? value : undefined;
    }
    if (typeof value !== 'object' || value === null || ancestors.has(value) || Object.getOwnPropertySymbols(value).length) return undefined;
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) return undefined;
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        if (value.length > 10_000 || !add(2 + Math.max(0, value.length - 1))) return undefined;
        const output: JsonValue[] = [];
        for (let i = 0; i < value.length; i += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
          if (!descriptor || !('value' in descriptor)) return undefined;
          const item = walk(descriptor.value, depth + 1);
          if (item === undefined) return undefined;
          output.push(item);
        }
        if (Object.keys(value).length !== value.length) return undefined;
        return output;
      }
      const keys = Object.keys(value);
      if (keys.length > 512 || !add(2 + Math.max(0, keys.length - 1))) return undefined;
      const output: Record<string, JsonValue> = {};
      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !('value' in descriptor)) return undefined;
        const keyBytes = new TextEncoder().encode(JSON.stringify(key)).byteLength + 1;
        if (!add(keyBytes)) return undefined;
        const item = walk(descriptor.value, depth + 1);
        if (item === undefined) return undefined;
        Object.defineProperty(output, key, { value: item, enumerable: true, configurable: true, writable: true });
      }
      return output;
    } finally { ancestors.delete(value); }
  };
  const value = walk(input, 0);
  return value === undefined ? undefined : { value, bytes };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function error(code: NativeInspectionError['code'], message: string, requestId?: string): NativeInspectionError {
  const parsed = NativeInspectionErrorSchema.parse({ schemaVersion: SCHEMA_VERSION, code, message, retryable: false, ...(requestId ? { requestId } : {}) });
  return parsed;
}

function targetMatches(request: NativeInspectionRequest, target: NativeTarget): boolean {
  const keys: ReadonlyArray<keyof NativeTarget> = [
    'schemaVersion', 'projectId', 'sourceArtifactId', 'sourceSha256', 'derivativeArtifactId',
    'derivativeSha256', 'expectedIssuePlanId', 'expectedIssuePlanVersion', 'requestId',
    'opaqueTargetId', 'nativeDocumentId',
  ];
  return keys.every((key) => request[key] === target[key]);
}

export function inspectMockReadOnly(
  inputRequest: unknown,
  inputEnvelope: unknown,
  clock: () => string
): { ok: true; envelope: NativeInspectionEnvelope; digest: string } | { ok: false; error: NativeInspectionError } {
  let normalizedRequest: ReturnType<typeof normalizeJson>;
  try { normalizedRequest = normalizeJson(inputRequest, REQUEST_BYTE_LIMIT); }
  catch { normalizedRequest = undefined; }
  if (!normalizedRequest) {
    let tooLarge = false;
    if (typeof inputRequest === 'string') tooLarge = new TextEncoder().encode(inputRequest).byteLength > REQUEST_BYTE_LIMIT;
    else try {
      if (typeof inputRequest === 'object' && inputRequest !== null && !Array.isArray(inputRequest) && Object.getPrototypeOf(inputRequest) === Object.prototype) {
        for (const key of Object.keys(inputRequest)) {
          const descriptor = Object.getOwnPropertyDescriptor(inputRequest, key);
          if (descriptor && 'value' in descriptor && typeof descriptor.value === 'string' && new TextEncoder().encode(descriptor.value).byteLength > REQUEST_BYTE_LIMIT) tooLarge = true;
        }
      }
    } catch { /* Hostile objects remain invalid requests. */ }
    return { ok: false, error: error(tooLarge ? 'PAYLOAD_TOO_LARGE' : 'INVALID_REQUEST', tooLarge ? 'Request is malformed or exceeds the request limit.' : 'Request must be bounded JSON data.') };
  }
  const rawRequest = normalizedRequest.value;
  if (rawRequest !== null && typeof rawRequest === 'object' && !Array.isArray(rawRequest)) {
    const caps = (rawRequest as Record<string, JsonValue>).capabilities;
    if (Array.isArray(caps) && caps.some((cap) => typeof cap !== 'string' || !REQUEST_CAPABILITIES.has(cap))) {
      return { ok: false, error: error('UNSUPPORTED_CAPABILITY', 'Only known read-only inspection capabilities are supported.') };
    }
  }
  const parsedRequest = NativeInspectionRequestSchema.safeParse(rawRequest);
  if (!parsedRequest.success) return { ok: false, error: error('INVALID_REQUEST', 'Request does not match the bounded inspect-only schema.') };
  const request = parsedRequest.data;
  if (request.nativeDocumentId !== undefined) {
    return { ok: false, error: error('TARGET_UNAVAILABLE', 'Mock inspection cannot bind a native document identifier.', request.requestId) };
  }
  let normalizedEnvelope: ReturnType<typeof normalizeJson>;
  try { normalizedEnvelope = normalizeJson(inputEnvelope, ENVELOPE_BYTE_LIMIT); }
  catch { normalizedEnvelope = undefined; }
  if (!normalizedEnvelope) {
    return { ok: false, error: error('INSPECTION_UNAVAILABLE', 'Inspection envelope is not bounded plain JSON data.', request.requestId) };
  }
  if (normalizedEnvelope.value && typeof normalizedEnvelope.value === 'object' && !Array.isArray(normalizedEnvelope.value)) {
    const rawEnvelope = normalizedEnvelope.value as Record<string, JsonValue>;
    const rawProvenance = rawEnvelope.provenance;
    const rawTarget = rawEnvelope.target;
    const rawEnvelopeRequest = rawEnvelope.request;
    const hasNativeId = (value: JsonValue | undefined): boolean => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, 'nativeDocumentId');
    if (rawProvenance === null || typeof rawProvenance !== 'object' || Array.isArray(rawProvenance) || rawProvenance.kind !== 'mock') {
      return { ok: false, error: error('TARGET_UNAVAILABLE', 'Mock inspection requires mock provenance.', request.requestId) };
    }
    if (hasNativeId(rawTarget) || hasNativeId(rawEnvelopeRequest)) {
      return { ok: false, error: error('TARGET_UNAVAILABLE', 'Mock inspection cannot include a native document identifier.', request.requestId) };
    }
  }
  const parsedEnvelope = safeParseNativeInspectionEnvelope(normalizedEnvelope.value, { maxBytes: ENVELOPE_BYTE_LIMIT });
  if (!parsedEnvelope.success) {
    const tooLarge = parsedEnvelope.error.issues.some((issue) => issue.message.includes('exceeds') || issue.message.includes('byte limit'));
    return { ok: false, error: error(tooLarge ? 'PAYLOAD_TOO_LARGE' : 'INSPECTION_UNAVAILABLE', tooLarge ? 'Inspection envelope exceeds the payload limit.' : 'Injected inspection envelope is invalid.') };
  }
  const source = parsedEnvelope.data;
  if (!targetMatches(request, source.target) || !targetMatches(request, source.request) ||
      request.mode !== source.request.mode || canonical(request.capabilities) !== canonical(source.request.capabilities)) {
    return { ok: false, error: error('IDENTITY_MISMATCH', 'Request identity or capabilities do not match the injected target.', request.requestId) };
  }
  let capturedAt: string;
  try { capturedAt = clock(); }
  catch { return { ok: false, error: error('INSPECTION_UNAVAILABLE', 'Injected clock failed.', request.requestId) }; }
  if (typeof capturedAt !== 'string' || !Number.isFinite(Date.parse(capturedAt))) {
    return { ok: false, error: error('INSPECTION_UNAVAILABLE', 'Injected clock returned an invalid timestamp.', request.requestId) };
  }
  const spreadOrder = new Map(source.spreads.map((spread, index) => [spread.id, index]));
  const envelope: NativeInspectionEnvelope = {
    ...source,
    capturedAt: new Date(capturedAt).toISOString(),
    spreads: [...source.spreads],
    pages: [...source.pages].sort((a, b) => (spreadOrder.get(a.spreadId) ?? Number.MAX_SAFE_INTEGER) - (spreadOrder.get(b.spreadId) ?? Number.MAX_SAFE_INTEGER) || a.index - b.index || compareText(a.id, b.id)),
    objects: [...source.objects].sort((a, b) => compareText(a.id, b.id)),
    frames: [...source.frames].sort((a, b) => compareText(a.id, b.id)),
    stories: [...source.stories].sort((a, b) => compareText(a.id, b.id)),
    styles: [...source.styles].sort((a, b) => compareText(a.id, b.id)),
    fieldAvailability: [...source.fieldAvailability].sort((a, b) => compareText(a.fieldId, b.fieldId) || compareText(a.recordId ?? '', b.recordId ?? '')),
  };
  const { capturedAt: _capturedAt, ...digestEnvelope } = envelope;
  void _capturedAt;
  const digest = createHash('sha256').update(canonical(digestEnvelope)).digest('hex');
  const validated = safeParseNativeInspectionEnvelope(envelope, { maxBytes: ENVELOPE_BYTE_LIMIT });
  if (!validated.success) return { ok: false, error: error('INTERNAL_ERROR', 'Normalized mock inspection failed contract validation.', request.requestId) };
  return { ok: true, envelope: validated.data, digest };
}

const CORE_METADATA_CAPABILITIES = ['inspect-geometry', 'inspect-stories', 'inspect-styles'] as const;

function normalizePlainJsonForMetadata(input: unknown, maxBytes: number): unknown | undefined {
  const ancestors = new Set<object>();
  let nodes = 0;
  let bytes = 0;
  const add = (count: number): boolean => (bytes += count) <= maxBytes;
  const walk = (value: unknown, depth: number): unknown | undefined => {
    if (++nodes > 30_000 || depth > 32) return undefined;
    if (value === null) return add(4) ? null : undefined;
    if (typeof value === 'boolean') return add(value ? 4 : 5) ? value : undefined;
    if (typeof value === 'number') return Number.isFinite(value) && add(String(value).length) ? value : undefined;
    if (typeof value === 'string') return add(new TextEncoder().encode(JSON.stringify(value)).byteLength) ? value : undefined;
    if (typeof value !== 'object' || ancestors.has(value) || Object.getOwnPropertySymbols(value).length) return undefined;
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) return undefined;
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        if (value.length > 10_000 || Object.keys(value).length !== value.length || !add(2 + Math.max(0, value.length - 1))) return undefined;
        const output: unknown[] = [];
        for (let index = 0; index < value.length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
          if (!descriptor || !('value' in descriptor)) return undefined;
          const item = walk(descriptor.value, depth + 1);
          if (item === undefined) return undefined;
          output.push(item);
        }
        return output;
      }
      const keys = Object.keys(value);
      if (keys.length > 512 || !add(2 + Math.max(0, keys.length - 1))) return undefined;
      const output: Record<string, unknown> = {};
      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !('value' in descriptor) || !add(new TextEncoder().encode(JSON.stringify(key)).byteLength + 1)) return undefined;
        const item = walk(descriptor.value, depth + 1);
        if (item === undefined) return undefined;
        Object.defineProperty(output, key, { value: item, enumerable: true, configurable: true, writable: true });
      }
      return output;
    } finally {
      ancestors.delete(value);
    }
  };
  try {
    return walk(input, 0);
  } catch {
    return undefined;
  }
}

function syntheticMetadataFailure(code: NativeInspectionError['code'], message: string, requestId?: string): SyntheticNativeMetadataResult {
  return { ok: false, error: NativeInspectionErrorSchema.parse({ schemaVersion: SCHEMA_VERSION, code, message, retryable: false, ...(requestId ? { requestId } : {}) }) };
}

/**
 * Synthetic-only integration harness. It delegates base target validation to the existing
 * read-only mock, then validates and deterministically orders the added native metadata fields.
 */
export function inspectSyntheticNativeMetadata(
  inputRequest: unknown,
  input: unknown,
  clock: () => string = () => new Date().toISOString(),
): SyntheticNativeMetadataResult {
  const normalizedRequest = normalizePlainJsonForMetadata(inputRequest, 16 * 1024);
  if (normalizedRequest === undefined) return syntheticMetadataFailure('INVALID_REQUEST', 'Request must be bounded plain JSON data.');
  const request = NativeInspectionExtensionRequestSchema.safeParse(normalizedRequest);
  if (!request.success) return syntheticMetadataFailure('INVALID_REQUEST', 'Request does not match the inspect-only schema.');
  const normalizedInput = normalizePlainJsonForMetadata(input, 1024 * 1024);
  if (normalizedInput === undefined || normalizedInput === null || typeof normalizedInput !== 'object' || Array.isArray(normalizedInput)) {
    return syntheticMetadataFailure('INSPECTION_UNAVAILABLE', 'Synthetic metadata envelope must be a plain record.', request.data.requestId);
  }
  const source = normalizedInput as Record<string, unknown>;
  const baseInspection = source.baseInspection as NativeInspectionEnvelope | undefined;
  if (!baseInspection) return syntheticMetadataFailure('INSPECTION_UNAVAILABLE', 'Base inspection is missing.', request.data.requestId);

  const baseRequest = { ...request.data, capabilities: [...request.data.capabilities].filter((capability) => (CORE_METADATA_CAPABILITIES as readonly string[]).includes(capability)) };
  const base = inspectMockReadOnly(baseRequest, baseInspection, clock);
  if (!base.ok) return { ok: false, error: base.error };
  const candidate = {
    ...source,
    requestedCapabilities: request.data.capabilities,
    baseInspection: base.envelope,
    fonts: Array.isArray(source.fonts) ? [...source.fonts].sort((left, right) => compareText(String((left as { id?: unknown })?.id ?? ''), String((right as { id?: unknown })?.id ?? ''))) : source.fonts,
    links: Array.isArray(source.links) ? [...source.links].sort((left, right) => compareText(String((left as { id?: unknown })?.id ?? ''), String((right as { id?: unknown })?.id ?? ''))) : source.links,
    masterOverrides: Array.isArray(source.masterOverrides) ? [...source.masterOverrides].sort((left, right) => compareText(String((left as { objectId?: unknown })?.objectId ?? ''), String((right as { objectId?: unknown })?.objectId ?? ''))) : source.masterOverrides,
  };
  const parsed = safeParseNativeInspectionExtension(candidate);
  if (!parsed.success) return syntheticMetadataFailure('INCOMPLETE_INSPECTION', 'Synthetic metadata failed the strict extension contract.', request.data.requestId);

  const { capturedAt: _capturedAt, ...stableBase } = parsed.data.baseInspection;
  void _capturedAt;
  const digestMaterial = {
    ...parsed.data,
    baseInspection: stableBase,
  };
  const digest = createHash('sha256').update(canonical(digestMaterial)).digest('hex');
  return { ok: true, envelope: parsed.data, digest };
}

export type { NativeInspectionRequest };
