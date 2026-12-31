export type ObservationSource = 'editor' | 'render' | null;

export interface FolioPageInput {
  readonly physicalPage: number;
  readonly nativeLabel: string | null;
  readonly printedObservation: string | null;
  readonly observationSource: ObservationSource;
  readonly expectedHidden: boolean;
}

export interface TocRowInput {
  readonly position: number;
  readonly physicalPage: number;
  readonly label: string;
}

export type FolioReviewFindingCode =
  | 'UNVERIFIED_OBSERVATION'
  | 'MISSING_NATIVE_LABEL'
  | 'MISSING_PRINTED_FOLIO'
  | 'UNEXPECTED_VISIBLE_FOLIO'
  | 'PRINTED_NATIVE_MISMATCH'
  | 'AMBIGUOUS_REPEATED_NATIVE_LABEL'
  | 'AMBIGUOUS_REPEATED_PRINTED_LABEL'
  | 'TOC_INVALID_REFERENCE'
  | 'TOC_MISSING_LABEL'
  | 'TOC_UNVERIFIED_OBSERVATION'
  | 'TOC_NATIVE_MISMATCH'
  | 'TOC_PRINTED_MISMATCH';

export interface FolioReviewFinding {
  readonly code: FolioReviewFindingCode;
  readonly physicalPage: number;
  readonly position: number | null;
}

export interface FolioReviewSummary {
  readonly pageCount: number;
  readonly tocRowCount: number;
  readonly observedPageCount: number;
  readonly unverifiedPageCount: number;
  readonly findingCount: number;
  readonly hasUnverifiedObservations: boolean;
}

export interface FolioReviewResult {
  readonly findings: readonly FolioReviewFinding[];
  readonly summary: FolioReviewSummary;
}

const MAX_PAGES = 10_000;
const MAX_TOC_ROWS = 1_000;
const MAX_LABEL_LENGTH = 128;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;

