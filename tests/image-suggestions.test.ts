import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_ARTICLES,
  MAX_IMAGES,
  suggestArticleImages,
  type ArticleImageSuggestionInput,
  type ImageCandidateInput,
} from '../src/server/production/image-suggestions.ts';

function hexHash(seed: number): string {
  return seed.toString(16).padStart(64, '0');
}

test('Turkish dotted/dotless I, NFC normalization, and whitespace normalization', () => {
  const articles: readonly ArticleImageSuggestionInput[] = [
    { position: 1, stem: '  İstanbul   Kültür  ', folderRef: 'folder-a' },
    { position: 2, stem: 'IŞIK   DOSYASI', folderRef: 'folder-a' },
    { position: 3, stem: 'İŞIK DOSYASI', folderRef: 'folder-a' },
    { position: 4, stem: 's\u0327ehir', folderRef: 'folder-a' },
  ];

  // NFD decomposed capital I + combining dot above -> NFC 'İ' -> Turkish lowercase 'i'
  const nfdIstanbul = 'I\u0307stanbul\t\nkültür';

  const images: readonly ImageCandidateInput[] = [
    { id: 'img-1', stem: nfdIstanbul, folderRef: 'folder-a', sha256: hexHash(1), assigned: false },
    { id: 'img-2', stem: '  ışık\n\tdosyası ', folderRef: 'folder-a', sha256: hexHash(2), assigned: false },
    { id: 'img-3', stem: 'işık dosyası', folderRef: 'folder-a', sha256: hexHash(3), assigned: false },
    { id: 'img-4', stem: 'ŞEHİR', folderRef: 'folder-a', sha256: hexHash(4), assigned: false },
  ];

  const result = suggestArticleImages(articles, images);

  assert.deepEqual(result, [
    {
      imageId: 'img-1',
      status: 'suggested',
      suggestedPosition: 1,
      candidatePositions: [1],
      evidence: ['exact-normalized-stem', 'same-folder-match'],
    },
    {
      imageId: 'img-2',
      status: 'suggested',
      suggestedPosition: 2,
      candidatePositions: [2],
      evidence: ['exact-normalized-stem', 'same-folder-match'],
    },
    {
      imageId: 'img-3',
      status: 'suggested',
      suggestedPosition: 3,
      candidatePositions: [3],
      evidence: ['exact-normalized-stem', 'same-folder-match'],
    },
    {
      imageId: 'img-4',
      status: 'suggested',
      suggestedPosition: 4,
      candidatePositions: [4],
      evidence: ['exact-normalized-stem', 'same-folder-match'],
    },
  ]);
});

test('does not perform fuzzy matching or punctuation folding', () => {
  const articles: readonly ArticleImageSuggestionInput[] = [
    { position: 1, stem: 'kapak-dosyasi', folderRef: 'f1' },
    { position: 2, stem: 'portre', folderRef: 'f1' },
  ];
  const images: readonly ImageCandidateInput[] = [
    { id: 'img-1', stem: 'kapak dosyasi', folderRef: 'f1', sha256: hexHash(10), assigned: false },
    { id: 'img-2', stem: 'portre_01', folderRef: 'f1', sha256: hexHash(11), assigned: false },
  ];

  const result = suggestArticleImages(articles, images);
  assert.deepEqual(result, [
    {
      imageId: 'img-1',
      status: 'unmatched',
      suggestedPosition: null,
      candidatePositions: [],
      evidence: ['no-stem-match'],
    },
    {
      imageId: 'img-2',
      status: 'unmatched',
      suggestedPosition: null,
      candidatePositions: [],
      evidence: ['no-stem-match'],
    },
  ]);
});

