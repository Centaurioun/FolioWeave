import { SCHEMA_VERSION, type EditorialContentRole } from '../../contracts/src/common.ts';
import type { StructuredArticle } from '../../contracts/src/docx.ts';
import type {
  ArticleClassificationEvidence,
  ArticleClassificationField,
  ArticleClassificationReport,
  ArticleClassificationStatus,
  ArticleImageClassification,
  ArticleRole,
  ArticleRoleAssignment,
  EditorialSectionRole,
  ManuscriptMetrics,
} from '../../contracts/src/issue-plan.ts';
import { normalizeStyleName } from '../../contracts/src/style-normalization.ts';
import type { ContentLedgerBlock, DocxContentLedger } from '../../docx-core/src/content-ledger.ts';

const ROLE_STYLE_PATTERNS: Array<{ role: ArticleRole; pattern: RegExp }> = [
  { role: 'headline', pattern: /^(?:title|headline|ana ?baslik|baslik)$/u },
  { role: 'subtitle', pattern: /^(?:subtitle|alt ?baslik|deck|dek|spot)$/u },
  { role: 'byline', pattern: /(?:byline|author|yazar|imza|hazirlayan)/u },
  { role: 'pullQuote', pattern: /(?:pullquote|pull ?quote|alinti)/u },
  { role: 'caption', pattern: /(?:caption|cutline|resim ?alti|resim ?alt|alt ?yazi|figure|fotograf ?alti)/u },
  { role: 'lead', pattern: /(?:^|[^a-z])(?:lead|opening|kicker|ust ?baslik|giris|spot)(?:$|[^a-z])/u },
  { role: 'heading', pattern: /^(?:heading\s*[1-6]|h[1-6]|ara ?baslik)$/u },
  { role: 'body', pattern: /(?:body|govde|metin|text)/u },
  { role: 'table', pattern: /(?:table|tablo)/u },
  { role: 'reference', pattern: /(?:kaynak(?:ca|lar)?|referans(?:lar)?|bibliyo(?:grafya)?|citation|reference(?:s)?)/u },
];

const STANDARD_BODY_STYLES = new Set([
  'normal',
  'body',
  'body text',
  'body text first indent',
  'body text indent',
  'default paragraph font',
  'text',
  'govde',
  'govde metni',
  'metin',
  'paragraf',
  'duz metin',
]);

const NON_SPEAKER_PREFIX = /^(?:not|kaynak|uyari|uyarı|bolum|bölüm|tablo|sekil|şekil|resim|dipnot|ornek|örnek|madde|ek|soru|cevap|önemli|onemli|sonuc|sonuç|özet|ozet|giris|giriş|amaç|amac|kapsam|yöntem|yontem|tartışma|tartisma|açıklama|aciklama|dikkat|bilgi|hatırlatma|hatirlatma|tanım|tanim)\s*[\d.:-]/iu;

const REFERENCE_HEADING_REGEX = /^(?:kaynak(?:ça|ca|lar)?|referans(?:lar)?|bibliyo(?:grafya)?|references?|bibliography|notlar ve kaynaklar)\s*:?$/iu;

const EXPLICIT_SECTION_MARKER_RULES: ReadonlyArray<{
  pattern: RegExp;
  role: EditorialSectionRole;
  basis: string;
  rationale: string;
}> = [
  {
    pattern: /^(?:sunuş|editörden|başyazı|sunus)$/u,
    role: 'editorial',
    basis: 'first segment carries explicit editorial section marker',
    rationale: 'Initial segment identifies editorial/sunuş section.',
  },
  {
    pattern: /^(?:dosya|özel dosya|odak)$/u,
    role: 'focus',
    basis: 'first segment carries explicit focus/dossier section marker',
    rationale: 'Initial segment identifies dossier/focus section.',
  },
  {
    pattern: /^(?:söyleşi|röportaj|mülakat)$/u,
    role: 'interview',
    basis: 'first segment carries explicit interview section marker',
    rationale: 'Initial segment identifies interview section.',
  },
  {
    pattern: /^(?:şiir|siir)$/u,
    role: 'poetry',
    basis: 'first segment carries explicit poetry section marker',
    rationale: 'Initial segment identifies poetry section.',
  },
  {
    pattern: /^(?:kitaplık|kitaplik|kitap eleştirisi|eleştiri|kitap incelemesi)$/u,
    role: 'critique',
    basis: 'first segment carries explicit critique/review section marker',
    rationale: 'Initial segment identifies review/critique section.',
  },
  {
    pattern: /^(?:haber|haberler|aktüel|aktuel)$/u,
    role: 'news',
    basis: 'first segment carries explicit news section marker',
    rationale: 'Initial segment identifies news section.',
  },
  {
    pattern: /^(?:kültür sanat|kultur sanat|sanat)$/u,
    role: 'arts',
    basis: 'first segment carries explicit arts section marker',
    rationale: 'Initial segment identifies arts section.',
  },
  {
    pattern: /^(?:künye|kunye)$/u,
    role: 'colophon',
    basis: 'first segment carries explicit colophon section marker',
    rationale: 'Initial segment identifies colophon section.',
  },
  {
    pattern: /^(?:içindekiler|icindekiler)$/u,
    role: 'contents',
    basis: 'first segment carries explicit contents section marker',
    rationale: 'Initial segment identifies contents section.',
  },
  {
    pattern: /^(?:deneme)$/u,
    role: 'essay',
    basis: 'first segment carries explicit essay section marker',
    rationale: 'Initial segment identifies essay section.',
  },
];