const FINDING_CODE_ORDER: Readonly<Record<FolioReviewFindingCode, number>> = {
  UNVERIFIED_OBSERVATION: 1,
  MISSING_NATIVE_LABEL: 2,
  MISSING_PRINTED_FOLIO: 3,
  UNEXPECTED_VISIBLE_FOLIO: 4,
  PRINTED_NATIVE_MISMATCH: 5,
  AMBIGUOUS_REPEATED_NATIVE_LABEL: 6,
  AMBIGUOUS_REPEATED_PRINTED_LABEL: 7,
  TOC_INVALID_REFERENCE: 8,
  TOC_MISSING_LABEL: 9,
  TOC_UNVERIFIED_OBSERVATION: 10,
  TOC_NATIVE_MISMATCH: 11,
  TOC_PRINTED_MISMATCH: 12,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function getOwnProperty(record: Record<string, unknown>, key: string, errorCode: string): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  if (!property || !('value' in property)) {
    throw new Error(errorCode);
  }
  return property.value;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function validateNullableLabel(value: unknown, errorCode: string): string | null {
  return value === null ? null : validateRequiredLabel(value, errorCode);
}
function validateRequiredLabel(value: unknown, errorCode: string): string {
  if (typeof value !== 'string' || !validLabel(value)) {
    throw new Error(errorCode);
  }
  return value;
}

function validateObservationSource(value: unknown): ObservationSource {
  if (value === null || isSource(value)) {
    return value;
  }
  throw new Error('INVALID_OBSERVATION_SOURCE');
}

function hasText(value: string | null): value is string {
  return value !== null && value.trim().length > 0;
}

function parsePages(pages: readonly FolioPageInput[]): readonly FolioPageInput[] {
  if (!Array.isArray(pages)) {
    throw new Error('INVALID_PAGES_INPUT');
  }
  if (pages.length > MAX_PAGES) {
    throw new Error('TOO_MANY_PAGES');
  }

  const seenPhysicalPages = new Set<number>();
  const validated: FolioPageInput[] = [];

  for (const raw of pages) {
    if (!isPlainObject(raw)) {
      throw new Error('INVALID_PAGE_RECORD');
    }
    const physicalPage = readPhysicalPages(raw, seenPhysicalPages);
    const nativeLabel = validateNullableLabel(
      getOwnProperty(raw, 'nativeLabel', 'INVALID_NATIVE_LABEL'),
      'INVALID_NATIVE_LABEL',
    );
    const printedObservation = validateNullableLabel(
      getOwnProperty(raw, 'printedObservation', 'INVALID_PRINTED_OBSERVATION'),
      'INVALID_PRINTED_OBSERVATION',
    );
    const observationSource = validateObservationSource(
      getOwnProperty(raw, 'observationSource', 'INVALID_OBSERVATION_SOURCE'),
    );

    if (observationSource === null && printedObservation !== null) {
      throw new Error('UNATTRIBUTED_PRINTED_OBSERVATION');
    }
    const expectedHidden = getOwnProperty(raw, 'expectedHidden', 'INVALID_EXPECTED_HIDDEN');
    if (typeof expectedHidden !== 'boolean') {
      throw new Error('INVALID_EXPECTED_HIDDEN');
    }

    validated.push({
      physicalPage,
      nativeLabel,
      printedObservation,
      observationSource,
      expectedHidden,
    });
  }

  return validated;
}

function parseTocRows(toc: readonly TocRowInput[]): readonly TocRowInput[] {
  if (!Array.isArray(toc)) {
    throw new Error('INVALID_TOC_INPUT');
  }
  if (toc.length > MAX_TOC_ROWS) {
    throw new Error('TOO_MANY_TOC_ROWS');
  }

  const seenPositions = new Set<number>();
  const validated: TocRowInput[] = [];

  for (const raw of toc) {
    if (!isPlainObject(raw)) {
      throw new Error('INVALID_TOC_RECORD');
    }
    const position = readPositions(raw, seenPositions);
    const physicalPage = getOwnProperty(raw, 'physicalPage', 'INVALID_TOC_PHYSICAL_PAGE_INDEX');
    if (!isPositiveSafeInt(physicalPage)) {
      throw new Error('INVALID_TOC_PHYSICAL_PAGE_INDEX');
    }

    const label = validateRequiredLabel(getOwnProperty(raw, 'label', 'INVALID_TOC_LABEL'), 'INVALID_TOC_LABEL');

    validated.push({
      position,
      physicalPage,
      label,
    });
  }

  return validated;
}

function trackLabelOccurrence(map: Map<string, number[]>, label: string, physicalPage: number): void {
  const existing = map.get(label);
  if (existing) {
    existing.push(physicalPage);
  } else {
    map.set(label, [physicalPage]);
  }
}

function compareFindings(a: FolioReviewFinding, b: FolioReviewFinding): number {
  if (a.physicalPage !== b.physicalPage) {
    return a.physicalPage - b.physicalPage;
  }
  const posA = a.position ?? 0;
  const posB = b.position ?? 0;
  if (posA !== posB) {
    return posA - posB;
  }
  return FINDING_CODE_ORDER[a.code] - FINDING_CODE_ORDER[b.code];
}

export function reviewFolios(pages: readonly FolioPageInput[], toc: readonly TocRowInput[]): FolioReviewResult {
  const validatedPages = parsePages(pages);
  const validatedToc = parseTocRows(toc);

  const pageByPhysical = new Map<number, FolioPageInput>();
  const nativeLabelPages = new Map<string, number[]>();
  const printedLabelPages = new Map<string, number[]>();
  const findings: FolioReviewFinding[] = [];

  const unverifiedPageCount = validatedPages.filter((p) => p.observationSource === null).length;
  const observedPageCount = validatedPages.length - unverifiedPageCount;
  for (const page of validatedPages) {
    pageByPhysical.set(page.physicalPage, page);
    inspectPage(page, findings, nativeLabelPages, printedLabelPages);
  }
  reportRepeats(nativeLabelPages, findings, 'AMBIGUOUS_REPEATED_NATIVE_LABEL');
  reportRepeats(printedLabelPages, findings, 'AMBIGUOUS_REPEATED_PRINTED_LABEL');
  for (const row of validatedToc) inspectContents(row, pageByPhysical, findings);
  findings.sort(compareFindings);

  return {
    findings,
    summary: {
      pageCount: validatedPages.length,
      tocRowCount: validatedToc.length,
      observedPageCount,
      unverifiedPageCount,
      findingCount: findings.length,
      hasUnverifiedObservations: unverifiedPageCount > 0,
    },
  };
}

function inspectPage(
  page: FolioPageInput,
  findings: FolioReviewFinding[],
  nativeLabelPages: Map<string, number[]>,
  printedLabelPages: Map<string, number[]>,
) {
  const hasNative = hasText(page.nativeLabel);
  if (hasNative) {
    trackLabelOccurrence(nativeLabelPages, page.nativeLabel, page.physicalPage);
  } else if (!page.expectedHidden) {
    findings.push({
      code: 'MISSING_NATIVE_LABEL',
      physicalPage: page.physicalPage,
      position: null,
    });
  }

  if (page.observationSource === null) {
    findings.push({
      code: 'UNVERIFIED_OBSERVATION',
      physicalPage: page.physicalPage,
      position: null,
    });
    return;
  }

  inspectPrinted(page, findings, printedLabelPages, hasNative);
}

function reportRepeats(
  labels: Map<string, number[]>,
  findings: FolioReviewFinding[],
  code: FolioReviewFindingCode,
) {
  for (const pages of labels.values()) {
    if (pages.length < 2) continue;
    for (const physicalPage of pages) findings.push({ code, physicalPage, position: null });
  }
}
function inspectContents(
  row: TocRowInput,
  pageByPhysical: Map<number, FolioPageInput>,
  findings: FolioReviewFinding[],
) {
  const hasTocLabel = hasText(row.label);
  if (!hasTocLabel) {
    findings.push({
      code: 'TOC_MISSING_LABEL',
      physicalPage: row.physicalPage,
      position: row.position,
    });
  }

  const page = pageByPhysical.get(row.physicalPage);
  if (!page) {
    findings.push({
      code: 'TOC_INVALID_REFERENCE',
      physicalPage: row.physicalPage,
      position: row.position,
    });
    return;
  }

  if (hasTocLabel && nativeMismatch(page.nativeLabel, row.label)) {
    findings.push({
      code: 'TOC_NATIVE_MISMATCH',
      physicalPage: row.physicalPage,
      position: row.position,
    });
  }

  if (page.observationSource === null) {
    findings.push({
      code: 'TOC_UNVERIFIED_OBSERVATION',
      physicalPage: row.physicalPage,
      position: row.position,
    });
    return;
  }

  if (hasTocLabel) {
    const printed = hasText(page.printedObservation) ? page.printedObservation : null;
    if (printed !== row.label) {
      findings.push({
        code: 'TOC_PRINTED_MISMATCH',
        physicalPage: row.physicalPage,
        position: row.position,
      });
    }
  }
}

function validLabel(value: string) {
  return value.length <= MAX_LABEL_LENGTH && !CONTROL_CHAR_PATTERN.test(value);
}
function isSource(value: unknown): value is 'editor' | 'render' {
  return value === 'editor' || value === 'render';
}

function readPhysicalPages(raw: Record<string, unknown>, seenPhysicalPages: Set<number>) {
  const physicalPage = getOwnProperty(raw, 'physicalPage', 'INVALID_PHYSICAL_PAGE_INDEX');
  if (!isPositiveSafeInt(physicalPage) || physicalPage > MAX_PAGES) {
    throw new Error('INVALID_PHYSICAL_PAGE_INDEX');
  }
  if (seenPhysicalPages.has(physicalPage)) {
    throw new Error('DUPLICATE_PHYSICAL_PAGE');
  }
  seenPhysicalPages.add(physicalPage);

  return physicalPage;
}

function readPositions(raw: Record<string, unknown>, seenPositions: Set<number>) {
  const position = getOwnProperty(raw, 'position', 'INVALID_TOC_POSITION_INDEX');
  if (!isPositiveSafeInt(position)) {
    throw new Error('INVALID_TOC_POSITION_INDEX');
  }
  if (seenPositions.has(position)) {
    throw new Error('DUPLICATE_TOC_POSITION');
  }
  seenPositions.add(position);

  return position;
}

function inspectPrinted(
  page: FolioPageInput,
  findings: FolioReviewFinding[],
  printedLabelPages: Map<string, number[]>,
  hasNative: boolean,
) {
  const hasPrinted = hasText(page.printedObservation);

  if (hasPrinted) {
    trackLabelOccurrence(printedLabelPages, page.printedObservation, page.physicalPage);
  }

  if (page.expectedHidden) {
    if (hasPrinted) {
      findings.push({
        code: 'UNEXPECTED_VISIBLE_FOLIO',
        physicalPage: page.physicalPage,
        position: null,
      });
    }
    return;
  }

  if (!hasPrinted) {
    findings.push({
      code: 'MISSING_PRINTED_FOLIO',
      physicalPage: page.physicalPage,
      position: null,
    });
    return;
  }

  if (hasNative && page.printedObservation !== page.nativeLabel) {
    findings.push({
      code: 'PRINTED_NATIVE_MISMATCH',
      physicalPage: page.physicalPage,
      position: null,
    });
  }
}

function nativeMismatch(native: string | null, label: string) {
  return hasText(native) && label !== native;
}
