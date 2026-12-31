import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALLOWED_INBOX_EXTENSIONS,
  MAX_INBOX_TREE_DEPTH,
  MAX_INBOX_TREE_ENTRIES,
  planInboxTree,
  type InboxTreeEntry,
  type InboxTreeLimits,
} from '../src/server/production/inbox-tree.ts';

const DEFAULT_LIMITS: InboxTreeLimits = {
  maxDepth: MAX_INBOX_TREE_DEPTH,
  maxEntries: MAX_INBOX_TREE_ENTRIES,
};

function file(id: string, segments: readonly string[], size = 1024): InboxTreeEntry {
  return { id, segments, kind: 'file', size };
}

function dir(id: string, segments: readonly string[]): InboxTreeEntry {
  return { id, segments, kind: 'directory', size: 0 };
}

function symlink(id: string, segments: readonly string[]): InboxTreeEntry {
  return { id, segments, kind: 'symlink', size: 0 };
}

function other(id: string, segments: readonly string[]): InboxTreeEntry {
  return { id, segments, kind: 'other', size: 0 };
}

describe('planInboxTree — limits and whole-plan failures', () => {
  it('accepts empty entry list with valid limits', () => {
    const res = planInboxTree([], { maxDepth: 1, maxEntries: 1 });
    assert.deepEqual(res, {
      ok: true,
      acceptedFileIds: [],
      acceptedFiles: [],
      rejected: [],
    });
  });

  it('fails whole plan on invalid limits (zero, negative, float, NaN, Infinity, above cap)', () => {
    const badLimits: InboxTreeLimits[] = [
      { maxDepth: 0, maxEntries: 10 },
      { maxDepth: -1, maxEntries: 10 },
      { maxDepth: 1.5, maxEntries: 10 },
      { maxDepth: Number.NaN, maxEntries: 10 },
      { maxDepth: Number.POSITIVE_INFINITY, maxEntries: 10 },
      { maxDepth: 9, maxEntries: 10 },
      { maxDepth: 4, maxEntries: 0 },
      { maxDepth: 4, maxEntries: -5 },
      { maxDepth: 4, maxEntries: 2000.1 },
      { maxDepth: 4, maxEntries: 2001 },
      { maxDepth: 4, maxEntries: Number.MAX_SAFE_INTEGER },
    ];
    for (const limits of badLimits) {
      const res = planInboxTree([], limits);
      assert.deepEqual(res, { ok: false, error: 'INVALID_LIMITS' });
    }
  });

  it('fails whole plan on total overflow (> maxEntries) and accepts exact maxEntries boundary', () => {
    const exactEntries = Array.from({ length: 3 }, (_, i) => file(`f${i}`, [`doc-${i}.docx`]));
    const okRes = planInboxTree(exactEntries, { maxDepth: 1, maxEntries: 3 });
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.acceptedFileIds.length, 3);
    }

    const overflowEntries = [...exactEntries, file('f3', ['doc-3.docx'])];
    const failRes = planInboxTree(overflowEntries, { maxDepth: 1, maxEntries: 3 });
    assert.deepEqual(failRes, { ok: false, error: 'MAX_ENTRIES_EXCEEDED' });
  });

  it('accepts exactly 2000 entries and fails at 2001', () => {
    const entries2000 = Array.from({ length: 2000 }, (_, i) =>
      file(`id-${String(i).padStart(4, '0')}`, [`file-${String(i).padStart(4, '0')}.pdf`]),
    );
    const resOk = planInboxTree(entries2000, DEFAULT_LIMITS);
    assert.equal(resOk.ok, true);
    if (resOk.ok) {
      assert.equal(resOk.acceptedFileIds.length, 2000);
      assert.equal(resOk.rejected.length, 0);
    }

    const resFail = planInboxTree(
      [...entries2000, file('id-2000', ['file-2000.pdf'])],
      DEFAULT_LIMITS,
    );
    assert.deepEqual(resFail, { ok: false, error: 'MAX_ENTRIES_EXCEEDED' });
  });

  it('fails whole plan on duplicate IDs even across different kinds or rejected entries', () => {
    const res = planInboxTree(
      [dir('dup', ['articles']), file('dup', ['articles', 'story.txt'])],
      DEFAULT_LIMITS,
    );
    assert.deepEqual(res, { ok: false, error: 'DUPLICATE_ID' });
  });

  it('fails whole plan on missing parent directory or non-directory parent file', () => {
    const missingParent = planInboxTree(
      [file('f1', ['missing', 'story.docx'])],
      DEFAULT_LIMITS,
    );
    assert.deepEqual(missingParent, { ok: false, error: 'MISSING_PARENT_DIRECTORY' });

    const fileAsParent = planInboxTree(
      [file('f1', ['a.docx']), file('f2', ['a.docx', 'child.docx'])],
      DEFAULT_LIMITS,
    );
    assert.deepEqual(fileAsParent, { ok: false, error: 'MISSING_PARENT_DIRECTORY' });

    const otherAsParent = planInboxTree(
      [other('o1', ['fifo']), file('f2', ['fifo', 'child.docx'])],
      DEFAULT_LIMITS,
    );
    assert.deepEqual(otherAsParent, { ok: false, error: 'MISSING_PARENT_DIRECTORY' });
  });
});