test('ranks same-folder matches first and resolves duplicate stems across different folders', () => {
  const articles: readonly ArticleImageSuggestionInput[] = [
    { position: 4, stem: 'kapak', folderRef: 'folder-b' },
    { position: 2, stem: 'kapak', folderRef: 'folder-a' },
  ];
  const images: readonly ImageCandidateInput[] = [
    { id: 'img-a', stem: 'KAPAK', folderRef: 'folder-a', sha256: hexHash(20), assigned: false },
    { id: 'img-b', stem: 'kapak', folderRef: 'folder-b', sha256: hexHash(21), assigned: false },
    { id: 'img-c', stem: 'kapak', folderRef: 'folder-c', sha256: hexHash(22), assigned: false },
  ];

  // With img-c present, img-c has tied cross-folder top tier [2, 4], conservatively triggering competition
  const result = suggestArticleImages(articles, images);
  assert.equal(result[0]?.imageId, 'img-a');
  assert.equal(result[0]?.status, 'ambiguous');
  assert.equal(result[0]?.suggestedPosition, null);
  assert.deepEqual(result[0]?.candidatePositions, [2, 4]);
  assert.ok(result[0]?.evidence.includes('same-folder-ranked-first'));
  assert.ok(result[0]?.evidence.includes('competing-images-for-article'));

  assert.equal(result[2]?.imageId, 'img-c');
  assert.equal(result[2]?.status, 'ambiguous');
  assert.equal(result[2]?.suggestedPosition, null);
  assert.deepEqual(result[2]?.candidatePositions, [2, 4]);
  assert.ok(result[2]?.evidence.includes('tied-candidates'));

  // Without img-c, img-a and img-b cleanly disambiguate to their own folders
  const cleanResult = suggestArticleImages(articles, images.slice(0, 2));
  assert.deepEqual(cleanResult, [
    {
      imageId: 'img-a',
      status: 'suggested',
      suggestedPosition: 2,
      candidatePositions: [2, 4],
      evidence: ['exact-normalized-stem', 'same-folder-match', 'cross-folder-match', 'same-folder-ranked-first'],
    },
    {
      imageId: 'img-b',
      status: 'suggested',
      suggestedPosition: 4,
      candidatePositions: [4, 2],
      evidence: ['exact-normalized-stem', 'same-folder-match', 'cross-folder-match', 'same-folder-ranked-first'],
    },
  ]);
});

test('marks duplicate stems in same folder and competing images for one article as ambiguous', () => {
  const sameFolderTie = suggestArticleImages(
    [
      { position: 5, stem: 'roportaj', folderRef: 'folder-x' },
      { position: 2, stem: 'ROPORTAJ', folderRef: 'folder-x' },
    ],
    [{ id: 'img-1', stem: 'roportaj', folderRef: 'folder-x', sha256: hexHash(30), assigned: false }],
  );
  assert.deepEqual(sameFolderTie, [
    {
      imageId: 'img-1',
      status: 'ambiguous',
      suggestedPosition: null,
      candidatePositions: [2, 5],
      evidence: ['exact-normalized-stem', 'same-folder-match', 'tied-candidates'],
    },
  ]);

  const competingImages = suggestArticleImages(
    [{ position: 7, stem: 'dosya', folderRef: 'f1' }],
    [
      { id: 'img-1', stem: 'dosya', folderRef: 'f1', sha256: hexHash(31), assigned: false },
      { id: 'img-2', stem: 'DOSYA', folderRef: 'f2', sha256: hexHash(32), assigned: false },
    ],
  );
  assert.deepEqual(competingImages, [
    {
      imageId: 'img-1',
      status: 'ambiguous',
      suggestedPosition: null,
      candidatePositions: [7],
      evidence: ['exact-normalized-stem', 'same-folder-match', 'competing-images-for-article'],
    },
    {
      imageId: 'img-2',
      status: 'ambiguous',
      suggestedPosition: null,
      candidatePositions: [7],
      evidence: ['exact-normalized-stem', 'cross-folder-match', 'competing-images-for-article'],
    },
  ]);
});