const EDITORIAL_TYPE_TO_SECTION_ROLE: Readonly<Record<string, EditorialSectionRole>> = {
  interview: 'interview',
  poetry: 'poetry',
  review: 'critique',
  dossier: 'focus',
  essay: 'essay',
};

function normalizedStyle(value: string | null | undefined): string {
  return normalizeStyleName(value);
}

function explicitStyleRole(styleName: string | null | undefined): ArticleRole | null {
  const normalized = normalizedStyle(styleName);
  if (!normalized) return null;
  return ROLE_STYLE_PATTERNS.find(({ pattern }) => pattern.test(normalized))?.role ?? null;
}

function isStandardBodyStyle(styleName: string | null | undefined): boolean {
  if (!styleName) return false;
  const normalized = normalizedStyle(styleName);
  return STANDARD_BODY_STYLES.has(normalized);
}

function sourceEvidence(
  segment: StructuredArticle['segments'][number],
  ledgerBlock?: ContentLedgerBlock,
  basis = 'source segment'
): ArticleClassificationEvidence {
  return {
    sourceBlockId: segment.sourceBlockId,
    orderIndex: segment.orderIndex,
    ...(segment.parentBlockId ? { parentSourceBlockId: segment.parentBlockId } : {}),
    ...(ledgerBlock ? { ledgerBlockId: ledgerBlock.id, sourcePath: ledgerBlock.sourcePath } : {}),
    basis,
  };
}

function mapLedgerBlocks(
  article: StructuredArticle,
  ledger?: DocxContentLedger
): Map<string, ContentLedgerBlock> {
  const result = new Map<string, ContentLedgerBlock>();
  if (!ledger || ledger.source.sha256 !== article.sourceSha256) return result;

  // Match only exact text and style. Duplicate matches stay unmatched; similarity or
  // source order alone is insufficient to claim cross-projection identity.
  for (const segment of article.segments) {
    const candidates = ledger.blocks.filter((block) =>
      block.sourcePart === 'word/document.xml' &&
      block.text === segment.text &&
      (block.styleName ?? null) === (segment.styleName ?? null)
    );
    if (candidates.length === 1) result.set(segment.sourceBlockId, candidates[0]);
  }
  return result;
}

function field<T>(
  value: T | null,
  status: ArticleClassificationStatus,
  confidence: number | null,
  evidence: ArticleClassificationEvidence[],
  rationale: string
): ArticleClassificationField<T> {
  return { value, status, confidence, evidence, rationale };
}

interface SpecializedArticleTypeMatch {
  role: EditorialContentRole;
  matched: StructuredArticle['segments'];
  rationale: string;
  confidence: number;
}

function matchSpecializedArticleType(
  article: StructuredArticle,
  body: StructuredArticle['segments'],
  speakerLines: StructuredArticle['segments'],
  allText: string,
  titleAndSubtitleLower: string,
  hasInterviewMarker: boolean,
  isDialogueInterview: boolean
): SpecializedArticleTypeMatch | null {
  if (isDialogueInterview) {
    return {
      role: 'interview',
      matched: speakerLines,
      rationale: 'At least two source body blocks contain validated speaker-label dialogue structure.',
      confidence: 0.9,
    };
  }
  if (hasInterviewMarker) {
    return {
      role: 'interview',
      matched: article.segments.filter((segment) =>
        /söyleşi|röportaj|mülakat/u.test(segment.text.toLocaleLowerCase('tr-TR'))
      ),
      rationale: 'Article title, subtitle or opening segment carries explicit interview marker.',
      confidence: 0.85,
    };
  }
  if (body.length >= 4 && body.every((segment) => segment.wordCount > 0 && segment.wordCount <= 14)) {
    return {
      role: 'poetry',
      matched: body,
      rationale: 'All four or more body/lead blocks are short stanzas (at most 14 words), matching poetry structure.',
      confidence: 0.85,
    };
  }
  if (/kitap incelemesi|kitap eleştirisi|kitap değerlendirmesi|kitap tanıtımı/u.test(titleAndSubtitleLower)) {
    return {
      role: 'review',
      matched: article.segments.filter((segment) =>
        /kitap incelemesi|kitap eleştirisi|kitap değerlendirmesi|kitap tanıtımı/u.test(
          segment.text.toLocaleLowerCase('tr-TR')
        )
      ),
      rationale: 'Article title or subtitle explicitly identifies as a book review/critique.',
      confidence: 0.9,
    };
  }
  if (/ISBN\s*(?:-?\d){10,13}/i.test(allText) && /inceleme|kitap|yazar|baskı|sayfa/u.test(titleAndSubtitleLower)) {
    return {
      role: 'review',
      matched: article.segments.filter(
        (segment) => /ISBN/i.test(segment.text) || /kitap/u.test(segment.text.toLocaleLowerCase('tr-TR'))
      ),
      rationale: 'Document contains standard ISBN metadata and book review markers in opening section.',
      confidence: 0.85,
    };
  }
  if (/dosya|özel bölüm|özel dosya/u.test(titleAndSubtitleLower)) {
    return {
      role: 'dossier',
      matched: article.segments.filter((segment) =>
        /dosya|özel bölüm|özel dosya/u.test(segment.text.toLocaleLowerCase('tr-TR'))
      ),
      rationale: 'Title or opening section identifies as a special focus dossier.',
      confidence: 0.85,
    };
  }
  return null;
}