describe('planInboxTree — segment guards, depth, kinds, and allowlist', () => {
  it('rejects empty, dot, dot-dot, hidden, lockfile, slash, backslash, control, and surrounding whitespace segments', () => {
    const entries: InboxTreeEntry[] = [
      file('empty-arr', []),
      file('empty-seg', ['']),
      file('dot', ['.']),
      file('dot-dot', ['..']),
      file('hidden', ['.DS_Store']),
      file('hidden-docx', ['.secret.docx']),
      file('lockfile', ['~$manuscript.docx']),
      file('slash', ['sub/file.docx']),
      file('backslash', ['sub\\file.docx']),
      file('nul-char', ['bad\u0000.docx']),
      file('newline-char', ['bad\n.docx']),
      file('c1-ctrl', ['bad\u0085.docx']),
      file('lead-space', [' lead.docx']),
      file('trail-space', ['trail.docx ']),
      file('nbsp-space', ['\u00A0nbsp.docx']),
      file('valid', ['good.docx']),
    ];

    const res = planInboxTree(entries, DEFAULT_LIMITS);
    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.deepEqual(res.acceptedFileIds, ['valid']);
    const byId = new Map(res.rejected.map((r) => [r.id, r.reason]));
    assert.equal(byId.get('empty-arr'), 'EMPTY_SEGMENT');
    assert.equal(byId.get('empty-seg'), 'EMPTY_SEGMENT');
    assert.equal(byId.get('dot'), 'DOT_SEGMENT');
    assert.equal(byId.get('dot-dot'), 'DOT_DOT_SEGMENT');
    assert.equal(byId.get('hidden'), 'HIDDEN_SEGMENT');
    assert.equal(byId.get('hidden-docx'), 'HIDDEN_SEGMENT');
    assert.equal(byId.get('lockfile'), 'LOCKFILE_SEGMENT');
    assert.equal(byId.get('slash'), 'SLASH_IN_SEGMENT');
    assert.equal(byId.get('backslash'), 'BACKSLASH_IN_SEGMENT');
    assert.equal(byId.get('nul-char'), 'CONTROL_CHARACTER');
    assert.equal(byId.get('newline-char'), 'CONTROL_CHARACTER');
    assert.equal(byId.get('c1-ctrl'), 'CONTROL_CHARACTER');
    assert.equal(byId.get('lead-space'), 'SURROUNDING_WHITESPACE');
    assert.equal(byId.get('trail-space'), 'SURROUNDING_WHITESPACE');
    assert.equal(byId.get('nbsp-space'), 'SURROUNDING_WHITESPACE');
  });

  it('enforces maxDepth boundary including cap of 8', () => {
    const entries: InboxTreeEntry[] = [];
    const pathSoFar: string[] = [];
    for (let depth = 1; depth <= 8; depth++) {
      pathSoFar.push(`d${depth}`);
      entries.push(dir(`dir-${depth}`, [...pathSoFar]));
    }
    // Depth 8 file (under d1..d7)
    entries.push(file('ok-depth-8', ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'ok.docx']));
    // Depth 9 file (under d1..d8)
    entries.push(file('too-deep-9', ['d1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8', 'no.docx']));

    const res = planInboxTree(entries, { maxDepth: 8, maxEntries: 100 });
    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.deepEqual(res.acceptedFileIds, ['ok-depth-8']);
    assert.deepEqual(res.rejected, [{ id: 'too-deep-9', reason: 'MAX_DEPTH_EXCEEDED' }]);
  });

  it('rejects symlinks and propagates rejection to all symlink descendants', () => {
    const entries: InboxTreeEntry[] = [
      symlink('s1', ['link']),
      dir('s1-sub', ['link', 'nested']),
      file('s1-file', ['link', 'nested', 'story.docx']),
      file('ok', ['real.docx']),
    ];

    const res = planInboxTree(entries, DEFAULT_LIMITS);
    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.deepEqual(res.acceptedFileIds, ['ok']);
    const byId = new Map(res.rejected.map((r) => [r.id, r.reason]));
    assert.equal(byId.get('s1'), 'SYMLINK');
    assert.equal(byId.get('s1-sub'), 'REJECTED_PARENT');
    assert.equal(byId.get('s1-file'), 'REJECTED_PARENT');
  });

  it('rejects other kinds, unknown extensions, and invalid sizes while accepting all allowlisted extensions', () => {
    const entries: InboxTreeEntry[] = [
      ...[...ALLOWED_INBOX_EXTENSIONS].map((ext) => file(`ok-${ext}`, [`sample.${ext}`])),
      file('ok-upper', ['UPPER.DOCX']),
      file('no-ext', ['README']),
      file('unknown-ext', ['notes.txt']),
      file('exec-ext', ['script.sh']),
      file('turkish-ext', ['doc.T\u0130F']), // Turkish dotted capital I is not ASCII I
      file('neg-size', ['neg.docx'], -1),
      file('nan-size', ['nan.docx'], Number.NaN),
      other('other-1', ['socket.docx']),
    ];

    const res = planInboxTree(entries, DEFAULT_LIMITS);
    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.equal(res.acceptedFileIds.length, ALLOWED_INBOX_EXTENSIONS.size + 1);
    const byId = new Map(res.rejected.map((r) => [r.id, r.reason]));
    assert.equal(byId.get('no-ext'), 'UNKNOWN_FILE_EXTENSION');
    assert.equal(byId.get('unknown-ext'), 'UNKNOWN_FILE_EXTENSION');
    assert.equal(byId.get('exec-ext'), 'UNKNOWN_FILE_EXTENSION');
    assert.equal(byId.get('turkish-ext'), 'UNKNOWN_FILE_EXTENSION');
    assert.equal(byId.get('neg-size'), 'INVALID_SIZE');
    assert.equal(byId.get('nan-size'), 'INVALID_SIZE');
    assert.equal(byId.get('other-1'), 'UNSUPPORTED_KIND');
  });
});

