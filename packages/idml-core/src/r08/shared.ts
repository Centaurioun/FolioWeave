import type { IdmlValidationFinding } from '../../../contracts/src/index.ts';

export interface BoundsBox {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

export interface IdmlMarginsPt {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export type AddFindingFn = (
  severity: IdmlValidationFinding['severity'],
  code: IdmlValidationFinding['code'],
  message: string,
  targetId?: string,
  filePath?: string
) => void;

export interface StoryReferenceMaps {
  readonly docStoryToFramesMap: Map<string, Set<string>>;
  readonly docStoryToSpreadsMap: Map<string, Set<string>>;
  readonly visibleDocStoryToFramesMap: Map<string, Set<string>>;
  readonly masterStoryToFramesMap: Map<string, Set<string>>;
  readonly masterStoryToSpreadsMap: Map<string, Set<string>>;
}

export function createFindingRecorder(): {
  findings: IdmlValidationFinding[];
  addFinding: AddFindingFn;
} {
  const findings: IdmlValidationFinding[] = [];
  let findingCounter = 1;
  const addFinding: AddFindingFn = (severity, code, message, targetId, filePath) => {
    findings.push({
      findingId: `finding-${findingCounter++}`,
      severity,
      code,
      message,
      targetId,
      filePath,
    });
  };
  return { findings, addFinding };
}

export function toArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

export function isVisibleAttribute(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  return false;
}

function parseMarginSide(raw: unknown): number | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export function parseMarginPreference(node: unknown): IdmlMarginsPt | null {
  const entry = toArray(node)[0];
  if (!entry || typeof entry !== 'object') return null;
  const record = entry as Record<string, unknown>;
  const top = parseMarginSide(record['@_Top']);
  const right = parseMarginSide(record['@_Right']);
  const bottom = parseMarginSide(record['@_Bottom']);
  const left = parseMarginSide(record['@_Left']);
  if (top === null || right === null || bottom === null || left === null) return null;
  return { top, right, bottom, left };
}
