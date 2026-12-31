export const MAX_DECISION_INPUTS = 5000;
export const MIN_DECISION_GROUP_LIMIT = 1;
export const MAX_DECISION_GROUP_LIMIT = 40;

export type IssueDecision = {
  readonly code: string;
  readonly position?: number;
  readonly tool: string;
  readonly count?: number;
  readonly requestId?: string;
};

export type DecisionGroupRow = {
  readonly decision: IssueDecision;
  readonly indices: readonly number[];
  readonly multiplicity: number;
};

export type DecisionGroupsResult = {
  readonly totalGroups: number;
  readonly totalInputs: number;
  readonly nextOffset: number | null;
  readonly rows: readonly DecisionGroupRow[];
};

export type DecisionGroupErrorCode =
  'INVALID_DECISIONS' | 'TOO_MANY_DECISIONS' | 'INVALID_DECISION_ITEM' | 'INVALID_OFFSET' | 'INVALID_LIMIT';

export class DecisionGroupError extends Error {
  readonly code: DecisionGroupErrorCode;

  constructor(code: DecisionGroupErrorCode, message: string) {
    super(message);
    this.name = 'DecisionGroupError';
    this.code = code;
  }
}

const ALLOWED_DECISION_KEYS = new Set<string | symbol>(['code', 'tool', 'position', 'count', 'requestId']);
const MAX_ERROR_KEY_PREVIEW = 64;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeNonNegativeSafeInteger(
  value: unknown,
  label: string,
  errorCode: DecisionGroupErrorCode,
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new DecisionGroupError(errorCode, `${label} must be a safe nonnegative integer`);
  }
  return value === 0 ? 0 : value;
}

function getOwnDataProperty(record: Record<string, unknown>, key: string, index: number): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor) {
    return undefined;
  }
  if ('get' in descriptor || 'set' in descriptor) {
    throw new DecisionGroupError(
      'INVALID_DECISION_ITEM',
      `Decision at index ${index} property "${key}" must be a plain data property`,
    );
  }
  return descriptor.value;
}

function formatKeyForError(key: string | symbol): string {
  const text = String(key);
  const truncated = text.length > MAX_ERROR_KEY_PREVIEW ? `${text.slice(0, MAX_ERROR_KEY_PREVIEW)}...` : text;
  return JSON.stringify(truncated);
}

function normalizeDecision(raw: unknown, index: number): IssueDecision {
  if (!isPlainObject(raw)) {
    throw new DecisionGroupError('INVALID_DECISION_ITEM', `Decision at index ${index} must be a plain object`);
  }

  for (const key of Reflect.ownKeys(raw)) {
    if (!ALLOWED_DECISION_KEYS.has(key)) {
      throw new DecisionGroupError(
        'INVALID_DECISION_ITEM',
        `Decision at index ${index} contains unexpected property ${formatKeyForError(key)}`,
      );
    }
  }

  const code = requiredText(raw, index, 'code');
  const tool = requiredText(raw, index, 'tool');
  const position = optionalNumber(raw, index, 'position');
  const count = optionalNumber(raw, index, 'count');
  const rawRequestId = getOwnDataProperty(raw, 'requestId', index);
  if (rawRequestId !== undefined && typeof rawRequestId !== 'string')
    throw new DecisionGroupError('INVALID_DECISION_ITEM', 'Invalid requestId');
  const requestId = rawRequestId;
  const normalized: {
    code: string;
    tool: string;
    position?: number;
    count?: number;
    requestId?: string;
  } = { code, tool };

  if (position !== undefined) normalized.position = position;
  if (count !== undefined) normalized.count = count;
  if (requestId !== undefined) normalized.requestId = requestId;

  return Object.freeze(normalized);
}

/**
 * Length-prefixed canonical key over all 5 Decision fields.
 * Injection holds for arbitrary UTF-16 strings (including delimiters, NULs, and lone surrogates)
 * without JSON escaping amplification or prototype-method hazards.
 */