describe('planInboxTree — collisions, parent propagation, Turkish names, and determinism', () => {
  it('rejects both sides of NFC and case collisions and propagates colliding parent directories', () => {
    const entries: InboxTreeEntry[] = [
      // NFC vs NFD collision for Turkish "çiçek.docx"
      file('nfc-1', ['\u00e7i\u00e7ek.docx']),
      file('nfc-2', ['c\u0327ic\u0327ek.docx']),
      // Case collision for directories
      dir('dir-upper', ['Bölüm']),
      dir('dir-lower', ['bölüm']),
      file('child-upper', ['Bölüm', 'a.docx']),
      file('child-lower', ['bölüm', 'b.docx']),
      // Valid file
      file('safe', ['kapak.idml']),
    ];

    const res = planInboxTree(entries, DEFAULT_LIMITS);
    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.deepEqual(res.acceptedFileIds, ['safe']);
    const byId = new Map(res.rejected.map((r) => [r.id, r.reason]));
    assert.equal(byId.get('nfc-1'), 'NFC_COLLISION');
    assert.equal(byId.get('nfc-2'), 'NFC_COLLISION');
    assert.equal(byId.get('dir-upper'), 'CASE_COLLISION');
    assert.equal(byId.get('dir-lower'), 'CASE_COLLISION');
    assert.equal(byId.get('child-upper'), 'REJECTED_PARENT');
    assert.equal(byId.get('child-lower'), 'REJECTED_PARENT');
  });

  it('handles Turkish names: preserves original spelling, detects Turkish NFC/case collisions, and sorts locale-independently', () => {
    const entries: InboxTreeEntry[] = [
      file('tr-s', ['Şehir.docx']),
      file('tr-i-dotless', ['ışık.docx']),
      file('tr-I-dotted', ['\u0130stanbul.docx']),
      file('tr-c', ['Çerçeve.pdf']),
      file('tr-g', ['Ğümüş.png']),
      file('tr-ascii', ['apple.docx']),
      // Collision: I + combining dot above (NFD) vs İ (NFC)
      dir('tr-dir', ['dosyalar']),
      file('tr-nfc-1', ['dosyalar', '\u0130zmir.docx']),
      file('tr-nfc-2', ['dosyalar', 'I\u0307zmir.docx']),
    ];

    const res = planInboxTree(entries, DEFAULT_LIMITS);
    assert.equal(res.ok, true);
    if (!res.ok) return;

    // Original spelling preserved verbatim
    assert.deepEqual(
      res.acceptedFiles.map((f) => f.segments[0]),
      ['apple.docx', 'Çerçeve.pdf', 'Ğümüş.png', 'İ\u0073tanbul.docx', 'ışık.docx', 'Şehir.docx'],
    );
    assert.deepEqual(res.acceptedFileIds, [
      'tr-ascii',
      'tr-c',
      'tr-g',
      'tr-I-dotted',
      'tr-i-dotless',
      'tr-s',
    ]);
    assert.deepEqual(res.rejected, [
      { id: 'tr-nfc-2', reason: 'NFC_COLLISION' },
      { id: 'tr-nfc-1', reason: 'NFC_COLLISION' },
    ]);
  });

  it('allows identical basenames in sibling directories while rejecting duplicate basenames in the same directory', () => {
    const entries: InboxTreeEntry[] = [
      dir('d1', ['bolum-1']),
      dir('d2', ['bolum-2']),
      file('f1', ['bolum-1', 'giris.docx']),
      file('f2', ['bolum-2', 'giris.docx']),
      dir('d3', ['bolum-3']),
      file('dup-a', ['bolum-3', 'giris.docx']),
      file('dup-b', ['bolum-3', 'giris.docx']),
    ];

    const res = planInboxTree(entries, DEFAULT_LIMITS);
    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.deepEqual(res.acceptedFileIds, ['f1', 'f2']);
    assert.deepEqual(res.rejected, [
      { id: 'dup-a', reason: 'NFC_COLLISION' },
      { id: 'dup-b', reason: 'NFC_COLLISION' },
    ]);
  });

  it('produces identical deterministic output regardless of input order and does not mutate inputs', () => {
    const original: InboxTreeEntry[] = [
      file('f-z', ['b', 'z.pdf']),
      dir('d-b', ['b']),
      file('f-a', ['a', 'a.docx']),
      dir('d-a', ['a']),
      file('f-bad', ['a', '.hidden.docx']),
    ];
    const snapshot = JSON.stringify(original);

    const res1 = planInboxTree(original, DEFAULT_LIMITS);
    const res2 = planInboxTree([...original].reverse(), DEFAULT_LIMITS);

    assert.equal(JSON.stringify(original), snapshot);
    assert.deepEqual(res1, res2);
  });

  it('handles 3-way NFC + case collisions, directory-vs-file exact path collisions, -0 size, and unknown runtime kind', () => {
    const entries: InboxTreeEntry[] = [
      // 3-way collision: NFC + NFD + uppercase
      file('c1', ['\u00e1.docx']),
      file('c2', ['a\u0301.docx']),
      file('c3', ['\u00c1.docx']),
      // Exact-path directory vs file collision with child
      dir('dir-same', ['shared']),
      file('file-same', ['shared']),
      file('child-under-shared', ['shared', 'nested.docx']),
      // -0 size normalized to +0
      file('zero-neg', ['empty.pdf'], -0),
      // Unknown runtime kind
      { id: 'bad-kind', segments: ['weird.docx'], kind: 'fifo' as InboxTreeEntry['kind'], size: 10 },
    ];

    const res = planInboxTree(entries, DEFAULT_LIMITS);
    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.deepEqual(res.acceptedFileIds, ['zero-neg']);
    assert.equal(Object.is(res.acceptedFiles[0].size, 0), true);
    const byId = new Map(res.rejected.map((r) => [r.id, r.reason]));
    assert.equal(byId.get('c1'), 'NFC_COLLISION');
    assert.equal(byId.get('c2'), 'NFC_COLLISION');
    assert.equal(byId.get('c3'), 'CASE_COLLISION');
    assert.equal(byId.get('dir-same'), 'NFC_COLLISION');
    assert.equal(byId.get('file-same'), 'UNKNOWN_FILE_EXTENSION');
    assert.equal(byId.get('child-under-shared'), 'REJECTED_PARENT');
    assert.equal(byId.get('bad-kind'), 'UNSUPPORTED_KIND');
  });

  it('safely handles prototype-polluting names/IDs and strictly respects Object.freeze inputs', () => {
    const seg1 = Object.freeze(['__proto__']);
    const seg2 = Object.freeze(['__proto__', 'constructor.docx']);
    const seg3 = Object.freeze(['toString.pdf']);
    const entries = Object.freeze([
      Object.freeze(dir('__proto__', seg1)),
      Object.freeze(file('constructor', seg2, 512)),
      Object.freeze(file('toString', seg3, 256)),
    ]);
    const limits = Object.freeze({ maxDepth: 4, maxEntries: 10 });

    const res = planInboxTree(entries, limits);
    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.deepEqual(res.acceptedFileIds, ['constructor', 'toString']);
    assert.deepEqual(res.acceptedFiles[0].segments, ['__proto__', 'constructor.docx']);
    assert.equal(res.rejected.length, 0);
  });

  it('enforces bounded overflow check before inspecting duplicate IDs or missing parents', () => {
    const entries: InboxTreeEntry[] = [
      file('dup', ['missing', 'a.docx']),
      file('dup', ['missing', 'b.docx']),
    ];
    const res = planInboxTree(entries, { maxDepth: 4, maxEntries: 1 });
    assert.deepEqual(res, { ok: false, error: 'MAX_ENTRIES_EXCEEDED' });
  });

  it('enforces maxDepth=1 boundary, deep missing grandparent, and symlink-vs-dir collision cascade', () => {
    const depth1Res = planInboxTree(
      [
        dir('d1', ['folder']),
        file('f1', ['top.docx']),
        file('f2', ['folder', 'nested.docx']),
      ],
      { maxDepth: 1, maxEntries: 10 },
    );
    assert.equal(depth1Res.ok, true);
    if (depth1Res.ok) {
      assert.deepEqual(depth1Res.acceptedFileIds, ['f1']);
      assert.deepEqual(depth1Res.rejected, [{ id: 'f2', reason: 'MAX_DEPTH_EXCEEDED' }]);
    }

    const missingGrandparent = planInboxTree(
      [dir('d2', ['a', 'b']), file('f1', ['a', 'b', 'c.docx'])],
      DEFAULT_LIMITS,
    );
    assert.deepEqual(missingGrandparent, { ok: false, error: 'MISSING_PARENT_DIRECTORY' });

    const symCascade = planInboxTree(
      [
        symlink('s1', ['kapak']),
        dir('d1', ['KAPAK']),
        file('f1', ['KAPAK', 'sayfa.idml']),
        file('ok', ['metin.docx']),
      ],
      DEFAULT_LIMITS,
    );
    assert.equal(symCascade.ok, true);
    if (symCascade.ok) {
      assert.deepEqual(symCascade.acceptedFileIds, ['ok']);
      const byId = new Map(symCascade.rejected.map((r) => [r.id, r.reason]));
      assert.equal(byId.get('s1'), 'SYMLINK');
      assert.equal(byId.get('d1'), 'CASE_COLLISION');
      assert.equal(byId.get('f1'), 'REJECTED_PARENT');
    }
  });

  it('remains identical across arbitrary input permutations including children-before-parents', () => {
    const base: InboxTreeEntry[] = [
      file('f3', ['bolum', 'alt', 'son.pdf']),
      dir('d2', ['bolum', 'alt']),
      file('f1', ['bolum', 'ilk.docx']),
      dir('d1', ['bolum']),
      file('f2', ['ozet.png']),
      symlink('s1', ['kisayol']),
      file('sf', ['kisayol', 'hedef.docx']),
    ];
    const expected = planInboxTree(base, DEFAULT_LIMITS);
    const permutations: InboxTreeEntry[][] = [
      [...base].reverse(),
      [base[3], base[1], base[2], base[0], base[4], base[5], base[6]],
      [base[6], base[5], base[4], base[3], base[2], base[1], base[0]],
      [base[4], base[0], base[6], base[2], base[1], base[3], base[5]],
    ];
    for (const perm of permutations) {
      assert.deepEqual(planInboxTree(perm, DEFAULT_LIMITS), expected);
    }
  });

  it('handles multi-dot filenames, MAX_SAFE_INTEGER size boundary, directory named like a file, and 5-level propagation', () => {
    const entries: InboxTreeEntry[] = [
      file('multi-dot', ['say\u0131.2026.IDML'], Number.MAX_SAFE_INTEGER),
      file('unsafe-size', ['huge.pdf'], Number.MAX_SAFE_INTEGER + 1),
      dir('dir-like-file', ['kapak.docx']),
      file('child-in-dir-like-file', ['kapak.docx', 'ic.png']),
      // 5-level propagation from rejected root directory (INVALID_SIZE)
      { id: 'r1', segments: ['l1'], kind: 'directory', size: -5 },
      dir('r2', ['l1', 'l2']),
      dir('r3', ['l1', 'l2', 'l3']),
      dir('r4', ['l1', 'l2', 'l3', 'l4']),
      file('r5', ['l1', 'l2', 'l3', 'l4', 'leaf.docx']),
    ];

    const res = planInboxTree(entries, DEFAULT_LIMITS);
    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.deepEqual(res.acceptedFileIds, ['child-in-dir-like-file', 'multi-dot']);
    const byId = new Map(res.rejected.map((r) => [r.id, r.reason]));
    assert.equal(byId.get('unsafe-size'), 'INVALID_SIZE');
    assert.equal(byId.get('r1'), 'INVALID_SIZE');
    assert.equal(byId.get('r2'), 'REJECTED_PARENT');
    assert.equal(byId.get('r3'), 'REJECTED_PARENT');
    assert.equal(byId.get('r4'), 'REJECTED_PARENT');
    assert.equal(byId.get('r5'), 'REJECTED_PARENT');
  });
});
