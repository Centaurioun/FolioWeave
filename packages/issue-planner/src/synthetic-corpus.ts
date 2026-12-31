import type { EditorialContentRole } from '../../contracts/src/r14/archetype-design-profile.ts';
import { SCHEMA_VERSION } from '../../contracts/src/r14/schema-version.ts';
import type { StructuredArticle } from '../../contracts/src/r14/docx-content.ts';

interface SyntheticArticleSpec {
  id: string;
  kicker: string;
  title: string;
  byline: string;
  editorialType: EditorialContentRole;
  words: number;
  images?: number;
  tables?: number;
  isInterview?: boolean;
  isPoetry?: boolean;
  isReview?: boolean;
}

const SYNTHETIC_CORPUS_SPECS: readonly SyntheticArticleSpec[] = [
  { id: 'art-01-contents', kicker: 'İçindekiler', title: 'Bu Sayıda', byline: 'Yayın Kurulu', editorialType: 'other', words: 180 },
  { id: 'art-02-editorial', kicker: 'Sunuş', title: 'Yeni Bir Edebiyat Mevsimi', byline: 'Hasan Ali', editorialType: 'column', words: 420 },
  { id: 'art-03-focus-1', kicker: 'Dosya', title: 'Modern Türk Şiirinde Ses ve İmge', byline: 'Prof. Dr. Zeynep Kaya', editorialType: 'dossier', words: 1150, images: 1 },
  { id: 'art-04-focus-2', kicker: 'Dosya', title: 'İkinci Yeni Sonrası Anlam Arayışı', byline: 'Dr. Murat Demir', editorialType: 'dossier', words: 980 },
  { id: 'art-05-focus-3', kicker: 'Dosya', title: 'Dergi Sayfalarında Şiir Eleştirisi', byline: 'Selin Arslan', editorialType: 'dossier', words: 890 },
  { id: 'art-06-essay-1', kicker: 'Deneme', title: 'Zamanın Ruhu ve Roman', byline: 'Ahmet Yılmaz', editorialType: 'essay', words: 1050 },
  { id: 'art-07-essay-2', kicker: 'Deneme', title: 'Şehir, Hafıza ve Yalnızlık', byline: 'Elif Şahin', editorialType: 'essay', words: 860 },
  { id: 'art-08-essay-3', kicker: 'Deneme', title: 'Kütüphanelerin Sessiz Tarihi', byline: 'Kemal Öztürk', editorialType: 'essay', words: 920 },
  { id: 'art-09-essay-4', kicker: 'Deneme', title: 'Mektup Edebiyatının Dönüşümü', byline: 'Leyla Çelik', editorialType: 'essay', words: 780 },
  { id: 'art-10-interview-1', kicker: 'Söyleşi', title: 'Edebiyat ve Sinema Üzerine Söyleşi', byline: 'Cemil Meriç', editorialType: 'interview', words: 1320, images: 1, isInterview: true },
  { id: 'art-11-interview-2', kicker: 'Söyleşi', title: 'Çeviri Sanatı Üzerine Konuşmalar', byline: 'Berna Moran', editorialType: 'interview', words: 1100, isInterview: true },
  { id: 'art-12-poetry-1', kicker: 'Şiir', title: 'Akşamüstleri ve Kuşlar', byline: 'Oktay Rifat', editorialType: 'poetry', words: 95, isPoetry: true },
  { id: 'art-13-poetry-2', kicker: 'Şiir', title: 'Deniz Kenarında Yalnızlık', byline: 'Melih Cevdet', editorialType: 'poetry', words: 110, isPoetry: true },
  { id: 'art-14-poetry-3', kicker: 'Şiir', title: 'Kış Bahçesi Prelüdü', byline: 'Behçet Necatigil', editorialType: 'poetry', words: 85, isPoetry: true },
  { id: 'art-15-poetry-4', kicker: 'Şiir', title: 'Rüzgârın Getirdiği Sesler', byline: 'Gülten Akın', editorialType: 'poetry', words: 120, isPoetry: true },
  { id: 'art-16-review-1', kicker: 'Kitaplık', title: 'Kitap İncelemesi: Huzur ve Modernleşme', byline: 'Doğan Hızlan', editorialType: 'review', words: 640, isReview: true },
  { id: 'art-17-review-2', kicker: 'Kitaplık', title: 'Kitap Eleştirisi: Tutunamayanlar Üzerine', byline: 'Fethi Naci', editorialType: 'review', words: 710, isReview: true },
  { id: 'art-18-arts-1', kicker: 'Kültür Sanat', title: 'İstanbul Bienali ve Çağdaş Sanat Notları', byline: 'Sezer Tansuğ', editorialType: 'essay', words: 680, images: 1 },
  { id: 'art-19-news-1', kicker: 'Haber', title: 'Yılın Edebiyat Ödülleri Açıklandı', byline: 'Haber Merkezi', editorialType: 'other', words: 360 },
  { id: 'art-20-colophon', kicker: 'Künye', title: 'Örnek Dergi Künye ve Yayın İlkeleri', byline: 'Yayın Yönetmeni', editorialType: 'other', words: 210 },
];

