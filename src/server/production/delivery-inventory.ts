export const MAX_DELIVERY_INVENTORY_ENTRIES = 5000;

export type DeliveryInventorySide = 'expected' | 'observed';

export interface DeliveryInventoryEntry {
  readonly name: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export type DeliveryInventoryRejectionCode =
  | 'invalid-list'
  | 'list-limit-exceeded'
  | 'invalid-entry'
  | 'malformed-name'
  | 'unsafe-path'
  | 'font-binary'
  | 'invalid-sha256'
  | 'invalid-size'
  | 'duplicate-name'
  | 'normalized-collision';

export interface DeliveryInventoryRejection {
  readonly side: DeliveryInventorySide | 'cross-list';
  readonly code: DeliveryInventoryRejectionCode;
  readonly name: string | null;
  readonly index: number | null;
  readonly detail: string;
}

export interface DeliveryInventorySizeMismatch {
  readonly name: string;
  readonly expectedSizeBytes: number;
  readonly observedSizeBytes: number;
}

export interface DeliveryInventoryDigestMismatch {
  readonly name: string;
  readonly expectedSha256: string;
  readonly observedSha256: string;
  readonly expectedSizeBytes: number;
  readonly observedSizeBytes: number;
}

export interface DeliveryInventoryClaims {
  readonly scope: 'inventory-metadata-only';
  readonly archiveRead: false;
  readonly archiveWritten: false;
  readonly fontsBundled: false;
  readonly printReady: false;
  readonly relocationVerified: false;
  readonly nativeSuccessVerified: false;
}

export interface DeliveryInventoryComparison {
  readonly ok: boolean;
  readonly status: 'matched' | 'mismatch' | 'rejected';
  readonly expectedCount: number;
  readonly observedCount: number;
  readonly matchedCount: number;
  readonly missing: readonly DeliveryInventoryEntry[];
  readonly unexpected: readonly DeliveryInventoryEntry[];
  readonly sizeMismatches: readonly DeliveryInventorySizeMismatch[];
  readonly digestMismatches: readonly DeliveryInventoryDigestMismatch[];
  readonly rejections: readonly DeliveryInventoryRejection[];
  readonly claims: DeliveryInventoryClaims;
}

const MAX_BASENAME_UTF8_BYTES = 255;
const CANONICAL_SHA256_RE = /^[a-f0-9]{64}$/;
const CONTROL_OR_FORMAT_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;
const WINDOWS_FORBIDDEN_CHARS_RE = /[<>:"|?*\\]/;
const TEXT_ENCODER = new TextEncoder();

const FONT_BINARY_EXTENSIONS = new Set<string>([
  '.afm',
  '.bdf',
  '.cff',
  '.dfont',
  '.eot',
  '.fnt',
  '.fon',
  '.lwfn',
  '.otc',
  '.otf',
  '.pcf',
  '.pfa',
  '.pfb',
  '.pfm',
  '.sfd',
  '.suit',
  '.ttc',
  '.ttf',
  '.woff',
  '.woff2',
]);

const WINDOWS_RESERVED_NAMES = new Set<string>([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

const CLAIMS: DeliveryInventoryClaims = Object.freeze({
  scope: 'inventory-metadata-only',
  archiveRead: false,
  archiveWritten: false,
  fontsBundled: false,
  printReady: false,
  relocationVerified: false,
  nativeSuccessVerified: false,
});

interface ValidatedSide {
  readonly count: number;
  readonly listRejected: boolean;
  readonly validByName: Map<string, DeliveryInventoryEntry>;
  readonly collisionKeyByName: Map<string, string>;
  readonly blockedNames: Set<string>;
  readonly blockedCollisionKeys: Set<string>;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareNullableStrings(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return compareStrings(a, b);
}

function compareNullableNumbers(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a - b;
}

function buildCollisionKey(name: string): string {
  return name
    .normalize('NFKC')
    .replace(/\u0130/g, 'i')
    .replace(/\u0131/g, 'i')
    .toLowerCase()
    .replace(/i\u0307/g, 'i')
    .replace(/\u00df/g, 'ss')
    .normalize('NFC');
}

function hasFontExtension(basename: string): boolean {
  const normalized = basename.normalize('NFKC').toLowerCase();
  const lastDot = normalized.lastIndexOf('.');
  if (lastDot <= 0) return false;
  return FONT_BINARY_EXTENSIONS.has(normalized.slice(lastDot));
}

function isWindowsReservedName(basename: string): boolean {
  const normalized = basename.normalize('NFKC');
  const firstDot = normalized.indexOf('.');
  const stem = (firstDot === -1 ? normalized : normalized.slice(0, firstDot)).trim().toLowerCase();
  return WINDOWS_RESERVED_NAMES.has(stem);
}

function validatePackageRelativeName(
  name: string,
):
  | { ok: true; collisionKey: string }
  | { ok: false; code: 'malformed-name' | 'unsafe-path' | 'font-binary'; detail: string } {
  if (name.length === 0 || name.trim().length === 0) {
    return { ok: false, code: 'malformed-name', detail: 'Entry name must be a non-empty string.' };
  }
  if (/[\uD800-\uDFFF]/u.test(name)) {
    return { ok: false, code: 'malformed-name', detail: 'Entry name contains unpaired UTF-16 surrogates.' };
  }
  if (CONTROL_OR_FORMAT_RE.test(name)) {
    return {
      ok: false,
      code: 'malformed-name',
      detail: 'Entry name contains control or invisible format characters.',
    };
  }
  if (name.includes('\\')) {
    return {
      ok: false,
      code: 'unsafe-path',
      detail: 'Backslashes and Windows path separators are not permitted.',
    };
  }
  if (name.startsWith('/') || name.endsWith('/') || name.includes('//')) {
    return {
      ok: false,
      code: 'unsafe-path',
      detail: 'Absolute paths, trailing slashes, and empty segments are not permitted.',
    };
  }
  if (name.includes(':')) {
    return { ok: false, code: 'unsafe-path', detail: 'Colons and drive-qualified paths are not permitted.' };
  }

  return validateRelativeLayout(name);
}
function validateRelativeLayout(name: string): ReturnType<typeof validatePackageRelativeName> {
  const [first, second, ...rest] = name.split('/');
  let basename: string;
  if (first !== undefined && second === undefined) {
    basename = first;
    if (buildCollisionKey(basename) === 'links') {
      return {
        ok: false,
        code: 'unsafe-path',
        detail: 'Plain basename collides with reserved Links directory.',
      };
    }
  } else if (first === 'Links' && rest.length === 0) {
    basename = second!;
  } else {
    return {
      ok: false,
      code: 'unsafe-path',
      detail: 'Only plain derivative basenames or single-level Links/<basename> paths are permitted.',
    };
  }

  return validateBasename(name, basename);
}
function validateBasename(name: string, basename: string): ReturnType<typeof validatePackageRelativeName> {
  const nfkcBasename = basename.normalize('NFKC');
  if (/[/:\\]/.test(nfkcBasename)) {
    return {
      ok: false,
      code: 'unsafe-path',
      detail: 'Basename normalizes to path separator or drive delimiter characters.',
    };
  }
  if (CONTROL_OR_FORMAT_RE.test(nfkcBasename)) {
    return {
      ok: false,
      code: 'malformed-name',
      detail: 'Basename normalizes to control or invisible format characters.',
    };
  }
  if (nfkcBasename.startsWith('.')) {
    return { ok: false, code: 'unsafe-path', detail: 'Dot segments and hidden filenames are not permitted.' };
  }
  if ([basename, nfkcBasename].some((value) => /^\s|[\s.]$/.test(value))) {
    return {
      ok: false,
      code: 'malformed-name',
      detail: 'Basename must not have leading/trailing whitespace or a trailing dot.',
    };
  }
  if (WINDOWS_FORBIDDEN_CHARS_RE.test(basename) || WINDOWS_FORBIDDEN_CHARS_RE.test(nfkcBasename)) {
    return { ok: false, code: 'unsafe-path', detail: 'Basename contains forbidden path characters.' };
  }
  if (isWindowsReservedName(basename)) {
    return { ok: false, code: 'unsafe-path', detail: 'Basename uses a reserved Windows device name.' };
  }
  if (TEXT_ENCODER.encode(basename).length > MAX_BASENAME_UTF8_BYTES) {
    return { ok: false, code: 'malformed-name', detail: 'Basename exceeds 255 UTF-8 bytes.' };
  }
  if (hasFontExtension(basename)) {
    return { ok: false, code: 'font-binary', detail: 'Font binaries are prohibited in delivery inventories.' };
  }

  return { ok: true, collisionKey: buildCollisionKey(name) };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function getOwnDataProperty(target: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (!descriptor || !('value' in descriptor)) return undefined;
  return descriptor.value;
}

function validateSide(
  side: DeliveryInventorySide,
  rawList: readonly DeliveryInventoryEntry[],
  rejections: DeliveryInventoryRejection[],
): ValidatedSide {
  const validByName = new Map<string, DeliveryInventoryEntry>();
  const collisionKeyByName = new Map<string, string>();
  const blockedNames = new Set<string>();
  const blockedCollisionKeys = new Set<string>();

  if (!Array.isArray(rawList)) {
    rejections.push({
      side,
      code: 'invalid-list',
      name: null,
      index: null,
      detail: `${side} inventory must be an array.`,
    });
    return {
      count: 0,
      listRejected: true,
      validByName,
      collisionKeyByName,
      blockedNames,
      blockedCollisionKeys,
    };
  }

  const count = rawList.length;
  if (count > MAX_DELIVERY_INVENTORY_ENTRIES) {
    rejections.push({
      side,
      code: 'list-limit-exceeded',
      name: null,
      index: null,
      detail: `${side} inventory has ${count} entries, exceeding maximum of ${MAX_DELIVERY_INVENTORY_ENTRIES}.`,
    });
    return { count, listRejected: true, validByName, collisionKeyByName, blockedNames, blockedCollisionKeys };
  }

  const exactOccurrences = new Map<string, number[]>();
  const collisionGroups = new Map<string, Array<{ name: string; index: number }>>();

  const state = {
    side,
    rejections,
    validByName,
    collisionKeyByName,
    blockedNames,
    blockedCollisionKeys,
    exactOccurrences,
    collisionGroups,
  };
  for (let index = 0; index < count; index++) inspectEntry(getOwnDataProperty(rawList, index), index, state);
  rejectDuplicates(state);
  rejectCollisions(state);
  return { count, listRejected: false, validByName, collisionKeyByName, blockedNames, blockedCollisionKeys };
}

type InventoryState = Omit<ValidatedSide, 'count' | 'listRejected'> & {
  side: DeliveryInventorySide;
  rejections: DeliveryInventoryRejection[];
  exactOccurrences: Map<string, number[]>;
  collisionGroups: Map<string, { name: string; index: number }[]>;
};
function inspectEntry(rawEntry: unknown, index: number, state: InventoryState) {
  const { side, rejections, validByName, collisionKeyByName, blockedNames, exactOccurrences, collisionGroups } =
    state;
  if (!isPlainRecord(rawEntry)) {
    rejections.push({
      side,
      code: 'invalid-entry',
      name: null,
      index,
      detail: 'Inventory entry must be a plain object.',
    });
    return;
  }

  const rawName = getOwnDataProperty(rawEntry, 'name');
  const rawSha256 = getOwnDataProperty(rawEntry, 'sha256');
  const rawSize = getOwnDataProperty(rawEntry, 'sizeBytes');

  const before = rejections.length;
  const collisionKey = checkName(rawName, index, side, rejections);
  const reportName = typeof rawName === 'string' ? rawName : null;
  if (typeof rawSha256 !== 'string' || !CANONICAL_SHA256_RE.test(rawSha256)) {
    rejections.push({
      side,
      code: 'invalid-sha256',
      name: reportName,
      index,
      detail: 'SHA-256 digest must be 64 lowercase hexadecimal characters.',
    });
  }

  if (!validSize(rawSize)) {
    rejections.push({
      side,
      code: 'invalid-size',
      name: reportName,
      index,
      detail: 'Byte size must be a non-negative safe integer.',
    });
  }

  if (typeof rawName !== 'string' || collisionKey === null) return;
  collisionKeyByName.set(rawName, collisionKey);
  append(exactOccurrences, rawName, index);
  append(collisionGroups, collisionKey, { name: rawName, index });
  if (before !== rejections.length) {
    blockedNames.add(rawName);
    return;
  }
  validByName.set(rawName, { name: rawName, sha256: rawSha256 as string, sizeBytes: Number(rawSize) || 0 });
}
function append<T>(map: Map<string, T[]>, key: string, value: T) {
  const group = map.get(key) ?? [];
  group.push(value);
  map.set(key, group);
}
function checkName(
  rawName: unknown,
  index: number,
  side: DeliveryInventorySide,
  rejections: DeliveryInventoryRejection[],
) {
  let collisionKey: string | null = null;
  if (typeof rawName !== 'string') {
    rejections.push({
      side,
      code: 'malformed-name',
      name: null,
      index,
      detail: 'Entry name must be a string.',
    });
  } else {
    const nameCheck = validatePackageRelativeName(rawName);
    if (!nameCheck.ok) {
      rejections.push({
        side,
        code: nameCheck.code,
        name: rawName,
        index,
        detail: nameCheck.detail,
      });
    } else {
      collisionKey = nameCheck.collisionKey;
    }
  }

  return collisionKey;
}
function rejectDuplicates({ exactOccurrences, side, rejections, blockedNames, validByName }: InventoryState) {
  for (const [name, indices] of exactOccurrences) {
    if (indices.length > 1) {
      blockedNames.add(name);
      validByName.delete(name);
      for (const index of indices) {
        rejections.push({
          side,
          code: 'duplicate-name',
          name,
          index,
          detail: `Duplicate entry name "${name}" appears ${indices.length} times in ${side} inventory.`,
        });
      }
    }
  }
}
function rejectCollisions({
  collisionGroups,
  blockedCollisionKeys,
  blockedNames,
  validByName,
  side,
  rejections,
}: InventoryState) {
  for (const [collisionKey, entries] of collisionGroups) {
    const distinctNames = new Set(entries.map((item) => item.name));
    if (distinctNames.size > 1) {
      blockedCollisionKeys.add(collisionKey);
      const sortedNames = [...distinctNames].sort(compareStrings);
      for (const item of entries) {
        blockedNames.add(item.name);
        validByName.delete(item.name);
        rejections.push({
          side,
          code: 'normalized-collision',
          name: item.name,
          index: item.index,
          detail: `Name "${item.name}" collides under Unicode/case normalization (${collisionKey}) with: ${sortedNames.join(', ')}.`,
        });
      }
    }
  }
}
function detectCrossListCollisions(
  expectedSide: ValidatedSide,
  observedSide: ValidatedSide,
  rejections: DeliveryInventoryRejection[],
): void {
  const expectedNamesByKey = new Map<string, string[]>();
  for (const [name, key] of expectedSide.collisionKeyByName) {
    append(expectedNamesByKey, key, name);
  }

  for (const [observedName, key] of observedSide.collisionKeyByName) {
    const expectedNames = expectedNamesByKey.get(key);
    if (!expectedNames) continue;
    const conflictingExpected = expectedNames.filter((name) => name !== observedName).sort(compareStrings);
    if (conflictingExpected.length === 0) continue;

    expectedSide.blockedCollisionKeys.add(key);
    observedSide.blockedCollisionKeys.add(key);
    observedSide.blockedNames.add(observedName);
    observedSide.validByName.delete(observedName);

    for (const expectedName of conflictingExpected) {
      expectedSide.blockedNames.add(expectedName);
      expectedSide.validByName.delete(expectedName);
      rejections.push({
        side: 'cross-list',
        code: 'normalized-collision',
        name: expectedName,
        index: null,
        detail: `Expected "${expectedName}" and observed "${observedName}" collide under Unicode/case normalization (${key}).`,
      });
    }
  }
}

function isBlockedAcrossSides(name: string, ownSide: ValidatedSide, otherSide: ValidatedSide): boolean {
  if (ownSide.blockedNames.has(name) || otherSide.blockedNames.has(name)) return true;
  const key = ownSide.collisionKeyByName.get(name);
  if (key !== undefined && [ownSide, otherSide].some((side) => side.blockedCollisionKeys.has(key))) {
    return true;
  }
  return false;
}

function sortRejections(rejections: DeliveryInventoryRejection[]): DeliveryInventoryRejection[] {
  return rejections.sort((a, b) => {
    const bySide = compareStrings(a.side, b.side);
    if (bySide !== 0) return bySide;
    const byCode = compareStrings(a.code, b.code);
    if (byCode !== 0) return byCode;
    const byName = compareNullableStrings(a.name, b.name);
    if (byName !== 0) return byName;
    const byIndex = compareNullableNumbers(a.index, b.index);
    if (byIndex !== 0) return byIndex;
    return compareStrings(a.detail, b.detail);
  });
}

export function compareDeliveryInventory(
  expected: readonly DeliveryInventoryEntry[],
  observed: readonly DeliveryInventoryEntry[],
): DeliveryInventoryComparison {
  const rejections: DeliveryInventoryRejection[] = [];
  const expectedSide = validateSide('expected', expected, rejections);
  const observedSide = validateSide('observed', observed, rejections);

  const missing: DeliveryInventoryEntry[] = [];
  const unexpected: DeliveryInventoryEntry[] = [];
  const sizeMismatches: DeliveryInventorySizeMismatch[] = [];
  const digestMismatches: DeliveryInventoryDigestMismatch[] = [];
  let matchedCount = 0;

  if (!expectedSide.listRejected && !observedSide.listRejected) {
    detectCrossListCollisions(expectedSide, observedSide, rejections);

    matchedCount = compareEntries(expectedSide, observedSide, { missing, sizeMismatches, digestMismatches });
    for (const [name, observedEntry] of observedSide.validByName) {
      if (isBlockedAcrossSides(name, observedSide, expectedSide)) continue;
      if (!expectedSide.validByName.has(name)) {
        unexpected.push({
          name: observedEntry.name,
          sha256: observedEntry.sha256,
          sizeBytes: observedEntry.sizeBytes,
        });
      }
    }
  }

  missing.sort((a, b) => compareStrings(a.name, b.name));
  unexpected.sort((a, b) => compareStrings(a.name, b.name));
  sizeMismatches.sort((a, b) => compareStrings(a.name, b.name));
  digestMismatches.sort((a, b) => compareStrings(a.name, b.name));
  sortRejections(rejections);

  const hasDiffs = [missing, unexpected, sizeMismatches, digestMismatches].some((rows) => rows.length > 0);
  const status = rejections.length > 0 ? 'rejected' : hasDiffs ? 'mismatch' : 'matched';

  return {
    ok: status === 'matched',
    status,
    expectedCount: expectedSide.count,
    observedCount: observedSide.count,
    matchedCount,
    missing,
    unexpected,
    sizeMismatches,
    digestMismatches,
    rejections,
    claims: CLAIMS,
  };
}

function compareEntries(
  expectedSide: ValidatedSide,
  observedSide: ValidatedSide,
  {
    missing,
    sizeMismatches,
    digestMismatches,
  }: {
    missing: DeliveryInventoryEntry[];
    sizeMismatches: DeliveryInventorySizeMismatch[];
    digestMismatches: DeliveryInventoryDigestMismatch[];
  },
) {
  let matchedCount = 0;
  for (const [name, expectedEntry] of expectedSide.validByName) {
    if (isBlockedAcrossSides(name, expectedSide, observedSide)) continue;
    const observedEntry = observedSide.validByName.get(name);
    if (!observedEntry) {
      missing.push({
        name: expectedEntry.name,
        sha256: expectedEntry.sha256,
        sizeBytes: expectedEntry.sizeBytes,
      });
      continue;
    }

    const sizeDiffers = expectedEntry.sizeBytes !== observedEntry.sizeBytes;
    const digestDiffers = expectedEntry.sha256 !== observedEntry.sha256;

    if (sizeDiffers) {
      sizeMismatches.push({
        name,
        expectedSizeBytes: expectedEntry.sizeBytes,
        observedSizeBytes: observedEntry.sizeBytes,
      });
    }
    if (digestDiffers) {
      digestMismatches.push({
        name,
        expectedSha256: expectedEntry.sha256,
        observedSha256: observedEntry.sha256,
        expectedSizeBytes: expectedEntry.sizeBytes,
        observedSizeBytes: observedEntry.sizeBytes,
      });
    }
    if (!sizeDiffers && !digestDiffers) {
      matchedCount += 1;
    }
  }
  return matchedCount;
}

function validSize(size: unknown) {
  return typeof size === 'number' && Number.isSafeInteger(size) && size >= 0;
}