function inferArticleType(
  article: StructuredArticle,
  headlineExplicit: boolean
): ArticleClassificationField<string> {
  const allText = article.segments.map((segment) => segment.text).join('\n');
  const body = article.segments.filter((segment) => segment.role === 'body' || segment.role === 'lead');

  // Scoped speaker lines: exclude metadata/discourse prefixes and support circumflexes & hyphens
  const speakerLines = body.filter((segment) => {
    const text = segment.text.trim();
    if (NON_SPEAKER_PREFIX.test(text.toLocaleLowerCase('tr-TR'))) return false;
    return /^[A-ZÇĞİÖŞÜÂÎÛ][a-zçğıöşüâîûA-ZÇĞİÖŞÜÂÎÛ\s.\-]{1,28}:\s+\S/u.test(text);
  });

  const distinctSpeakers = new Set(
    speakerLines.map((seg) => {
      const colonIndex = seg.text.indexOf(':');
      return seg.text.slice(0, colonIndex).trim().toLocaleLowerCase('tr-TR');
    })
  );

  // Check headline/subtitle/kicker markers with Turkish lowercasing
  const titleAndSubtitle = [
    article.title,
    article.subtitleCandidate ?? '',
    ...article.segments.slice(0, 3).map((s) => s.text),
  ].join(' ');
  const titleAndSubtitleLower = titleAndSubtitle.toLocaleLowerCase('tr-TR');

  const hasInterviewMarker = /söyleşi|röportaj|mülakat/u.test(titleAndSubtitleLower);
  const isDialogueInterview =
    (speakerLines.length >= 2 && distinctSpeakers.size >= 2) ||
    (speakerLines.length >= 2 && hasInterviewMarker);

  const specialized = matchSpecializedArticleType(
    article,
    body,
    speakerLines,
    allText,
    titleAndSubtitleLower,
    hasInterviewMarker,
    isDialogueInterview
  );

  if (specialized) {
    return field(
      specialized.role,
      'classified',
      specialized.confidence,
      specialized.matched.map((segment) =>
        sourceEvidence(segment, undefined, `deterministic type candidate rule: ${specialized.rationale}`)
      ),
      specialized.rationale
    );
  }

  // If no specialized genre rule matched:
  // If the article was tagged as interview/review by legacy heuristics but lacks evidence, correct it.
  const isEssayCandidate =
    article.editorialType === 'essay' ||
    (article.editorialType === 'interview' && !isDialogueInterview) ||
    (article.editorialType === 'review' && !/ISBN/i.test(allText) && !/inceleme|eleştiri/u.test(titleAndSubtitleLower));

  const resolvedRole: EditorialContentRole = isEssayCandidate ? 'essay' : article.editorialType;
  const status: ArticleClassificationStatus = headlineExplicit && isEssayCandidate ? 'classified' : 'uncertain';
  const roleConfidence = status === 'classified' ? 0.85 : null;
  const candidates = article.segments.slice(0, Math.min(article.segments.length, 3));

  return field(
    resolvedRole,
    status,
    roleConfidence,
    candidates.map((segment) =>
      sourceEvidence(
        segment,
        undefined,
        status === 'classified'
          ? 'standard narrative essay prose with explicit title'
          : 'unverified prose candidate; explicit genre evidence not found'
      )
    ),
    status === 'classified'
      ? 'Article exhibits standard essay narrative prose structure with explicit title styling.'
      : 'The parser supplies a candidate but its fallback has no positive structural evidence; human review is required.'
  );
}

