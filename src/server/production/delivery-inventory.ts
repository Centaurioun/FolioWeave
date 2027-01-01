export const MAX_DELIVERY_INVENTORY_ENTRIES = 5000;

export type DeliveryInventorySide = 'expected' | 'observed';

export interface DeliveryInventoryEntry {
  readonly name: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface VerifiedFontLicense {
  readonly licenseId: string;
  readonly sha256: string;
  readonly redistributionVerified: true;
}

export interface DeliveryInventoryOptions {
  readonly allowVerifiedFonts?: boolean;
  readonly verifiedFontLicenses?: ReadonlyMap<string, VerifiedFontLicense>;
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
  readonly fontsBundled: boolean;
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

const CLAIMS_WITH_VERIFIED_FONTS: DeliveryInventoryClaims = Object.freeze({
  ...CLAIMS,
  fontsBundled: true,
});

interface ValidatedSide {
  readonly count: number;
  readonly listRejected: boolean;
  readonly validByName: Map<string, DeliveryInventoryEntry>;
  readonly collisionKeyByName: Map<string, string>;
  readonly blockedNames: Set<string>;
  readonly blockedCollisionKeys: Set<string>;
  readonly verifiedFontCount: number;
}

type NameValidationResult =
  | { ok: true; collisionKey: string; isVerifiedFont: boolean }
  | { ok: false; code: 'malformed-name' | 'unsafe-path' | 'font-binary'; detail: string };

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

function hasVerifiedFontLicense(
  name: string,
  sha256: unknown,
  options: DeliveryInventoryOptions | undefined,
): boolean {
  if (options?.allowVerifiedFonts !== true || !options.verifiedFontLicenses) return false;
  const license = options.verifiedFontLicenses.get(name);
  if (!license || license.redistributionVerified !== true || !license.licenseId.trim()) return false;
  return typeof sha256 === 'string' && license.sha256 === sha256;
}

function checkBasenamePunctuation(basename: string, nfkcBasename: string): NameValidationResult | null {
  if (/[/:\\]/.test(nfkcBasename)) {
    return { ok: false, code: 'unsafe-path', detail: 'Basename normalizes to path separator or drive delimiter characters.' };
  }
  if (CONTROL_OR_FORMAT_RE.test(nfkcBasename)) {
    return { ok: false, code: 'malformed-name', detail: 'Basename normalizes to control or invisible format characters.' };
  }
  if (nfkcBasename.startsWith('.')) {
    return { ok: false, code: 'unsafe-path', detail: 'Dot segments and hidden filenames are not permitted.' };
  }
  if (/^\s|[\s.]$/.test(basename) || /^\s|[\s.]$/.test(nfkcBasename)) {
    return { ok: false, code: 'malformed-name', detail: 'Basename must not have leading/trailing whitespace or a trailing dot.' };
  }
  return null;
}

function checkBasenameCharsAndLength(basename: string): NameValidationResult | null {
  const nfkcBasename = basename.normalize('NFKC');
  const punctuationFailure = checkBasenamePunctuation(basename, nfkcBasename);
  if (punctuationFailure) return punctuationFailure;
  if (WINDOWS_FORBIDDEN_CHARS_RE.test(basename) || WINDOWS_FORBIDDEN_CHARS_RE.test(nfkcBasename)) {
    return { ok: false, code: 'unsafe-path', detail: 'Basename contains forbidden path characters.' };
  }
  if (isWindowsReservedName(basename)) {
    return { ok: false, code: 'unsafe-path', detail: 'Basename uses a reserved Windows device name.' };
  }
  if (TEXT_ENCODER.encode(basename).length > MAX_BASENAME_UTF8_BYTES) {
    return { ok: false, code: 'malformed-name', detail: 'Basename exceeds 255 UTF-8 bytes.' };
  }
  return null;
}

function validateBasename(params: {
  name: string;
  basename: string;
  sha256: unknown;
  isFontDirectory: boolean;
  options: DeliveryInventoryOptions | undefined;
}): NameValidationResult {
  const { name, basename, sha256, isFontDirectory, options } = params;
  const charFailure = checkBasenameCharsAndLength(basename);
  if (charFailure) return charFailure;

  const isFont = hasFontExtension(basename);
  if (isFontDirectory && !isFont) {
    return { ok: false, code: 'unsafe-path', detail: 'Only font files are permitted inside Document fonts.' };
  }
  if (isFont) {
    if (!isFontDirectory || !hasVerifiedFontLicense(name, sha256, options)) {
      return {
        ok: false,
        code: 'font-binary',
        detail: 'Font binaries are prohibited in delivery inventories without verified redistribution rights.',
      };
    }
    return { ok: true, collisionKey: buildCollisionKey(name), isVerifiedFont: true };
  }
  return { ok: true, collisionKey: buildCollisionKey(name), isVerifiedFont: false };
}

function validateRelativeLayout(params: {
  name: string;
  sha256: unknown;
  options: DeliveryInventoryOptions | undefined;
}): NameValidationResult {
  const { name, sha256, options } = params;
  const [first, second, ...rest] = name.split('/');
  if (first !== undefined && second === undefined) {
    const key = buildCollisionKey(first);
    if (key === 'links' || key === 'document fonts') {
      return { ok: false, code: 'unsafe-path', detail: 'Plain basename collides with reserved package directory.' };
    }
    return validateBasename({ name, basename: first, sha256, isFontDirectory: false, options });
  }
  if (first === 'Links' && rest.length === 0) {
    return validateBasename({ name, basename: second!, sha256, isFontDirectory: false, options });
  }
  if (first === 'Document fonts' && rest.length === 0 && options?.allowVerifiedFonts === true) {
    return validateBasename({ name, basename: second!, sha256, isFontDirectory: true, options });
  }
  return {
    ok: false,
    code: 'unsafe-path',
    detail: 'Only plain derivative basenames or single-level Links/<basename> paths are permitted.',
  };
}

function checkRelativePathSeparators(name: string): NameValidationResult | null {
  if (name.includes('\\')) {
    return { ok: false, code: 'unsafe-path', detail: 'Backslashes and Windows path separators are not permitted.' };
  }
  if (name.startsWith('/') || name.endsWith('/') || name.includes('//')) {
    return { ok: false, code: 'unsafe-path', detail: 'Absolute paths, trailing slashes, and empty segments are not permitted.' };
  }
  if (name.includes(':')) {
    return { ok: false, code: 'unsafe-path', detail: 'Colons and drive-qualified paths are not permitted.' };
  }
  return null;
}

function validatePackageRelativeName(params: {
  name: string;
  sha256: unknown;
  options: DeliveryInventoryOptions | undefined;
}): NameValidationResult {
  const { name } = params;
  if (name.length === 0 || name.trim().length === 0) {
    return { ok: false, code: 'malformed-name', detail: 'Entry name must be a non-empty string.' };
  }
  if (/[\uD800-\uDFFF]/u.test(name)) {
    return { ok: false, code: 'malformed-name', detail: 'Entry name contains unpaired UTF-16 surrogates.' };
  }
  if (CONTROL_OR_FORMAT_RE.test(name)) {
    return { ok: false, code: 'malformed-name', detail: 'Entry name contains control or invisible format characters.' };
  }
  return checkRelativePathSeparators(name) ?? validateRelativeLayout(params);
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

function makeRejectedEmptySide(
  side: DeliveryInventorySide,
  count: number,
  code: 'invalid-list' | 'list-limit-exceeded',
  detail: string,
  rejections: DeliveryInventoryRejection[],
): ValidatedSide {
  rejections.push({ side, code, name: null, index: null, detail });
  return {
    count,
    listRejected: true,
    validByName: new Map(),
    collisionKeyByName: new Map(),
    blockedNames: new Set(),
    blockedCollisionKeys: new Set(),
    verifiedFontCount: 0,
  };
}

function validateSide(
  side: DeliveryInventorySide,
  rawList: readonly DeliveryInventoryEntry[],
  rejections: DeliveryInventoryRejection[],
  options: DeliveryInventoryOptions | undefined,
): ValidatedSide {
  if (!Array.isArray(rawList)) {
    return makeRejectedEmptySide(side, 0, 'invalid-list', `${side} inventory must be an array.`, rejections);
  }
  const count = rawList.length;
  if (count > MAX_DELIVERY_INVENTORY_ENTRIES) {
    return makeRejectedEmptySide(
      side,
      count,
      'list-limit-exceeded',
      `${side} inventory has ${count} entries, exceeding maximum of ${MAX_DELIVERY_INVENTORY_ENTRIES}.`,
      rejections,
    );
  }
  const state: InventoryState = {
    side,
    rejections,
    validByName: new Map(),
    collisionKeyByName: new Map(),
    blockedNames: new Set(),
    blockedCollisionKeys: new Set(),
    exactOccurrences: new Map(),
    collisionGroups: new Map(),
    verifiedFontCount: 0,
    options,
  };
  for (let index = 0; index < count; index++) inspectEntry(getOwnDataProperty(rawList, index), index, state);
  rejectDuplicates(state);
  rejectCollisions(state);
  return {
    count,
    listRejected: false,
    validByName: state.validByName,
    collisionKeyByName: state.collisionKeyByName,
    blockedNames: state.blockedNames,
    blockedCollisionKeys: state.blockedCollisionKeys,
    verifiedFontCount: state.verifiedFontCount,
  };
}

type InventoryState = Omit<ValidatedSide, 'count' | 'listRejected'> & {
  side: DeliveryInventorySide;
  rejections: DeliveryInventoryRejection[];
  exactOccurrences: Map<string, number[]>;
  collisionGroups: Map<string, { name: string; index: number }[]>;
  verifiedFontCount: number;
  options: DeliveryInventoryOptions | undefined;
};

function validateEntryFields(params: {
  rawName: unknown;
  rawSha256: unknown;
  rawSize: unknown;
  index: number;
  side: DeliveryInventorySide;
  rejections: DeliveryInventoryRejection[];
}): void {
  const { rawName, rawSha256, rawSize, index, side, rejections } = params;
  const reportName = typeof rawName === 'string' ? rawName : null;
  if (typeof rawSha256 !== 'string' || !CANONICAL_SHA256_RE.test(rawSha256)) {
    rejections.push({ side, code: 'invalid-sha256', name: reportName, index, detail: 'SHA-256 digest must be 64 lowercase hexadecimal characters.' });
  }
  if (!validSize(rawSize)) {
    rejections.push({ side, code: 'invalid-size', name: reportName, index, detail: 'Byte size must be a non-negative safe integer.' });
  }
}

function inspectEntry(rawEntry: unknown, index: number, state: InventoryState) {
  const { side, rejections, validByName, collisionKeyByName, blockedNames, exactOccurrences, collisionGroups, options } =
    state;
  if (!isPlainRecord(rawEntry)) {
    rejections.push({ side, code: 'invalid-entry', name: null, index, detail: 'Inventory entry must be a plain object.' });
    return;
  }

  const rawName = getOwnDataProperty(rawEntry, 'name');
  const rawSha256 = getOwnDataProperty(rawEntry, 'sha256');
  const rawSize = getOwnDataProperty(rawEntry, 'sizeBytes');

  const before = rejections.length;
  const { collisionKey, isVerifiedFont } = checkName({ rawName, rawSha256, index, side, rejections, options });
  validateEntryFields({ rawName, rawSha256, rawSize, index, side, rejections });

  if (typeof rawName !== 'string' || collisionKey === null) return;
  collisionKeyByName.set(rawName, collisionKey);
  append(exactOccurrences, rawName, index);
  append(collisionGroups, collisionKey, { name: rawName, index });
  if (before !== rejections.length) {
    blockedNames.add(rawName);
    return;
  }
  if (isVerifiedFont) state.verifiedFontCount += 1;
  validByName.set(rawName, { name: rawName, sha256: rawSha256 as string, sizeBytes: Number(rawSize) || 0 });
}

function append<T>(map: Map<string, T[]>, key: string, value: T) {
  const group = map.get(key) ?? [];
  group.push(value);
  map.set(key, group);
}

function checkName(params: {
  rawName: unknown;
  rawSha256: unknown;
  index: number;
  side: DeliveryInventorySide;
  rejections: DeliveryInventoryRejection[];
  options: DeliveryInventoryOptions | undefined;
}): { collisionKey: string | null; isVerifiedFont: boolean } {
  const { rawName, rawSha256, index, side, rejections, options } = params;
  if (typeof rawName !== 'string') {
    rejections.push({ side, code: 'malformed-name', name: null, index, detail: 'Entry name must be a string.' });
    return { collisionKey: null, isVerifiedFont: false };
  }
  const nameCheck = validatePackageRelativeName({ name: rawName, sha256: rawSha256, options });
  if (!nameCheck.ok) {
    rejections.push({ side, code: nameCheck.code, name: rawName, index, detail: nameCheck.detail });
    return { collisionKey: null, isVerifiedFont: false };
  }
  return { collisionKey: nameCheck.collisionKey, isVerifiedFont: nameCheck.isVerifiedFont };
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

function collectUnexpectedObservedEntries(
  expectedSide: ValidatedSide,
  observedSide: ValidatedSide,
  unexpected: DeliveryInventoryEntry[],
): void {
  for (const [name, observedEntry] of observedSide.validByName) {
    if (isBlockedAcrossSides(name, observedSide, expectedSide)) continue;
    if (!expectedSide.validByName.has(name)) {
      unexpected.push({ name: observedEntry.name, sha256: observedEntry.sha256, sizeBytes: observedEntry.sizeBytes });
    }
  }
}

export function compareDeliveryInventory(
  expected: readonly DeliveryInventoryEntry[],
  observed: readonly DeliveryInventoryEntry[],
  options?: DeliveryInventoryOptions,
): DeliveryInventoryComparison {
  const rejections: DeliveryInventoryRejection[] = [];
  const expectedSide = validateSide('expected', expected, rejections, options);
  const observedSide = validateSide('observed', observed, rejections, options);

  const missing: DeliveryInventoryEntry[] = [];
  const unexpected: DeliveryInventoryEntry[] = [];
  const sizeMismatches: DeliveryInventorySizeMismatch[] = [];
  const digestMismatches: DeliveryInventoryDigestMismatch[] = [];
  let matchedCount = 0;

  if (!expectedSide.listRejected && !observedSide.listRejected) {
    detectCrossListCollisions(expectedSide, observedSide, rejections);
    matchedCount = compareEntries(expectedSide, observedSide, { missing, sizeMismatches, digestMismatches });
    collectUnexpectedObservedEntries(expectedSide, observedSide, unexpected);
  }

  missing.sort((a, b) => compareStrings(a.name, b.name));
  unexpected.sort((a, b) => compareStrings(a.name, b.name));
  sizeMismatches.sort((a, b) => compareStrings(a.name, b.name));
  digestMismatches.sort((a, b) => compareStrings(a.name, b.name));
  sortRejections(rejections);

  const hasDiffs = [missing, unexpected, sizeMismatches, digestMismatches].some((rows) => rows.length > 0);
  const status = rejections.length > 0 ? 'rejected' : hasDiffs ? 'mismatch' : 'matched';
  const fontsBundled = expectedSide.verifiedFontCount > 0 || observedSide.verifiedFontCount > 0;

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
    claims: fontsBundled ? CLAIMS_WITH_VERIFIED_FONTS : CLAIMS,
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
      missing.push({ name: expectedEntry.name, sha256: expectedEntry.sha256, sizeBytes: expectedEntry.sizeBytes });
      continue;
    }

    const sizeDiffers = expectedEntry.sizeBytes !== observedEntry.sizeBytes;
    const digestDiffers = expectedEntry.sha256 !== observedEntry.sha256;

    if (sizeDiffers) {
      sizeMismatches.push({ name, expectedSizeBytes: expectedEntry.sizeBytes, observedSizeBytes: observedEntry.sizeBytes });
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
