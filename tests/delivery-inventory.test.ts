import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareDeliveryInventory,
  MAX_DELIVERY_INVENTORY_ENTRIES,
  type DeliveryInventoryEntry,
} from '../src/server/production/delivery-inventory.ts';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const HASH_D = 'd'.repeat(64);

function entry(name: string, sha256: string, sizeBytes: number): DeliveryInventoryEntry {
  return { name, sha256, sizeBytes };
}

test('matched inventory with shuffled order is deterministic and preserves immutability', () => {
  const expected: readonly DeliveryInventoryEntry[] = Object.freeze([
    Object.freeze(entry('proof-r59.pdf', HASH_B, 4096)),
    Object.freeze(entry('Links/fw-cover.jpg', HASH_C, 12000)),
    Object.freeze(entry('derivative-r59.indd', HASH_A, 8192)),
  ]);
  const observed: readonly DeliveryInventoryEntry[] = Object.freeze([
    Object.freeze(entry('derivative-r59.indd', HASH_A, 8192)),
    Object.freeze(entry('proof-r59.pdf', HASH_B, 4096)),
    Object.freeze(entry('Links/fw-cover.jpg', HASH_C, 12000)),
  ]);

  const result = compareDeliveryInventory(expected, observed);

  assert.equal(result.ok, true);
  assert.equal(result.status, 'matched');
  assert.equal(result.expectedCount, 3);
  assert.equal(result.observedCount, 3);
  assert.equal(result.matchedCount, 3);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.unexpected, []);
  assert.deepEqual(result.sizeMismatches, []);
  assert.deepEqual(result.digestMismatches, []);
  assert.deepEqual(result.rejections, []);
  assert.deepEqual(result.claims, {
    scope: 'inventory-metadata-only',
    archiveRead: false,
    archiveWritten: false,
    fontsBundled: false,
    printReady: false,
    relocationVerified: false,
    nativeSuccessVerified: false,
  });
});

test('detects same-size changed content as digest mismatch without size mismatch', () => {
  const expected = [entry('Links/fw-hero.png', HASH_A, 2048)];
  const observed = [entry('Links/fw-hero.png', HASH_B, 2048)];

  const result = compareDeliveryInventory(expected, observed);

  assert.equal(result.ok, false);
  assert.equal(result.status, 'mismatch');
  assert.equal(result.matchedCount, 0);
  assert.deepEqual(result.sizeMismatches, []);
  assert.deepEqual(result.digestMismatches, [
    {
      name: 'Links/fw-hero.png',
      expectedSha256: HASH_A,
      observedSha256: HASH_B,
      expectedSizeBytes: 2048,
      observedSizeBytes: 2048,
    },
  ]);
});

test('reports both size mismatch and digest mismatch when both differ', () => {
  const expected = [entry('derivative-r59.indd', HASH_A, 1000)];
  const observed = [entry('derivative-r59.indd', HASH_B, 1500)];

  const result = compareDeliveryInventory(expected, observed);

  assert.equal(result.ok, false);
  assert.equal(result.status, 'mismatch');
  assert.equal(result.matchedCount, 0);
  assert.deepEqual(result.sizeMismatches, [
    {
      name: 'derivative-r59.indd',
      expectedSizeBytes: 1000,
      observedSizeBytes: 1500,
    },
  ]);
  assert.deepEqual(result.digestMismatches, [
    {
      name: 'derivative-r59.indd',
      expectedSha256: HASH_A,
      observedSha256: HASH_B,
      expectedSizeBytes: 1000,
      observedSizeBytes: 1500,
    },
  ]);
});

test('reports omitted link and extra file sorted deterministically', () => {
  const expected = [
    entry('proof.pdf', HASH_A, 500),
    entry('Links/z-link.jpg', HASH_B, 700),
    entry('Links/a-link.jpg', HASH_C, 800),
  ];
  const observed = [
    entry('proof.pdf', HASH_A, 500),
    entry('Links/extra-z.jpg', HASH_D, 900),
    entry('Links/extra-a.jpg', HASH_D, 901),
  ];

  const result = compareDeliveryInventory(expected, observed);

  assert.equal(result.ok, false);
  assert.equal(result.status, 'mismatch');
  assert.equal(result.matchedCount, 1);
  assert.deepEqual(
    result.missing.map((item) => item.name),
    ['Links/a-link.jpg', 'Links/z-link.jpg'],
  );
  assert.deepEqual(
    result.unexpected.map((item) => item.name),
    ['Links/extra-a.jpg', 'Links/extra-z.jpg'],
  );
});