function inferSectionRole(
  article: StructuredArticle,
  inferredType: ArticleClassificationField<string>
): ArticleClassificationField<string> {
  const firstSegments = article.segments.slice(0, 3);
  for (const seg of firstSegments) {
    const text = seg.text.toLocaleLowerCase('tr-TR').trim();
    const matchedRule = EXPLICIT_SECTION_MARKER_RULES.find((rule) => rule.pattern.test(text));
    if (matchedRule) {
      return field(
        matchedRule.role,
        'classified',
        0.95,
        [sourceEvidence(seg, undefined, matchedRule.basis)],
        matchedRule.rationale
      );
    }
  }

  // Derive from classified article type
  if (
    inferredType.status === 'classified' &&
    inferredType.value &&
    Object.prototype.hasOwnProperty.call(EDITORIAL_TYPE_TO_SECTION_ROLE, inferredType.value)
  ) {
    const mappedRole = EDITORIAL_TYPE_TO_SECTION_ROLE[inferredType.value];
    return field(
      mappedRole,
      'classified',
      0.85,
      inferredType.evidence,
      `Section role aligned with classified editorial type '${inferredType.value}'.`
    );
  }

  // Fallback candidate
  return field(
    'general',
    'uncertain',
    null,
    firstSegments.map((s) => sourceEvidence(s, undefined, 'opening segment fallback')),
    'No explicit section marker was detected in opening segments; assigned general section candidate.'
  );
}

function extractByline(
  article: StructuredArticle,
  evidenceFor: (segment: StructuredArticle['segments'][number], basis?: string) => ArticleClassificationEvidence
): ArticleClassificationField<string> {
  const bylineSegments = article.segments.filter(
    (segment) => segment.role === 'byline' || explicitStyleRole(segment.styleName) === 'byline'
  );
  if (bylineSegments.length > 0) {
    const bylineSeg = bylineSegments[0];
    const isExplicit = explicitStyleRole(bylineSeg.styleName) === 'byline';
    return field(
      bylineSeg.text.trim(),
      isExplicit ? 'classified' : 'uncertain',
      isExplicit ? 0.95 : 0.75,
      [evidenceFor(bylineSeg, isExplicit ? 'explicit byline paragraph style' : 'parser byline role candidate')],
      isExplicit ? 'Byline is supported by an explicit byline/author paragraph style.' : 'Byline is an unstyled candidate from parser heuristics.'
    );
  }

  if (article.bylineCandidate && article.bylineCandidate.trim().length > 0) {
    const candidateText = article.bylineCandidate.trim();
    const matchingSeg = article.segments.find((s) => s.text.trim() === candidateText);
    if (matchingSeg) {
      return field(
        candidateText,
        'classified',
        0.85,
        [evidenceFor(matchingSeg, 'bylineCandidate matches source block text')],
        'Byline matched bylineCandidate from structured article metadata.'
      );
    }
    return field(
      candidateText,
      'uncertain',
      null,
      [],
      'Byline candidate present in article metadata but no exact unique segment found.'
    );
  }

  return field<string>(null, 'not-found', null, [], 'No byline candidate was detected.');
}

function computeManuscriptMetrics(
  article: StructuredArticle,
  hasSubtitle: boolean,
  hasByline: boolean,
  roles: ArticleRoleAssignment[]
): ManuscriptMetrics {
  const words = article.segments.reduce((sum, s) => sum + (s.wordCount || 0), 0);
  const chars = article.segments.reduce((sum, s) => sum + (s.text ? s.text.length : 0), 0);
  const paragraphCount = article.segments.filter((s) => s.role !== 'table' && !s.tableMetadata).length;
  const imageCount = Math.max(article.images.length, article.lossAccounting?.embeddedMediaCount ?? 0);
  const tableCount = roles.filter((r) => r.role === 'table').length || (article.lossAccounting?.tablesDetected ?? 0);
  const footnoteCount = roles.filter((r) => r.role === 'footnote').length || (article.lossAccounting?.footnotesDetected ?? 0);
  const pullquoteCount = roles.filter((r) => r.role === 'pullQuote').length;
  const referenceCount = roles.filter((r) => r.role === 'reference').length;

  return {
    wordCount: Math.max(0, words),
    characterCount: Math.max(0, chars),
    paragraphCount: Math.max(0, paragraphCount),
    imageCount: Math.max(0, imageCount),
    tableCount: Math.max(0, tableCount),
    footnoteCount: Math.max(0, footnoteCount),
    hasSubtitle,
    hasByline,
    pullquoteCount: Math.max(0, pullquoteCount),
    referenceCount: Math.max(0, referenceCount),
  };
}

/**
 * Forward-compatible duck-typed interface for PR #39/#43/#45 DocxFidelityIR.
 */
export interface DocxFidelityIRLike {
  format: 'folioweave-docx-fidelity-ir';
  blocks: ReadonlyArray<{
    kind: 'paragraph' | 'table' | 'unsupported';
    id: string;
    sourceOrder: number;
    role?: string;
    styleName?: string | null;
    runs?: ReadonlyArray<{ text: string }>;
  }>;
  notes?: {
    references?: ReadonlyArray<unknown>;
    definitions?: ReadonlyArray<unknown>;
  };
  mediaLibrary?: {
    assets?: ReadonlyArray<unknown>;
  };
  accounting?: {
    totalTextUtf16Length?: number;
    paragraphBlocks?: number;
    tableBlocks?: number;
    unsupportedBlocks?: number;
  };
}