function makeSyntheticSegment(
  sourceBlockId: string,
  orderIndex: number,
  text: string,
  overrides: Partial<StructuredArticle['segments'][number]> = {},
): StructuredArticle['segments'][number] {
  const words = text.trim() ? text.trim().split(/\s+/u).length : 0;
  return {
    sourceBlockId,
    orderIndex,
    role: 'body',
    styleName: 'Normal',
    headingLevel: null,
    text,
    charCount: text.length,
    wordCount: words,
    inlineFormatting: {
      hasBold: false,
      hasItalic: false,
      hasUnderline: false,
      hasLinks: false,
      hasFootnoteRefs: false,
      isPartialRunFormatting: false,
    },
    unsupportedFormattingFlags: [],
    revisions: [],
    referencedFootnoteIds: [],
    footnoteId: null,
    parentBlockId: null,
    tableMetadata: null,
    preservationStatus: 'preserved',
    notes: [],
    ...overrides,
  };
}

function buildSyntheticBodySegments(spec: SyntheticArticleSpec): StructuredArticle['segments'] {
  if (spec.isPoetry) {
    return Array.from({ length: 5 }, (_, s) =>
      makeSyntheticSegment(`block-${s + 3}`, s + 3, `Dizeler akıp gider sessizce su gibi ${s + 1}`, {
        wordCount: 7,
      }),
    );
  }
  if (spec.isInterview) {
    const turns = Math.max(4, Math.ceil(spec.words / 180));
    const perTurnWords = Math.max(20, Math.round(spec.words / turns));
    return Array.from({ length: turns }, (_, t) => {
      const speaker = t % 2 === 0 ? 'Soran' : 'Yanıtlayan';
      return makeSyntheticSegment(
        `block-${t + 3}`,
        t + 3,
        `${speaker}: Edebiyat dünyasında yeni anlatı olanakları üzerine düşüncelerimiz ${t + 1}.`,
        { wordCount: perTurnWords },
      );
    });
  }
  const paraCount = Math.max(3, Math.ceil(spec.words / 150));
  const perParaWords = Math.max(15, Math.round(spec.words / paraCount));
  return Array.from({ length: paraCount }, (_, p) => {
    const text =
      spec.isReview && p === 0
        ? 'Örnek Yayınevi, ISBN 978-975-05-1234-5, 320 sayfa, İstanbul.'
        : `Bu paragraf ${spec.title} makalesinin ${p + 1}. bölümünü oluşturmaktadır.`;
    return makeSyntheticSegment(`block-${p + 3}`, p + 3, text, { wordCount: perParaWords });
  });
}

export function buildSyntheticTwentyArticleCorpus(): StructuredArticle[] {
  return SYNTHETIC_CORPUS_SPECS.map((spec, idx) => {
    const segments: StructuredArticle['segments'] = [
      makeSyntheticSegment('block-0', 0, spec.kicker, { role: 'lead', styleName: 'Kicker' }),
      makeSyntheticSegment('block-1', 1, spec.title, { role: 'headline', styleName: 'Title', headingLevel: 1 }),
      makeSyntheticSegment('block-2', 2, spec.byline, { role: 'byline', styleName: 'Byline' }),
      ...buildSyntheticBodySegments(spec),
    ];

    const totalWords = segments.reduce((s, seg) => s + seg.wordCount, 0);
    const totalChars = segments.reduce((s, seg) => s + seg.charCount, 0);
    const images: StructuredArticle['images'] = Array.from({ length: spec.images ?? 0 }, (_, imgIdx) => ({
      imageId: `${spec.id}-img-${imgIdx + 1}`,
      targetPath: `media/${spec.id}-${imgIdx + 1}.jpg`,
      captionCandidate: `Görsel ${imgIdx + 1}`,
      status: 'embedded-reference',
    }));

    return {
      schemaVersion: SCHEMA_VERSION,
      articleId: spec.id,
      sourceFileId: `file-${spec.id}`,
      sourceFileName: `${spec.id}.docx`,
      sourceSha256: String(idx + 1).padStart(64, '0'),
      importedAt: '2026-10-27T00:00:00.000Z',
      editorialType: spec.editorialType,
      title: spec.title,
      subtitleCandidate: null,
      bylineCandidate: spec.byline,
      segments,
      images,
      lossAccounting: {
        totalSourceBlocks: segments.length,
        preservedBlocks: segments.length,
        reviewRequiredBlocks: 0,
        unsupportedBlocks: 0,
        totalCharactersExtracted: totalChars,
        totalWordsExtracted: totalWords,
        footnotesDetected: 0,
        unlinkedFootnotesCount: 0,
        trackedInsertionsCount: 0,
        trackedDeletionsCount: 0,
        tablesDetected: spec.tables ?? 0,
        embeddedMediaCount: images.length,
        warnings: [],
      },
      classificationMethod: 'deterministic-heuristic',
      classificationReviewRequired: false,
      isSampleData: false,
    };
  });
}