test('missing, empty, or whitespace-only folderRefs never match as same-folder', () => {
  const result = suggestArticleImages(
    [
      { position: 1, stem: 'gorsel', folderRef: null },
      { position: 2, stem: 'gorsel', folderRef: '   ' },
      { position: 3, stem: 'gorsel', folderRef: undefined },
    ],
    [{ id: 'img-1', stem: 'gorsel', folderRef: '   ', sha256: hexHash(35), assigned: false }],
  );
  assert.deepEqual(result, [
    {
      imageId: 'img-1',
      status: 'ambiguous',
      suggestedPosition: null,
      candidatePositions: [1, 2, 3],
      evidence: ['exact-normalized-stem', 'cross-folder-match', 'tied-candidates'],
    },
  ]);
});

test('marks duplicate content hashes with distinct IDs (including preassigned) as needing review', () => {
  const sharedHash = 'a'.repeat(64);
  const articles: readonly ArticleImageSuggestionInput[] = [
    { position: 1, stem: 'alfa', folderRef: 'f1' },
    { position: 2, stem: 'beta', folderRef: 'f1' },
  ];
  const images: readonly ImageCandidateInput[] = [
    { id: 'img-1', stem: 'alfa', folderRef: 'f1', sha256: sharedHash, assigned: false },
    { id: 'img-2', stem: 'beta', folderRef: 'f1', sha256: sharedHash.toUpperCase(), assigned: true },
  ];

  const result = suggestArticleImages(articles, images);
  assert.deepEqual(result, [
    {
      imageId: 'img-1',
      status: 'ambiguous',
      suggestedPosition: null,
      candidatePositions: [1],
      evidence: ['exact-normalized-stem', 'same-folder-match', 'duplicate-content-hash'],
    },
    {
      imageId: 'img-2',
      status: 'already-assigned',
      suggestedPosition: null,
      candidatePositions: [],
      evidence: ['already-assigned', 'duplicate-content-hash'],
    },
  ]);
});

test('handles empty keys and preassigned images', () => {
  const articles: readonly ArticleImageSuggestionInput[] = [
    { position: 1, stem: '   \t\n ', folderRef: 'f1' },
    { position: 2, stem: 'makale', folderRef: 'f1' },
  ];
  const images: readonly ImageCandidateInput[] = [
    { id: 'img-empty', stem: '   ', folderRef: 'f1', sha256: hexHash(40), assigned: false },
    { id: 'img-preassigned', stem: 'makale', folderRef: 'f1', sha256: hexHash(41), assigned: true },
    { id: 'img-free', stem: 'makale', folderRef: 'f1', sha256: hexHash(42), assigned: false },
  ];

  const result = suggestArticleImages(articles, images);
  assert.deepEqual(result, [
    {
      imageId: 'img-empty',
      status: 'unmatched',
      suggestedPosition: null,
      candidatePositions: [],
      evidence: ['empty-stem'],
    },
    {
      imageId: 'img-free',
      status: 'suggested',
      suggestedPosition: 2,
      candidatePositions: [2],
      evidence: ['exact-normalized-stem', 'same-folder-match'],
    },
    {
      imageId: 'img-preassigned',
      status: 'already-assigned',
      suggestedPosition: null,
      candidatePositions: [],
      evidence: ['already-assigned'],
    },
  ]);
});