test('rejects Turkish Unicode collisions within a list and across expected/observed without phantom diffs', () => {
  const intraList = compareDeliveryInventory(
    [
      entry('Links/Kapak_I.jpg', HASH_A, 100),
      entry('Links/Kapak_ı.jpg', HASH_B, 100),
    ],
    [entry('Links/Kapak_I.jpg', HASH_A, 100)],
  );
  assert.equal(intraList.ok, false);
  assert.equal(intraList.status, 'rejected');
  assert.deepEqual(intraList.missing, []);
  assert.deepEqual(intraList.unexpected, []);
  assert.ok(intraList.rejections.some((r) => r.code === 'normalized-collision' && r.side === 'expected'));

  const dottedCollision = compareDeliveryInventory(
    [entry('Links/Kapak_İ.jpg', HASH_A, 100)],
    [entry('Links/Kapak_i.jpg', HASH_A, 100)],
  );
  assert.equal(dottedCollision.ok, false);
  assert.equal(dottedCollision.status, 'rejected');
  assert.deepEqual(dottedCollision.missing, []);
  assert.deepEqual(dottedCollision.unexpected, []);
  assert.ok(dottedCollision.rejections.some((r) => r.code === 'normalized-collision' && r.side === 'cross-list'));

  const nfcNfdCollision = compareDeliveryInventory(
    [entry('Links/Şehir.jpg', HASH_A, 100)],
    [entry('Links/S\u0327ehir.jpg', HASH_A, 100)],
  );
  assert.equal(nfcNfdCollision.ok, false);
  assert.equal(nfcNfdCollision.status, 'rejected');
  assert.deepEqual(nfcNfdCollision.missing, []);
  assert.deepEqual(nfcNfdCollision.unexpected, []);
  assert.ok(nfcNfdCollision.rejections.some((r) => r.code === 'normalized-collision' && r.side === 'cross-list'));
});

test('rejects unsafe paths, Windows paths, NFKC spoofed separators, font binaries, and malformed names', () => {
  const unsafeExpected = [
    entry('../escape.pdf', HASH_A, 10),
    entry('/abs.pdf', HASH_A, 10),
    entry('C:\\Windows\\system.ini', HASH_A, 10),
    entry('C:drive-relative.pdf', HASH_A, 10),
    entry('Links/sub/nested.jpg', HASH_A, 10),
    entry('links/wrong-case-dir.jpg', HASH_A, 10),
    entry('Lİnks', HASH_A, 10),
    entry('Links/CON.jpg', HASH_A, 10),
    entry('Links/CON .jpg', HASH_A, 10),
    entry('Links/COM\u00b9.jpg', HASH_A, 10),
    entry('Links/a\uFF0Fb.jpg', HASH_A, 10),
    entry('Links/MyFont.otf', HASH_A, 10),
    entry('body.TTF', HASH_A, 10),
    entry('Links/bad\u0000name.jpg', HASH_A, 10),
    entry('Links/bidi\u202ename.jpg', HASH_A, 10),
    entry('Links/lone\uD800surrogate.jpg', HASH_A, 10),
    entry('Links/trailing-dot.jpg.', HASH_A, 10),
    entry('.hidden.pdf', HASH_A, 10),
  ];

  const result = compareDeliveryInventory(unsafeExpected, []);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'rejected');
  assert.equal(result.missing.length, 0);

  const codesByName = new Map(result.rejections.map((r) => [r.name, r.code]));
  assert.equal(codesByName.get('../escape.pdf'), 'unsafe-path');
  assert.equal(codesByName.get('/abs.pdf'), 'unsafe-path');
  assert.equal(codesByName.get('C:\\Windows\\system.ini'), 'unsafe-path');
  assert.equal(codesByName.get('C:drive-relative.pdf'), 'unsafe-path');
  assert.equal(codesByName.get('Links/sub/nested.jpg'), 'unsafe-path');
  assert.equal(codesByName.get('links/wrong-case-dir.jpg'), 'unsafe-path');
  assert.equal(codesByName.get('Lİnks'), 'unsafe-path');
  assert.equal(codesByName.get('Links/CON.jpg'), 'unsafe-path');
  assert.equal(codesByName.get('Links/CON .jpg'), 'unsafe-path');
  assert.equal(codesByName.get('Links/COM\u00b9.jpg'), 'unsafe-path');
  assert.equal(codesByName.get('Links/a\uFF0Fb.jpg'), 'unsafe-path');
  assert.equal(codesByName.get('Links/MyFont.otf'), 'font-binary');
  assert.equal(codesByName.get('body.TTF'), 'font-binary');
  assert.equal(codesByName.get('Links/bad\u0000name.jpg'), 'malformed-name');
  assert.equal(codesByName.get('Links/bidi\u202ename.jpg'), 'malformed-name');
  assert.equal(codesByName.get('Links/lone\uD800surrogate.jpg'), 'malformed-name');
  assert.equal(codesByName.get('Links/trailing-dot.jpg.'), 'malformed-name');
  assert.equal(codesByName.get('.hidden.pdf'), 'unsafe-path');
});

