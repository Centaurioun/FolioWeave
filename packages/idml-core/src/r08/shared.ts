import type { IdmlValidationFinding } from '../../../contracts/src/r14/idml-inspection.ts';

export interface BoundsBox {
  top: number;
  left: number;
  bottom: number;
  right: number;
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
