import { z } from 'zod';
import { NativeInspectionEnvelopeSchema } from './native-inspection-validation.ts';

function boundedEnumerableKeys(value: object, limit: number): string[] | undefined {
  const keys: string[] = [];
  for (const key in value) {
    keys.push(key);
    if (keys.length > limit) return undefined;
  }
  return keys;
}

function measureJsonStringBytes(value: string, maxBytes: number): number {
  if (value.length > maxBytes) return maxBytes + 1;
  let bytes = 2;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) bytes += 2;
    else if (code < 0x20) bytes += 6;
    else if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length && value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i += 1; }
    else if (code >= 0xd800 && code <= 0xdfff) bytes += 6;
    else bytes += 3;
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

function pushBoundedArrayChildren(value: unknown[], depth: number, state: JsonWalkState): boolean {
  if (value.length > 10000) return false;
  const keys = boundedEnumerableKeys(value, 10000) ?? [];
  if (keys.length !== value.length) return false;
  if (keys.some((key, index) => key !== String(index))) return false;
  state.serializedBytes += 2 + Math.max(0, keys.length - 1);
  if (state.serializedBytes > state.maxBytes) return false;
  for (let i = keys.length - 1; i >= 0; i -= 1) {
    const key = keys[i]!;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) return false;
    state.stack.push({ value: descriptor.value, depth: depth + 1 });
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
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) return false;
    state.serializedBytes += measureJsonStringBytes(key, state.maxBytes) + 1;
    if (state.serializedBytes > state.maxBytes) return false;
    state.stack.push({ value: descriptor.value, depth: depth + 1 });
  }
  return true;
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
    const value = entry.value;
    if (entry.exit) { state.ancestors.delete(value as object); continue; }
    if (entry.weight) state.serializedBytes += entry.weight;
    if (++visited > 250000 || entry.depth > 32 || state.serializedBytes > state.maxBytes) return false;
    if (value === null) { state.serializedBytes += 4; continue; }
    if (typeof value === 'string') {
      state.serializedBytes += measureJsonStringBytes(value, state.maxBytes);
      if (state.serializedBytes > state.maxBytes) return false;
      continue;
    }
    if (typeof value === 'boolean') { state.serializedBytes += value ? 4 : 5; continue; }
    if (typeof value === 'number') { if (!Number.isFinite(value)) return false; state.serializedBytes += String(value).length; continue; }
    if (typeof value !== 'object' || state.ancestors.has(value)) return false;
    if (state.rejectObject?.(value)) return false;
    if (Object.getOwnPropertySymbols(value).length > 0) return false;
    state.ancestors.add(value);
    state.stack.push({ value, depth: entry.depth, exit: true });
    const ok = Array.isArray(value)
      ? pushBoundedArrayChildren(value, entry.depth, state)
      : pushBoundedObjectChildren(value, entry.depth, state);
    if (!ok) return false;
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