test('rejects duplicate names without overwriting and without phantom unexpected entries', () => {
  const expected = [
    entry('Links/dup.jpg', HASH_A, 100),
    entry('Links/dup.jpg', HASH_B, 200),
    entry('missing-proof.pdf', HASH_C, 300),
  ];
  const observed = [
    entry('Links/dup.jpg', HASH_A, 100),
  ];

  const result = compareDeliveryInventory(expected, observed);

  assert.equal(result.ok, false);
  assert.equal(result.status, 'rejected');
  const dupRejections = result.rejections.filter((r) => r.code === 'duplicate-name');
  assert.equal(dupRejections.length, 2);
  assert.deepEqual(
    dupRejections.map((r) => r.index),
    [0, 1],
  );
  assert.deepEqual(
    result.missing.map((m) => m.name),
    ['missing-proof.pdf'],
  );
  assert.deepEqual(result.unexpected, []);
});

test('enforces bounded list limit without phantom diffs on the other side', () => {
  const oversized = Array.from({ length: MAX_DELIVERY_INVENTORY_ENTRIES + 1 }, (_, i) =>
    entry(`Links/file-${i}.jpg`, HASH_A, 10),
  );
  const limitResult = compareDeliveryInventory(oversized, [entry('proof.pdf', HASH_A, 10)]);
  assert.equal(limitResult.ok, false);
  assert.equal(limitResult.status, 'rejected');
  assert.equal(limitResult.rejections[0]?.code, 'list-limit-exceeded');
  assert.deepEqual(limitResult.missing, []);
  assert.deepEqual(limitResult.unexpected, []);

  const invalidFields = compareDeliveryInventory(
    [
      entry('Links/upper.jpg', 'A'.repeat(64), 10),
      entry('Links/neg.jpg', HASH_A, -1),
      entry('Links/float.jpg', HASH_A, 1.5),
      entry('Links/unsafe-int.jpg', HASH_A, Number.MAX_SAFE_INTEGER + 1),
    ],
    [],
  );
  assert.equal(invalidFields.ok, false);
  assert.equal(invalidFields.status, 'rejected');
  assert.ok(invalidFields.rejections.some((r) => r.name === 'Links/upper.jpg' && r.code === 'invalid-sha256'));
  assert.ok(invalidFields.rejections.some((r) => r.name === 'Links/neg.jpg' && r.code === 'invalid-size'));
  assert.ok(invalidFields.rejections.some((r) => r.name === 'Links/float.jpg' && r.code === 'invalid-size'));
  assert.ok(invalidFields.rejections.some((r) => r.name === 'Links/unsafe-int.jpg' && r.code === 'invalid-size'));
});