function buildDecisionKey(decision: IssueDecision): string {
  const positionPart = decision.position === undefined ? 'U' : `N${decision.position}`;
  const countPart = decision.count === undefined ? 'U' : `N${decision.count}`;
  const requestPart =
    decision.requestId === undefined ? 'U' : `S${decision.requestId.length}:${decision.requestId}`;

  return `S${decision.code.length}:${decision.code}|S${decision.tool.length}:${decision.tool}|${positionPart}|${countPart}|${requestPart}`;
}

type GroupAccumulator = {
  readonly decision: IssueDecision;
  readonly indices: number[];
};

export function groupIssueDecisions(
  decisions: readonly IssueDecision[],
  offset: number,
  limit: number,
): DecisionGroupsResult {
  if (!Array.isArray(decisions)) {
    throw new DecisionGroupError('INVALID_DECISIONS', 'decisions must be an array');
  }

  const totalInputs = decisions.length;
  if (totalInputs > MAX_DECISION_INPUTS) {
    throw new DecisionGroupError(
      'TOO_MANY_DECISIONS',
      `decisions length ${totalInputs} exceeds maximum of ${MAX_DECISION_INPUTS}`,
    );
  }

  const normalizedOffset = normalizeNonNegativeSafeInteger(offset, 'offset', 'INVALID_OFFSET');
  if (!Number.isSafeInteger(limit) || !withinGroupLimit(limit)) {
    throw new DecisionGroupError(
      'INVALID_LIMIT',
      `limit must be a safe integer between ${MIN_DECISION_GROUP_LIMIT} and ${MAX_DECISION_GROUP_LIMIT}`,
    );
  }

  const groupsByKey = collectGroups(decisions);
  const totalGroups = groupsByKey.size;

  const end = normalizedOffset + limit;
  const nextOffset = end < totalGroups ? end : null;
  const rows = [...groupsByKey.values()].slice(normalizedOffset, end).map((group) =>
    Object.freeze({
      decision: group.decision,
      indices: Object.freeze(group.indices),
      multiplicity: group.indices.length,
    }),
  );
  return Object.freeze({
    totalGroups,
    totalInputs,
    nextOffset,
    rows: Object.freeze(rows),
  });
}

function collectGroups(decisions: readonly IssueDecision[]) {
  const totalInputs = decisions.length;
  const groupsByKey = new Map<string, GroupAccumulator>();

  for (let index = 0; index < totalInputs; index += 1) {
    const elementDescriptor = Object.getOwnPropertyDescriptor(decisions, index);
    if (!elementDescriptor) {
      throw new DecisionGroupError('INVALID_DECISION_ITEM', `Decision at index ${index} is missing`);
    }
    if ('get' in elementDescriptor || 'set' in elementDescriptor) {
      throw new DecisionGroupError(
        'INVALID_DECISION_ITEM',
        `Decision at index ${index} must be a plain array data element`,
      );
    }

    const normalized = normalizeDecision(elementDescriptor.value, index);
    const key = buildDecisionKey(normalized);
    const existing = groupsByKey.get(key);
    if (existing) {
      existing.indices.push(index);
    } else {
      groupsByKey.set(key, { decision: normalized, indices: [index] });
    }
  }

  return groupsByKey;
}
function optionalNumber(raw: Record<string, unknown>, index: number, key: string) {
  const value = getOwnDataProperty(raw, key, index);
  return value === undefined ? undefined : normalizeNonNegativeSafeInteger(value, key, 'INVALID_DECISION_ITEM');
}

function requiredText(raw: Record<string, unknown>, index: number, key: string) {
  const value = getOwnDataProperty(raw, key, index);
  if (typeof value !== 'string' || !value.trim())
    throw new DecisionGroupError('INVALID_DECISION_ITEM', 'Missing ' + key);
  return value;
}

function withinGroupLimit(limit: number) {
  return limit >= MIN_DECISION_GROUP_LIMIT && limit <= MAX_DECISION_GROUP_LIMIT;
}
