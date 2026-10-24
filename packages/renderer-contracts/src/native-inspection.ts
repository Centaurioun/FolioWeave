import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  NativeInspectionEnvelopeSchema,
  NativeInspectionErrorSchema,
  NativeInspectionRequestSchema,
  SCHEMA_VERSION,
  type NativeInspectionEnvelope,
  type NativeInspectionError,
} from '../../contracts/src/index.ts';
import { inspectMockReadOnly } from '../../native-bridge/src/mock-readonly.ts';

export const NATIVE_INSPECTION_CAPABILITIES = Object.freeze([
  'inspect-geometry',
  'inspect-stories',
  'inspect-styles',
  'inspect-fonts',
  'inspect-links',
  'inspect-master-overrides',
] as const);
const CORE_CAPABILITIES = ['inspect-geometry', 'inspect-stories', 'inspect-styles'] as const;

export const NativeInspectionExtensionRequestSchema = NativeInspectionRequestSchema.extend({
  capabilities: z.array(z.enum(NATIVE_INSPECTION_CAPABILITIES)).min(3).max(NATIVE_INSPECTION_CAPABILITIES.length),
}).strict().superRefine((request, ctx) => {
  for (const capability of CORE_CAPABILITIES) {
    if (!request.capabilities.includes(capability)) {
      ctx.addIssue({ code: 'custom', path: ['capabilities'], message: `Core capability ${capability} is required for the normalized inspection.` });
    }
  }
});

/** A value is present only when its measurement status is `measured`. */
export const NativeInspectionObservationSchema = z.object({
  status: z.enum(['measured', 'unknown', 'unsupported', 'not-measured']),
  value: z.union([z.string().min(1).max(256), z.boolean()]).optional(),
}).strict().superRefine((observation, ctx) => {
  if ((observation.status === 'measured') !== Object.prototype.hasOwnProperty.call(observation, 'value')) {
    ctx.addIssue({ code: 'custom', message: 'Only measured observations may contain a value.' });
  }
});

export const NativeFontUsageSchema = z.object({
  id: z.string().min(1).max(256),
  frameId: z.string().min(1).max(256),
  family: NativeInspectionObservationSchema,
  postScriptName: NativeInspectionObservationSchema,
  availability: z.enum(['available', 'missing', 'substituted', 'unknown', 'unsupported', 'not-measured']),
}).strict();

export const NativeLinkedAssetSchema = z.object({
  id: z.string().min(1).max(256),
  objectId: z.string().min(1).max(256),
  resourceKind: z.enum(['placed-image', 'placed-document', 'other']),
  state: z.enum(['linked', 'embedded', 'missing', 'out-of-date', 'unknown', 'unsupported', 'not-measured']),
}).strict();

export const NativeMasterOverrideSchema = z.object({
  objectId: z.string().min(1).max(256),
  masterItemId: NativeInspectionObservationSchema,
  masterPageId: NativeInspectionObservationSchema,
  state: z.enum(['override', 'inherited', 'master-only', 'unknown', 'unsupported', 'not-measured']),
}).strict();

/**
 * Additive G1 metadata extension kept outside shared domain contracts until coordinator review.
 * `host-reported-untrusted` is a shape label only; it is never a native attestation.
 */