test('guarantees permutation stability across articles and images and does not mutate inputs', () => {
  const sharedHash = 'b'.repeat(64);
  const articles: ArticleImageSuggestionInput[] = [
    { position: 4, stem: 'İstanbul', folderRef: 'f-1' },
    { position: 1, stem: 'İstanbul', folderRef: 'f-2' },
    { position: 2, stem: 'Sinema', folderRef: 'f-1' },
    { position: 3, stem: 'Tiyatro', folderRef: 'f-1' },
  ];
  const images: ImageCandidateInput[] = [
    { id: 'img-z', stem: 'istanbul', folderRef: 'f-1', sha256: hexHash(50), assigned: false },
    { id: 'img-a', stem: 'sinema', folderRef: 'f-9', sha256: sharedHash, assigned: false },
    { id: 'img-m', stem: 'tiyatro', folderRef: 'f-1', sha256: sharedHash, assigned: false },
    { id: 'img-b', stem: 'yok', folderRef: 'f-1', sha256: hexHash(52), assigned: false },
  ];

  const frozenArticles = Object.freeze(articles.map((a) => Object.freeze({ ...a })));
  const frozenImages = Object.freeze(images.map((i) => Object.freeze({ ...i })));

  const baseline = suggestArticleImages(frozenArticles, frozenImages);
  const reversed = suggestArticleImages([...frozenArticles].reverse(), [...frozenImages].reverse());
  const rotated = suggestArticleImages(
    [frozenArticles[2]!, frozenArticles[0]!, frozenArticles[3]!, frozenArticles[1]!],
    [frozenImages[3]!, frozenImages[1]!, frozenImages[0]!, frozenImages[2]!],
  );

  assert.deepEqual(reversed, baseline);
  assert.deepEqual(rotated, baseline);
});

test('prototype-key stems and opaque refs are handled safely without collisions', () => {
  const result = suggestArticleImages(
    [
      { position: 1, stem: '__proto__', folderRef: 'constructor' },
      { position: 2, stem: 'toString', folderRef: 'valueOf' },
    ],
    [
      { id: '__proto__', stem: '__proto__', folderRef: 'constructor', sha256: hexHash(60), assigned: false },
      { id: 'constructor', stem: 'tostring', folderRef: 'valueOf', sha256: hexHash(61), assigned: false },
    ],
  );

  assert.equal(result.length, 2);
  assert.equal(result[0]?.imageId, '__proto__');
  assert.equal(result[0]?.status, 'suggested');
  assert.equal(result[0]?.suggestedPosition, 1);
  assert.equal(result[1]?.imageId, 'constructor');
  assert.equal(result[1]?.status, 'suggested');
  assert.equal(result[1]?.suggestedPosition, 2);
});