/**
 * Universal manuscript metrics extractor supporting both baseline `StructuredArticle`
 * and PR #45 `DocxFidelityIR` representations without mutating input.
 */
export function extractManuscriptMetrics(
  input: StructuredArticle | DocxFidelityIRLike
): ManuscriptMetrics {
  if ('format' in input && input.format === 'folioweave-docx-fidelity-ir') {
    let wordCount = 0;
    let charCount = 0;
    let paragraphCount = 0;
    let tableCount = 0;
    let hasSubtitle = false;
    let hasByline = false;
    let pullquoteCount = 0;
    let referenceCount = 0;
    let inRefSection = false;

    for (const block of input.blocks) {
      if (block.kind === 'table') {
        tableCount += 1;
        continue;
      }
      if (block.kind === 'paragraph') {
        paragraphCount += 1;
        const text = (block.runs ?? []).map((r) => r.text).join('');
        charCount += text.length;
        const words = text.trim() ? text.trim().split(/\s+/u).length : 0;
        wordCount += words;
        const role = block.role ?? explicitStyleRole(block.styleName) ?? 'body';
        const textLower = text.trim().toLocaleLowerCase('tr-TR');
        if (REFERENCE_HEADING_REGEX.test(textLower) || role === 'reference') {
          if (REFERENCE_HEADING_REGEX.test(textLower)) {
            inRefSection = true;
          } else {
            inRefSection = true;
            referenceCount += 1;
          }
        } else if (inRefSection) {
          referenceCount += 1;
        }
        if (role === 'subtitle' || role === 'lead') hasSubtitle = true;
        if (role === 'byline') hasByline = true;
        if (role === 'pullQuote' || role === 'pullquote') pullquoteCount += 1;
      }
    }

    return {
      wordCount: Math.max(0, wordCount),
      characterCount: Math.max(0, input.accounting?.totalTextUtf16Length ?? charCount),
      paragraphCount: Math.max(0, input.accounting?.paragraphBlocks ?? paragraphCount),
      imageCount: Math.max(0, input.mediaLibrary?.assets?.length ?? 0),
      tableCount: Math.max(0, input.accounting?.tableBlocks ?? tableCount),
      footnoteCount: Math.max(0, input.notes?.references?.length ?? input.notes?.definitions?.length ?? 0),
      hasSubtitle,
      hasByline,
      pullquoteCount,
      referenceCount,
    };
  }

  return classifyArticleStructure(input as StructuredArticle).manuscriptMetrics;
}

function resolveSegmentSemanticRole(
  segment: StructuredArticle['segments'][number],
  isReferenceHeading: boolean,
  inReferenceSection: boolean,
  explicit: ArticleRole | null
): ArticleRole | null {
  if (segment.footnoteId !== null && segment.footnoteId !== undefined) return 'footnote';
  if (segment.endnoteId !== null && segment.endnoteId !== undefined) return 'endnote';
  if (segment.tableMetadata !== null && segment.tableMetadata !== undefined) return 'table';
  if (segment.role === 'unsupported') return 'unsupported';
  if (isReferenceHeading) return explicit ?? 'heading';
  if (inReferenceSection) return 'reference';
  if (explicit) return explicit;
  if (isStandardBodyStyle(segment.styleName)) return 'body';
  return null;
}

function evaluateRefusalReasons(
  article: StructuredArticle,
  imageRecords: readonly ArticleImageClassification[],
  headlineField: ArticleClassificationField<string>,
  articleTypeField: ArticleClassificationField<string>,
  bodyField: ArticleClassificationField<string[]>
): string[] {
  const refusalReasons: string[] = [];
  if (article.segments.some((s) => s.preservationStatus === 'unsupported' || s.role === 'unsupported')) {
    refusalReasons.push('Article contains unsupported content segments.');
  }
  if ((article.lossAccounting?.unsupportedBlocks ?? 0) > 0) {
    refusalReasons.push('Loss accounting reports unsupported blocks detected in source manuscript.');
  }
  if (
    (article.lossAccounting?.trackedInsertionsCount ?? 0) > 0 ||
    (article.lossAccounting?.trackedDeletionsCount ?? 0) > 0
  ) {
    refusalReasons.push('Manuscript contains uncommitted tracked changes or revision marks.');
  }
  if (imageRecords.some((img) => img.relationship === 'ambiguous')) {
    refusalReasons.push('One or more embedded images have ambiguous source block projections.');
  }
  if (headlineField.status === 'not-found') {
    refusalReasons.push('Headline is missing from the source manuscript.');
  } else if (headlineField.status === 'uncertain') {
    refusalReasons.push('Headline could not be deterministically classified from explicit styles.');
  }
  if (articleTypeField.status === 'not-found' || articleTypeField.status === 'uncertain') {
    refusalReasons.push('Editorial article type is uncertain and requires editorial review.');
  }
  if (bodyField.status === 'not-found') {
    refusalReasons.push('Body prose is missing from the source manuscript.');
  } else if (bodyField.status === 'uncertain') {
    refusalReasons.push('Body prose styling is uncertain.');
  }
  return refusalReasons;
}