export const NativeInspectionExtensionSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  provenance: z.enum(['synthetic', 'host-reported-untrusted']),
  requestedCapabilities: z.array(z.enum(NATIVE_INSPECTION_CAPABILITIES)).min(3).max(NATIVE_INSPECTION_CAPABILITIES.length),
  baseInspection: NativeInspectionEnvelopeSchema,
  fonts: z.array(NativeFontUsageSchema).max(10_000),
  links: z.array(NativeLinkedAssetSchema).max(10_000),
  masterOverrides: z.array(NativeMasterOverrideSchema).max(10_000),
}).strict().superRefine((envelope, ctx) => {
  const frameIds = new Set(envelope.baseInspection.frames.map((frame) => frame.id));
  const objectIds = new Set(envelope.baseInspection.objects.map((object) => object.id));
  const pageIds = new Set(envelope.baseInspection.pages.map((page) => page.id));
  const fontIds = new Set<string>();
  const linkIds = new Set<string>();
  const overriddenObjects = new Set<string>();
  const requestedCore = envelope.requestedCapabilities.filter((capability) => (CORE_CAPABILITIES as readonly string[]).includes(capability)).sort();
  const baseCore = [...envelope.baseInspection.request.capabilities].sort();
  if (requestedCore.length !== CORE_CAPABILITIES.length || requestedCore.some((capability, index) => capability !== baseCore[index])) {
    ctx.addIssue({ code: 'custom', path: ['requestedCapabilities'], message: 'The base inspection must bind the full core capability set.' });
  }

  if (envelope.provenance === 'synthetic') {
    if (envelope.baseInspection.provenance.kind !== 'mock' || envelope.baseInspection.target.nativeDocumentId !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['provenance'], message: 'Synthetic metadata must retain mock provenance and omit native document identity.' });
    }
  } else if (envelope.baseInspection.provenance.kind !== 'host-observed' || !envelope.baseInspection.target.nativeDocumentId) {
    ctx.addIssue({ code: 'custom', path: ['provenance'], message: 'Host-reported metadata requires a host-observed envelope and exact native document ID.' });
  }

  envelope.fonts.forEach((font, index) => {
    if (!frameIds.has(font.frameId)) ctx.addIssue({ code: 'custom', path: ['fonts', index, 'frameId'], message: 'Font usage references an unknown frame.' });
    if (fontIds.has(font.id)) ctx.addIssue({ code: 'custom', path: ['fonts', index, 'id'], message: 'Font usage IDs must be unique.' });
    fontIds.add(font.id);
  });
  envelope.links.forEach((link, index) => {
    if (!objectIds.has(link.objectId)) ctx.addIssue({ code: 'custom', path: ['links', index, 'objectId'], message: 'Linked asset references an unknown object.' });
    if (linkIds.has(link.id)) ctx.addIssue({ code: 'custom', path: ['links', index, 'id'], message: 'Linked asset IDs must be unique.' });
    linkIds.add(link.id);
  });
  envelope.masterOverrides.forEach((override, index) => {
    if (!objectIds.has(override.objectId)) ctx.addIssue({ code: 'custom', path: ['masterOverrides', index, 'objectId'], message: 'Master override references an unknown object.' });
    if (overriddenObjects.has(override.objectId)) ctx.addIssue({ code: 'custom', path: ['masterOverrides', index, 'objectId'], message: 'An object may have only one master relationship record.' });
    overriddenObjects.add(override.objectId);
    if (override.masterItemId.status === 'measured' && !objectIds.has(String(override.masterItemId.value))) {
      ctx.addIssue({ code: 'custom', path: ['masterOverrides', index, 'masterItemId'], message: 'Measured master item references an unknown object.' });
    }
    if (override.masterPageId.status === 'measured' && !pageIds.has(String(override.masterPageId.value))) {
      ctx.addIssue({ code: 'custom', path: ['masterOverrides', index, 'masterPageId'], message: 'Measured master page references an unknown page.' });
    }
  });
});

export type NativeInspectionExtension = z.infer<typeof NativeInspectionExtensionSchema>;
export type NativeInspectionObservation = z.infer<typeof NativeInspectionObservationSchema>;
export type NativeFontUsage = z.infer<typeof NativeFontUsageSchema>;
export type NativeLinkedAsset = z.infer<typeof NativeLinkedAssetSchema>;
export type NativeMasterOverride = z.infer<typeof NativeMasterOverrideSchema>;

export function safeParseNativeInspectionExtension(
  input: unknown,
  maxBytes = 1024 * 1024,
): ReturnType<typeof NativeInspectionExtensionSchema.safeParse> {
  const normalized = normalizePlainJson(input, maxBytes);
  if (normalized === undefined) {
    return NativeInspectionExtensionSchema.safeParse(null);
  }
  return NativeInspectionExtensionSchema.safeParse(normalized);
}

export type SyntheticNativeMetadataResult =
  | { readonly ok: true; readonly envelope: NativeInspectionExtension; readonly digest: string }
  | { readonly ok: false; readonly error: NativeInspectionError };

const compareText = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;

function normalizePlainJson(input: unknown, maxBytes: number): unknown | undefined {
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

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function failure(code: NativeInspectionError['code'], message: string, requestId?: string): SyntheticNativeMetadataResult {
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
  const normalizedRequest = normalizePlainJson(inputRequest, 16 * 1024);
  if (normalizedRequest === undefined) return failure('INVALID_REQUEST', 'Request must be bounded plain JSON data.');
  const request = NativeInspectionExtensionRequestSchema.safeParse(normalizedRequest);
  if (!request.success) return failure('INVALID_REQUEST', 'Request does not match the inspect-only schema.');
  const normalizedInput = normalizePlainJson(input, 1024 * 1024);
  if (normalizedInput === undefined || normalizedInput === null || typeof normalizedInput !== 'object' || Array.isArray(normalizedInput)) {
    return failure('INSPECTION_UNAVAILABLE', 'Synthetic metadata envelope must be a plain record.', request.data.requestId);
  }
  const source = normalizedInput as Record<string, unknown>;
  const baseInspection = source.baseInspection as NativeInspectionEnvelope | undefined;
  if (!baseInspection) return failure('INSPECTION_UNAVAILABLE', 'Base inspection is missing.', request.data.requestId);

  const baseRequest = { ...request.data, capabilities: [...request.data.capabilities].filter((capability) => (CORE_CAPABILITIES as readonly string[]).includes(capability)) };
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
  if (!parsed.success) return failure('INCOMPLETE_INSPECTION', 'Synthetic metadata failed the strict extension contract.', request.data.requestId);

  const { capturedAt: _capturedAt, ...stableBase } = parsed.data.baseInspection;
  void _capturedAt;
  const digestMaterial = {
    ...parsed.data,
    baseInspection: stableBase,
  };
  const digest = createHash('sha256').update(canonical(digestMaterial)).digest('hex');
  return { ok: true, envelope: parsed.data, digest };
}
