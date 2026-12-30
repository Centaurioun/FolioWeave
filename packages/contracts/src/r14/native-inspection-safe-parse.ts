import { z } from 'zod';
import { NativeInspectionEnvelopeSchema } from './native-inspection-validation.ts';

const TWO_BYTE_ESCAPE_CODES = new Set([0x22, 0x5c, 0x08, 0x09, 0x0a, 0x0c, 0x0d]);

function boundedEnumerableKeys(value: object, limit: number): string[] | undefined {
  const keys: string[] = [];
  for (const key in value) {
    keys.push(key);
    if (keys.length > limit) return undefined;
  }
  return keys;
}

function isValidSurrogatePair(value: string, index: number, code: number): boolean {
  if (code < 0xd800 || code > 0xdbff || index + 1 >= value.length) return false;
  const nextCode = value.charCodeAt(index + 1);
  return nextCode >= 0xdc00 && nextCode <= 0xdfff;
}

function measureCodeUnitBytes(value: string, index: number, code: number): { bytes: number; skipNext: boolean } {
  if (TWO_BYTE_ESCAPE_CODES.has(code)) return { bytes: 2, skipNext: false };
  if (code < 0x20) return { bytes: 6, skipNext: false };
  if (code < 0x80) return { bytes: 1, skipNext: false };
  if (code < 0x800) return { bytes: 2, skipNext: false };
  if (isValidSurrogatePair(value, index, code)) return { bytes: 4, skipNext: true };
  if (code >= 0xd800 && code <= 0xdfff) return { bytes: 6, skipNext: false };
  return { bytes: 3, skipNext: false };
}

function measureJsonStringBytes(value: string, maxBytes: number): number {
  if (value.length > maxBytes) return maxBytes + 1;
  let bytes = 2;
  for (let i = 0; i < value.length; i += 1) {
    const step = measureCodeUnitBytes(value, i, value.charCodeAt(i));
    bytes += step.bytes;
    if (step.skipNext) i += 1;
    if (bytes > maxBytes) return maxBytes + 1;
  }
  return bytes;
}

interface JsonWalkState {
  readonly maxBytes: number;
  readonly rejectObject?: (value: object) => boolean;
  readonly ancestors: Set<object>;
  readonly stack: Array<{ value: unknown; depth: number; exit?: boolean; weight?: number }>;
  serializedBytes: number;
}

function readOwnDataProperty(value: object, key: string): { ok: true; value: unknown } | { ok: false } {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !('value' in descriptor)) return { ok: false };
  return { ok: true, value: descriptor.value };
}

function pushBoundedArrayChildren(value: unknown[], depth: number, state: JsonWalkState): boolean {
  if (value.length > 10000) return false;
  const keys = boundedEnumerableKeys(value, 10000) ?? [];
  if (keys.length !== value.length || keys.some((key, index) => key !== String(index))) return false;
  state.serializedBytes += 2 + Math.max(0, keys.length - 1);
  if (state.serializedBytes > state.maxBytes) return false;
  for (let i = keys.length - 1; i >= 0; i -= 1) {
    const prop = readOwnDataProperty(value, keys[i]!);
    if (!prop.ok) return false;
    state.stack.push({ value: prop.value, depth: depth + 1 });
  }
  return true;
}

function pushBoundedObjectChildren(value: object, depth: number, state: JsonWalkState): boolean {
  if (Object.getPrototypeOf(value) !== Object.prototype) return false;
  const boundedKeys = boundedEnumerableKeys(value, 512);
  if (!boundedKeys || boundedKeys.length > 512) return false;
  state.serializedBytes += 2 + Math.max(0, boundedKeys.length - 1);
  if (state.serializedBytes > state.maxBytes) return false;
  for (let i = boundedKeys.length - 1; i >= 0; i -= 1) {
    const key = boundedKeys[i]!;
    const prop = readOwnDataProperty(value, key);
    if (!prop.ok) return false;
    state.serializedBytes += measureJsonStringBytes(key, state.maxBytes) + 1;
    if (state.serializedBytes > state.maxBytes) return false;
    state.stack.push({ value: prop.value, depth: depth + 1 });
  }
  return true;
}

function accountPrimitiveBytes(value: unknown, state: JsonWalkState): 'handled' | 'invalid' | 'composite' {
  if (value === null) {
    state.serializedBytes += 4;
    return 'handled';
  }
  if (typeof value === 'string') {
    state.serializedBytes += measureJsonStringBytes(value, state.maxBytes);
    return state.serializedBytes > state.maxBytes ? 'invalid' : 'handled';
  }
  if (typeof value === 'boolean') {
    state.serializedBytes += value ? 4 : 5;
    return 'handled';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'invalid';
    state.serializedBytes += String(value).length;
    return 'handled';
  }
  return typeof value === 'object' ? 'composite' : 'invalid';
}

function enterCompositeValue(value: object, depth: number, state: JsonWalkState): boolean {
  if (state.ancestors.has(value) || state.rejectObject?.(value)) return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  state.ancestors.add(value);
  state.stack.push({ value, depth, exit: true });
  return Array.isArray(value)
    ? pushBoundedArrayChildren(value, depth, state)
    : pushBoundedObjectChildren(value, depth, state);
}

function inspectBoundedAcyclicJsonValue(
  root: unknown,
  maxBytes: number,
  rejectObject?: (value: object) => boolean,
): boolean {
  const state: JsonWalkState = {
    maxBytes,
    rejectObject,
    ancestors: new Set<object>(),
    stack: [{ value: root, depth: 0 }],
    serializedBytes: 0,
  };
  let visited = 0;
  while (state.stack.length > 0) {
    const entry = state.stack.pop()!;
    if (entry.exit) {
      state.ancestors.delete(entry.value as object);
      continue;
    }
    if (entry.weight) state.serializedBytes += entry.weight;
    if (++visited > 250000 || entry.depth > 32 || state.serializedBytes > state.maxBytes) return false;
    const kind = accountPrimitiveBytes(entry.value, state);
    if (kind === 'handled') continue;
    if (kind === 'invalid' || !enterCompositeValue(entry.value as object, entry.depth, state)) return false;
  }
  return true;
}

export function safeParseNativeInspectionEnvelope(
  input: unknown,
  options: { maxBytes?: number; rejectObject?: (value: object) => boolean } = {}
): ReturnType<typeof NativeInspectionEnvelopeSchema.safeParse> {
  const failure = (message: string) => ({
    success: false as const,
    error: new z.ZodError([{ code: 'custom' as const, path: [], message }]),
  }) as ReturnType<typeof NativeInspectionEnvelopeSchema.safeParse>;
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 5 * 1024 * 1024) {
    return failure('Invalid envelope byte limit.');
  }
  try {
    if (!inspectBoundedAcyclicJsonValue(input, maxBytes, options.rejectObject)) {
      return failure('Envelope must be acyclic JSON data.');
    }
  } catch {
    return failure('Envelope must be acyclic JSON data.');
  }
  let serialized: string;
  try { serialized = JSON.stringify(input); }
  catch { return failure('Envelope is not serializable JSON.'); }
  if (new TextEncoder().encode(serialized).byteLength > maxBytes) return failure('Envelope exceeds the serialized UTF-8 byte limit.');
  try { return NativeInspectionEnvelopeSchema.safeParse(JSON.parse(serialized)); }
  catch { return failure('Envelope JSON normalization failed.'); }
}