test('handles hostile untrusted objects, getters, sparse arrays, -0 sizes, and prototype keys safely', () => {
  let getterInvoked = false;
  const hostileEntry = {};
  Object.defineProperty(hostileEntry, 'name', {
    enumerable: true,
    get() {
      getterInvoked = true;
      return 'proof.pdf';
    },
  });
  Object.defineProperty(hostileEntry, 'sha256', { value: HASH_A, enumerable: true });
  Object.defineProperty(hostileEntry, 'sizeBytes', { value: 10, enumerable: true });

  const sparse = new Array<DeliveryInventoryEntry>(1);
  const hostileList = [hostileEntry] as unknown as readonly DeliveryInventoryEntry[];

  const hostileResult = compareDeliveryInventory(hostileList, sparse);
  assert.equal(getterInvoked, false);
  assert.equal(hostileResult.ok, false);
  assert.equal(hostileResult.status, 'rejected');
  assert.ok(hostileResult.rejections.some((r) => r.side === 'expected' && r.code === 'malformed-name'));
  assert.ok(hostileResult.rejections.some((r) => r.side === 'observed' && r.code === 'invalid-entry'));

  const protoKeys = compareDeliveryInventory(
    [
      entry('constructor', HASH_A, -0),
      entry('toString', HASH_B, 0),
      entry('__proto__', HASH_C, 12),
    ],
    [
      entry('__proto__', HASH_C, 12),
      entry('toString', HASH_B, 0),
      entry('constructor', HASH_A, 0),
    ],
  );
  assert.equal(protoKeys.ok, true);
  assert.equal(protoKeys.matchedCount, 3);
});

test('shuffled mismatch inputs produce byte-identical deterministic outputs', () => {
  const expectedA = [
    entry('proof.pdf', HASH_A, 500),
    entry('derivative.indd', HASH_A, 1000),
    entry('Links/same-size.jpg', HASH_A, 200),
    entry('Links/missing-b.jpg', HASH_B, 300),
    entry('Links/missing-a.jpg', HASH_C, 400),
  ];
  const observedA = [
    entry('proof.pdf', HASH_A, 500),
    entry('derivative.indd', HASH_B, 1200),
    entry('Links/same-size.jpg', HASH_D, 200),
    entry('Links/extra-b.jpg', HASH_C, 50),
    entry('Links/extra-a.jpg', HASH_D, 60),
  ];

  const expectedB = [...expectedA].reverse();
  const observedB = [...observedA].reverse();

  const resA = compareDeliveryInventory(expectedA, observedA);
  const resB = compareDeliveryInventory(expectedB, observedB);

  assert.equal(resA.ok, false);
  assert.equal(resA.status, 'mismatch');
  assert.deepEqual(resA, resB);
  assert.equal(JSON.stringify(resA), JSON.stringify(resB));
});

test('accepts empty inventories and exact 5000-entry boundary, rejects non-arrays', () => {
  const empty = compareDeliveryInventory([], []);
  assert.equal(empty.ok, true);
  assert.equal(empty.status, 'matched');
  assert.equal(empty.matchedCount, 0);

  const exactMax = Array.from({ length: MAX_DELIVERY_INVENTORY_ENTRIES }, (_, i) =>
    entry(`Links/img-${String(i).padStart(4, '0')}.jpg`, HASH_A, i),
  );
  const reversedMax = [...exactMax].reverse();
  const boundary = compareDeliveryInventory(exactMax, reversedMax);
  assert.equal(boundary.ok, true);
  assert.equal(boundary.status, 'matched');
  assert.equal(boundary.matchedCount, MAX_DELIVERY_INVENTORY_ENTRIES);

  const nonArray = compareDeliveryInventory(
    null as unknown as readonly DeliveryInventoryEntry[],
    {} as unknown as readonly DeliveryInventoryEntry[],
  );
  assert.equal(nonArray.ok, false);
  assert.equal(nonArray.status, 'rejected');
  assert.deepEqual(
    nonArray.rejections.map((r) => `${r.side}:${r.code}`),
    ['expected:invalid-list', 'observed:invalid-list'],
  );

  const negZero = compareDeliveryInventory([entry('empty.txt', HASH_A, -0)], []);
  assert.equal(negZero.status, 'mismatch');
  assert.equal(Object.is(negZero.missing[0]?.sizeBytes, 0), true);
});