test('enforces exact limits (100 articles, 2000 images) and rejects invalid untrusted inputs without leaking text', () => {
  const maxArticles: ArticleImageSuggestionInput[] = Array.from({ length: MAX_ARTICLES }, (_, i) => ({
    position: i + 1,
    stem: `art-${i}`,
    folderRef: 'f1',
  }));
  const maxImages: ImageCandidateInput[] = Array.from({ length: MAX_IMAGES }, (_, i) => ({
    id: `img-${String(i).padStart(4, '0')}`,
    stem: `art-${i % MAX_ARTICLES}`,
    folderRef: 'f1',
    sha256: hexHash(i + 1),
    assigned: false,
  }));

  const maxResult = suggestArticleImages(maxArticles, maxImages);
  assert.equal(maxResult.length, MAX_IMAGES);

  assert.throws(
    () => suggestArticleImages([...maxArticles, { position: 101, stem: 'x', folderRef: 'f1' }], []),
    /TOO_MANY_ARTICLES/,
  );
  assert.throws(
    () =>
      suggestArticleImages([], [
        ...maxImages,
        { id: 'img-overflow', stem: 'x', folderRef: 'f1', sha256: hexHash(9999), assigned: false },
      ]),
    /TOO_MANY_IMAGES/,
  );

  assert.throws(
    () =>
      suggestArticleImages(
        [
          { position: 1, stem: 'secret-a', folderRef: 'f1' },
          { position: 1, stem: 'secret-b', folderRef: 'f1' },
        ],
        [],
      ),
    (err: unknown) => err instanceof Error && err.message === 'DUPLICATE_ARTICLE_POSITION' && !err.message.includes('secret'),
  );

  assert.throws(
    () => suggestArticleImages([{ position: 0, stem: 'a', folderRef: 'f1' }], []),
    /INVALID_ARTICLE_POSITION/,
  );
  assert.throws(
    () => suggestArticleImages([{ position: 1.5, stem: 'a', folderRef: 'f1' }], []),
    /INVALID_ARTICLE_POSITION/,
  );
  assert.throws(
    () => suggestArticleImages([], [{ id: ' img-1 ', stem: 'a', folderRef: 'f1', sha256: hexHash(1), assigned: false }]),
    /INVALID_IMAGE_ID/,
  );
  assert.throws(
    () => suggestArticleImages([], [{ id: '   ', stem: 'a', folderRef: 'f1', sha256: hexHash(1), assigned: false }]),
    /INVALID_IMAGE_ID/,
  );
  assert.throws(
    () =>
      suggestArticleImages([], [
        { id: 'dup', stem: 'a', folderRef: 'f1', sha256: hexHash(1), assigned: false },
        { id: 'dup', stem: 'b', folderRef: 'f1', sha256: hexHash(2), assigned: false },
      ]),
    /DUPLICATE_IMAGE_ID/,
  );
  assert.throws(
    () =>
      suggestArticleImages([], [
        { id: 'img-1', stem: 'secret-stem', folderRef: 'f1', sha256: `sha256:${hexHash(1)}`, assigned: false },
      ]),
    (err: unknown) => err instanceof Error && err.message === 'INVALID_IMAGE_SHA256' && !err.message.includes('secret'),
  );

  // Untrusted runtime shape violations
  assert.throws(
    () => suggestArticleImages(null as unknown as readonly ArticleImageSuggestionInput[], []),
    /INVALID_ARTICLES_INPUT/,
  );
  assert.throws(
    () => suggestArticleImages([], null as unknown as readonly ImageCandidateInput[]),
    /INVALID_IMAGES_INPUT/,
  );
  assert.throws(
    () => suggestArticleImages([null as unknown as ArticleImageSuggestionInput], []),
    /INVALID_ARTICLE_ENTRY/,
  );
  const sparseArticles = new Array<ArticleImageSuggestionInput>(1);
  assert.throws(() => suggestArticleImages(sparseArticles, []), /INVALID_ARTICLE_ENTRY/);
  const sparseImages = new Array<ImageCandidateInput>(1);
  assert.throws(() => suggestArticleImages([], sparseImages), /INVALID_IMAGE_ENTRY/);
  assert.throws(
    () => suggestArticleImages([{ position: Number.NaN, stem: 'a', folderRef: 'f1' }], []),
    /INVALID_ARTICLE_POSITION/,
  );
  assert.throws(
    () => suggestArticleImages([{ position: Number.POSITIVE_INFINITY, stem: 'a', folderRef: 'f1' }], []),
    /INVALID_ARTICLE_POSITION/,
  );
  assert.throws(
    () => suggestArticleImages([{ position: 1, stem: 'a', folderRef: 123 as unknown as string }], []),
    /INVALID_FOLDER_REF/,
  );
  assert.throws(
    () => suggestArticleImages([], [{ id: 'img-1', stem: 'a', folderRef: 'f1', sha256: hexHash(1), assigned: 'yes' as unknown as boolean }]),
    /INVALID_IMAGE_ASSIGNED/,
  );
});

test('outputs contain no filenames, stems, or folder references and are runtime-frozen', () => {
  const secretStem = 'gizli-makale-basligi-2026';
  const secretFolder = 'opaque-folder-secret-999';
  const result = suggestArticleImages(
    [{ position: 1, stem: secretStem, folderRef: secretFolder }],
    [{ id: 'img-1', stem: secretStem, folderRef: secretFolder, sha256: hexHash(77), assigned: false }],
  );

  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(secretStem), false);
  assert.equal(serialized.includes(secretFolder), false);

  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result[0]), true);
  assert.equal(Object.isFrozen(result[0]?.candidatePositions), true);
  assert.equal(Object.isFrozen(result[0]?.evidence), true);
});