/** Build an evidence-backed, additive classification view without mutating source article data. */
export function classifyArticleStructure(
  article: StructuredArticle,
  ledger?: DocxContentLedger
): ArticleClassificationReport {
  if (ledger && ledger.source.sha256 !== article.sourceSha256) {
    throw new Error('DOCX_CONTENT_LEDGER_SOURCE_MISMATCH: classification ledger and article source hashes differ.');
  }
  const ledgerBySegment = mapLedgerBlocks(article, ledger);
  const evidenceFor = (segment: StructuredArticle['segments'][number], basis?: string) =>
    sourceEvidence(segment, ledgerBySegment.get(segment.sourceBlockId), basis);

  // Detect reference sections
  let inReferenceSection = false;
  const roles: ArticleRoleAssignment[] = article.segments.map((segment) => {
    const textTrim = segment.text.trim();
    const isReferenceHeading = REFERENCE_HEADING_REGEX.test(textTrim.toLocaleLowerCase('tr-TR'));
    const explicit = explicitStyleRole(segment.styleName);
    if (isReferenceHeading || explicit === 'reference') {
      inReferenceSection = true;
    }

    const semanticRole = resolveSegmentSemanticRole(segment, isReferenceHeading, inReferenceSection, explicit);
    const roleName = semanticRole ?? (segment.role as ArticleRole);
    const isExplicitlyClassified = Boolean(semanticRole);
    const status: ArticleClassificationStatus =
      segment.role === 'unsupported' ? 'unsupported' : isExplicitlyClassified ? 'classified' : 'uncertain';

    return {
      sourceBlockId: segment.sourceBlockId,
      orderIndex: segment.orderIndex,
      role: roleName,
      status,
      confidence: isExplicitlyClassified ? 0.95 : null,
      evidence: [
        evidenceFor(
          segment,
          semanticRole
            ? `explicit style/structure: ${segment.styleName ?? semanticRole}`
            : 'parser role is a fallback candidate without explicit style evidence'
        ),
      ],
    };
  });

  const headlineSegments = article.segments.filter(
    (segment) => segment.role === 'headline' || explicitStyleRole(segment.styleName) === 'headline'
  );
  const headline = headlineSegments[0];
  const headlineExplicit = headline
    ? explicitStyleRole(headline.styleName) === 'headline' ||
      (headline.headingLevel === 1 && Boolean(headline.styleName))
    : false;
  const headlineField = headline
    ? field(
        headline.text,
        headlineExplicit ? 'classified' : 'uncertain',
        headlineExplicit ? 0.95 : null,
        [evidenceFor(headline, headlineExplicit ? 'explicit headline paragraph style/level' : 'first/short paragraph parser fallback')],
        headlineExplicit
          ? 'Headline is supported by an explicit paragraph style or heading level.'
          : 'Headline is only a parser fallback candidate; explicit source labeling was not found.'
      )
    : field<string>(null, 'not-found', null, [], 'No headline candidate was detected.');

  const subtitleSegments = article.segments.filter(
    (segment) =>
      segment.role === 'subtitle' ||
      segment.role === 'lead' ||
      ['subtitle', 'lead'].includes(explicitStyleRole(segment.styleName) ?? '')
  );
  const subtitle = subtitleSegments[0];
  const subtitleExplicit = subtitle
    ? ['subtitle', 'lead'].includes(explicitStyleRole(subtitle.styleName) ?? '')
    : false;
  const subtitleField = subtitle
    ? field(
        subtitle.text,
        subtitleExplicit ? 'classified' : 'uncertain',
        subtitleExplicit ? 0.9 : null,
        [evidenceFor(subtitle, subtitleExplicit ? 'explicit subtitle/spot style' : 'parser subtitle/spot candidate')],
        subtitleExplicit
          ? 'Subtitle/spot is supported by an explicit source style.'
          : 'Subtitle/spot is a parser candidate without explicit source labeling.'
      )
    : field<string>(null, 'not-found', null, [], 'No subtitle or spot candidate was detected.');

  const bylineField = extractByline(article, evidenceFor);

  const bodySegments = article.segments.filter((segment) => segment.role === 'body' || segment.role === 'lead');
  const bodyAllRecognized =
    bodySegments.length > 0 &&
    bodySegments.every((segment) => {
      const role = explicitStyleRole(segment.styleName);
      return role === 'body' || role === 'lead' || isStandardBodyStyle(segment.styleName);
    });

  const bodyField = bodySegments.length
    ? field(
        bodySegments.map((segment) => segment.sourceBlockId),
        bodyAllRecognized ? 'classified' : 'uncertain',
        bodyAllRecognized ? 0.9 : null,
        bodySegments.map((segment) =>
          evidenceFor(
            segment,
            bodyAllRecognized ? 'explicit body/lead or standard Normal style' : 'body/lead role candidate from parser'
          )
        ),
        bodyAllRecognized
          ? 'Body blocks carry explicit body/lead or standard Normal paragraph styles.'
          : 'Body blocks are available, but at least one role comes from parser fallback.'
      )
    : field<string[]>(null, 'not-found', null, [], 'No body or lead text blocks were identified.');

  const imageRecords: ArticleImageClassification[] = article.images.map((image) => ({
    imageId: image.imageId,
    targetPath: image.targetPath,
    sourceBlockIds: [],
    relationship: 'unlinked',
    relationshipStatus: 'unlinked',
  }));

  const mediaBlocks = (ledger?.blocks ?? []).filter((block) => block.media.length > 0);
  const mediaEvidence = mediaBlocks.flatMap((block) => {
    const segment = article.segments.find((item) => ledgerBySegment.get(item.sourceBlockId)?.id === block.id);
    return segment
      ? [evidenceFor(segment, `embedded media references: ${block.media.map((media) => media.relationshipId).join(', ')}`)]
      : [];
  });
  const normalizeWordMediaTarget = (target: string) =>
    target.startsWith('word/') ? target.slice('word/'.length) : target;
  const targetSources = new Map<string, { sourceBlockIds: Set<string>; unmatchedLedgerBlocks: number }>();
  for (const block of mediaBlocks) {
    for (const media of block.media) {
      if (media.target) {
        const target = normalizeWordMediaTarget(media.target);
        const sources = targetSources.get(target) ?? { sourceBlockIds: new Set<string>(), unmatchedLedgerBlocks: 0 };
        const segment = article.segments.find((item) => ledgerBySegment.get(item.sourceBlockId)?.id === block.id);
        if (segment) sources.sourceBlockIds.add(segment.sourceBlockId);
        else sources.unmatchedLedgerBlocks += 1;
        targetSources.set(target, sources);
      }
    }
  }

  const segmentOrderById = new Map<string, number>();
  for (const segment of article.segments) {
    if (!segmentOrderById.has(segment.sourceBlockId)) {
      segmentOrderById.set(segment.sourceBlockId, segment.orderIndex);
    }
  }

  for (const image of imageRecords) {
    const sources = targetSources.get(normalizeWordMediaTarget(image.targetPath));
    if (!sources) continue;
    image.sourceBlockIds = [...sources.sourceBlockIds].sort((left, right) => {
      const leftOrder = segmentOrderById.get(left) ?? Number.MAX_SAFE_INTEGER;
      const rightOrder = segmentOrderById.get(right) ?? Number.MAX_SAFE_INTEGER;
      return leftOrder - rightOrder || left.localeCompare(right);
    });
    const rel =
      image.sourceBlockIds.length === 1 && sources.unmatchedLedgerBlocks === 0 ? 'linked' : 'ambiguous';
    image.relationship = rel;
    image.relationshipStatus = rel;
  }

  const everyImageLinked =
    imageRecords.length > 0 && imageRecords.every((image) => image.relationship === 'linked');
  const legacyImageEvidence = article.segments.filter((segment) =>
    segment.notes.some((note) => /görsel|image|media|çizim/i.test(note))
  );
  const imagesEvidence = mediaEvidence.length
    ? mediaEvidence
    : legacyImageEvidence.map((segment) => evidenceFor(segment, 'parser embedded-media note'));
  const imagesField = imageRecords.length
    ? field(
        imageRecords,
        everyImageLinked ? 'classified' : 'uncertain',
        everyImageLinked ? 0.9 : null,
        imagesEvidence,
        everyImageLinked
          ? 'Every image target is linked to exactly one source block through ledger media references.'
          : 'Image records exist, but one or more targets are ambiguous or have no proven source block relationship.'
      )
    : field<typeof imageRecords>(
        [],
        ledger?.accounting.mediaReferenceCount === 0 ? 'classified' : 'not-found',
        ledger?.accounting.mediaReferenceCount === 0 ? 0.95 : null,
        mediaEvidence,
        ledger
          ? 'The content ledger observed no image relationships.'
          : 'No image record was produced; without a ledger, absence is unverified.'
      );

  const captions: Array<{ sourceBlockId: string; text: string }> = [];
  const captionEvidence: ArticleClassificationEvidence[] = [];
  const captionExplicitness: boolean[] = [];
  for (const segment of article.segments) {
    const explicit = explicitStyleRole(segment.styleName) === 'caption' || segment.role === 'caption';
    if (explicit) {
      captions.push({ sourceBlockId: segment.sourceBlockId, text: segment.text });
      captionEvidence.push(
        evidenceFor(
          segment,
          explicitStyleRole(segment.styleName) === 'caption'
            ? 'caption paragraph style'
            : 'legacy caption role candidate'
        )
      );
      captionExplicitness.push(explicitStyleRole(segment.styleName) === 'caption');
    }
  }
  if (ledger) {
    for (const block of ledger.blocks) {
      for (const media of block.media) {
        const segment = article.segments.find((item) => ledgerBySegment.get(item.sourceBlockId)?.id === block.id);
        if (
          !media.captionText ||
          !segment ||
          captions.some((caption) => caption.sourceBlockId === segment.sourceBlockId && caption.text === media.captionText)
        ) {
          continue;
        }
        captions.push({ sourceBlockId: segment.sourceBlockId, text: media.captionText });
        captionEvidence.push(evidenceFor(segment, `captionText associated with media ${media.relationshipId}`));
        captionExplicitness.push(true);
      }
    }
  }

  const captionsField = captions.length
    ? field(
        captions.map((c) => c.text),
        captionExplicitness.every(Boolean) ? 'classified' : 'uncertain',
        captionExplicitness.every(Boolean) ? 0.9 : null,
        captionEvidence,
        'Caption text was found in a caption-styled block or as ledger media caption evidence.'
      )
    : field<string[]>(
        null,
        mediaEvidence.length ? 'not-found' : 'uncertain',
        null,
        mediaEvidence,
        mediaEvidence.length
          ? 'Images were observed but no caption text was linked.'
          : 'Caption absence cannot be established without linked image evidence.'
      );

  const articleTypeField = inferArticleType(article, headlineExplicit);
  const sectionRoleField = inferSectionRole(article, articleTypeField);

  const rolesField = field(
    roles,
    roles.length > 0 && roles.every((role) => role.status === 'classified')
      ? 'classified'
      : roles.length
      ? 'uncertain'
      : 'not-found',
    roles.length > 0 && roles.every((role) => role.status === 'classified') ? 0.95 : null,
    roles.flatMap((role) => role.evidence),
    'Roles are classified only from explicit styles/structure; fallback parser roles remain uncertain.'
  );

  const manuscriptMetrics = computeManuscriptMetrics(
    article,
    Boolean(subtitleField.value),
    Boolean(bylineField.value),
    roles
  );

  // Review & Refusal Evaluation
  const refusalReasons = evaluateRefusalReasons(
    article,
    imageRecords,
    headlineField,
    articleTypeField,
    bodyField
  );

  const reviewRequired = refusalReasons.length > 0;

  const fields = {
    articleType: articleTypeField,
    sectionRole: sectionRoleField,
    headline: headlineField,
    subtitleSpot: subtitleField,
    byline: bylineField,
    body: bodyField,
    images: imagesField,
    captions: captionsField,
    editorialRoles: rolesField,
  };

  const fieldValues = Object.values(fields);
  const classifiedFields = fieldValues.filter((item) => item.status === 'classified').length;
  const uncertainFields = fieldValues.filter((item) => item.status === 'uncertain').length;
  const notFoundFields = fieldValues.filter((item) => item.status === 'not-found').length;
  const blocksWithClassifiedRole = roles.filter((role) => role.status === 'classified').length;
  const totalFieldCount = fieldValues.length;

  const uncertainty = fieldValues.flatMap((item, index) =>
    item.status === 'classified'
      ? []
      : [
          {
            field: Object.keys(fields)[index],
            reason: item.rationale,
            sourceBlockIds: item.evidence.map((evidence) => evidence.sourceBlockId),
          },
        ]
  );

  return {
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    sourceSha256: article.sourceSha256,
    articleType: articleTypeField,
    sectionRole: sectionRoleField,
    headline: headlineField,
    subtitleSpot: subtitleField,
    byline: bylineField,
    body: bodyField,
    manuscriptMetrics,
    images: imageRecords,
    captions: captionsField,
    editorialRoles: roles,
    reviewRequired,
    ...(refusalReasons.length > 0 ? { refusalReasons } : {}),
    // Compatibility fields for legacy consumers and tests
    source: {
      fileId: article.sourceFileId,
      fileName: article.sourceFileName,
      sha256: article.sourceSha256,
    },
    traceability: {
      sourceByteSha256: ledger?.source.sha256 ?? article.sourceSha256,
      sourceTextSha256: ledger?.fingerprints.sourceTextSha256 ?? null,
      ledgerFingerprint: ledger?.fingerprints.representationSha256 ?? null,
    },
    fields,
    coverage: {
      totalFields: totalFieldCount,
      classifiedFields,
      uncertainFields,
      notFoundFields,
      percent: Number(((classifiedFields / totalFieldCount) * 100).toFixed(1)),
      totalSourceBlocks: article.segments.length,
      blocksWithClassifiedRole,
      sourceBlockPercent: article.segments.length
        ? Number(((blocksWithClassifiedRole / article.segments.length) * 100).toFixed(1))
        : 0,
    },
    uncertainty,
  };
}