test('accepts legitimate Turkish filenames, 255-byte UTF-8 limit, MAX_SAFE_INTEGER, and isolates output copies', () => {
  const turkishName = 'Links/Kapak_Şehir_Örnek_Çiçek_Ğ_Ü_İ_ı.jpg';
  const maxBytesName = 'ş'.repeat(125) + 'a.jpg';
  const tooLongName = 'ş'.repeat(125) + 'ab.jpg';

  const mutableExpected = [
    entry(turkishName, HASH_A, Number.MAX_SAFE_INTEGER),
    entry(maxBytesName, HASH_B, 0),
    entry('missing-copy.pdf', HASH_C, 42),
  ];
  const observed = [
    entry(maxBytesName, HASH_B, 0),
    entry(turkishName, HASH_A, Number.MAX_SAFE_INTEGER),
  ];

  const result = compareDeliveryInventory(mutableExpected, observed);
  assert.equal(result.ok, false);
  assert.equal(result.status, 'mismatch');
  assert.equal(result.matchedCount, 2);
  assert.equal(result.missing.length, 1);

  mutableExpected.pop();
  assert.equal(result.missing[0]?.name, 'missing-copy.pdf');
  assert.equal(result.missing[0]?.sizeBytes, 42);

  const overLength = compareDeliveryInventory([entry(tooLongName, HASH_A, 1)], []);
  assert.equal(overLength.ok, false);
  assert.equal(overLength.status, 'rejected');
  assert.equal(overLength.rejections[0]?.code, 'malformed-name');

  const observedDup = compareDeliveryInventory(
    [entry('Links/a.jpg', HASH_A, 10)],
    [entry('Links/a.jpg', HASH_A, 10), entry('Links/a.jpg', HASH_B, 10)],
  );
  assert.equal(observedDup.ok, false);
  assert.equal(observedDup.status, 'rejected');
  assert.equal(observedDup.missing.length, 0);
  assert.equal(observedDup.unexpected.length, 0);
  assert.equal(
    observedDup.rejections.filter((r) => r.side === 'observed' && r.code === 'duplicate-name').length,
    2,
  );
});

test('handles adversarial untrusted inputs: null-prototype records, huge sparse DoS, NaN/Infinity/BigInt, NFD İ, and NFKC whitespace', () => {
  const nullProtoEntry = Object.assign(Object.create(null) as Record<string, unknown>, {
    name: 'manifest.json',
    sha256: HASH_A,
    sizeBytes: 64,
    extraUntrusted: 'must-not-leak',
  }) as unknown as DeliveryInventoryEntry;

  const nullProtoRes = compareDeliveryInventory([nullProtoEntry], []);
  assert.equal(nullProtoRes.status, 'mismatch');
  assert.deepEqual(nullProtoRes.missing, [{ name: 'manifest.json', sha256: HASH_A, sizeBytes: 64 }]);
  assert.equal('extraUntrusted' in (nullProtoRes.missing[0] as object), false);

  const hugeSparse = new Array<DeliveryInventoryEntry>(1_000_000_000);
  const dosRes = compareDeliveryInventory(hugeSparse, []);
  assert.equal(dosRes.status, 'rejected');
  assert.equal(dosRes.rejections[0]?.code, 'list-limit-exceeded');

  const badSizes = compareDeliveryInventory(
    [
      entry('a.pdf', HASH_A, Number.NaN),
      entry('b.pdf', HASH_A, Number.POSITIVE_INFINITY),
      entry('c.pdf', HASH_A, Number.NEGATIVE_INFINITY),
      { name: 'd.pdf', sha256: HASH_A, sizeBytes: '10' } as unknown as DeliveryInventoryEntry,
      { name: 'e.pdf', sha256: HASH_A, sizeBytes: 10n } as unknown as DeliveryInventoryEntry,
    ],
    [],
  );
  assert.equal(badSizes.status, 'rejected');
  assert.equal(badSizes.rejections.filter((r) => r.code === 'invalid-size').length, 5);

  const nfdDottedI = compareDeliveryInventory(
    [entry('Links/Kapak_I\u0307.jpg', HASH_A, 10)],
    [entry('Links/Kapak_\u0130.jpg', HASH_A, 10)],
  );
  assert.equal(nfdDottedI.status, 'rejected');
  assert.ok(nfdDottedI.rejections.some((r) => r.code === 'normalized-collision' && r.side === 'cross-list'));

  const nfkcLeadingSpace = compareDeliveryInventory([entry('Links/\u00a8foo.jpg', HASH_A, 10)], []);
  assert.equal(nfkcLeadingSpace.status, 'rejected');
  assert.equal(nfkcLeadingSpace.rejections[0]?.code, 'malformed-name');
});