test('rejects oversized strings, control characters, and whitespace-padded folderRefs', () => {
  assert.throws(
    () => suggestArticleImages([{ position: 1, stem: 'a'.repeat(513), folderRef: 'f1' }], []),
    /INVALID_ARTICLE_STEM/,
  );
  assert.throws(
    () => suggestArticleImages([{ position: 1, stem: 'bad\u0000stem', folderRef: 'f1' }], []),
    /INVALID_ARTICLE_STEM/,
  );
  assert.throws(
    () => suggestArticleImages([{ position: 1, stem: 'ok', folderRef: ' f1 ' }], []),
    /INVALID_FOLDER_REF/,
  );
  assert.throws(
    () => suggestArticleImages([{ position: 1, stem: 'ok', folderRef: 'f1\u0000' }], []),
    /INVALID_FOLDER_REF/,
  );
  assert.throws(
    () => suggestArticleImages([{ position: 1, stem: 'ok', folderRef: 'f'.repeat(257) }], []),
    /INVALID_FOLDER_REF/,
  );
  assert.throws(
    () =>
      suggestArticleImages([], [
        { id: 'i'.repeat(257), stem: 'ok', folderRef: 'f1', sha256: hexHash(1), assigned: false },
      ]),
    /INVALID_IMAGE_ID/,
  );
  assert.throws(
    () =>
      suggestArticleImages([], [
        { id: 'img\u0007-1', stem: 'ok', folderRef: 'f1', sha256: hexHash(1), assigned: false },
      ]),
    /INVALID_IMAGE_ID/,
  );
});

test('negative Turkish dotted/dotless I non-match, empty arrays, and precedence edge cases', () => {
  // Dotted İ vs dotless I must NOT cross-match under Turkish case folding
  const nonMatch = suggestArticleImages(
    [
      { position: 1, stem: 'İzmir', folderRef: 'f1' },
      { position: 2, stem: 'IŞIK', folderRef: 'f1' },
    ],
    [
      { id: 'img-1', stem: 'Izmir', folderRef: 'f1', sha256: hexHash(80), assigned: false },
      { id: 'img-2', stem: 'işık', folderRef: 'f1', sha256: hexHash(81), assigned: false },
    ],
  );
  assert.deepEqual(nonMatch, [
    {
      imageId: 'img-1',
      status: 'unmatched',
      suggestedPosition: null,
      candidatePositions: [],
      evidence: ['no-stem-match'],
    },
    {
      imageId: 'img-2',
      status: 'unmatched',
      suggestedPosition: null,
      candidatePositions: [],
      evidence: ['no-stem-match'],
    },
  ]);

  // Empty array boundaries
  assert.deepEqual(suggestArticleImages([], []), []);
  assert.deepEqual(suggestArticleImages([{ position: 1, stem: 'kapak', folderRef: 'f1' }], []), []);
  assert.deepEqual(
    suggestArticleImages([], [{ id: 'img-only', stem: 'kapak', folderRef: 'f1', sha256: hexHash(82), assigned: false }]),
    [
      {
        imageId: 'img-only',
        status: 'unmatched',
        suggestedPosition: null,
        candidatePositions: [],
        evidence: ['no-stem-match'],
      },
    ],
  );

  // assigned: true takes precedence over empty stem; unmatched duplicate sha256 stays unmatched with evidence
  const dupHash = 'c'.repeat(64);
  const precedence = suggestArticleImages(
    [{ position: 1, stem: 'kapak', folderRef: 'f1' }],
    [
      { id: 'img-assigned-empty', stem: '   ', folderRef: 'f1', sha256: dupHash, assigned: true },
      { id: 'img-unmatched-dup', stem: 'yok', folderRef: 'f1', sha256: dupHash, assigned: false },
    ],
  );
  assert.deepEqual(precedence, [
    {
      imageId: 'img-assigned-empty',
      status: 'already-assigned',
      suggestedPosition: null,
      candidatePositions: [],
      evidence: ['already-assigned', 'duplicate-content-hash'],
    },
    {
      imageId: 'img-unmatched-dup',
      status: 'unmatched',
      suggestedPosition: null,
      candidatePositions: [],
      evidence: ['no-stem-match', 'duplicate-content-hash'],
    },
  ]);
});
