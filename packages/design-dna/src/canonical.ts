import { createHash } from 'node:crypto';

/**
 * Deterministic epoch used as the default timestamp for repeatable offline
 * Design DNA extractions when callers do not supply an explicit timestamp.
 */
export const DETERMINISTIC_EXTRACTION_TIMESTAMP = '1970-01-01T00:00:00.000Z';

/**
 * Recursively normalizes values with sorted object keys (preserving array order)
 * to match C-FW-0.4.2 canonicalization ("recursive-sorted-keys-compact-json-utf8").
 */
export function canonicalizeDesignDnaValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeDesignDnaValue);
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeDesignDnaValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalDesignDnaJson(value: unknown): string {
  return JSON.stringify(canonicalizeDesignDnaValue(value));
}

export function computeDesignDnaSha256(value: unknown): string {
  return createHash('sha256').update(canonicalDesignDnaJson(value), 'utf8').digest('hex');
}
