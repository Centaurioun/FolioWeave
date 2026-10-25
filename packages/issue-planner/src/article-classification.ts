import type { EditorialContentRole, StructuredArticle } from '../../contracts/src/index.ts';
import type { ContentLedgerBlock, DocxContentLedger } from '../../docx-core/src/content-ledger.ts';

export type ArticleClassificationStatus = 'classified' | 'uncertain' | 'not-found';

export interface ArticleClassificationEvidence {
  sourceBlockId: string;
  orderIndex: number;
  parentSourceBlockId?: string;
  ledgerBlockId?: string;
  sourcePath?: string;
  basis: string;
}

export interface ArticleClassificationField<T> {
  value: T | null;
  status: ArticleClassificationStatus;
  /** Deterministic rule strength on the 0–1 scale, not an empirically calibrated probability. */
  confidence: number | null;
  evidence: ArticleClassificationEvidence[];
  rationale: string;
}

export interface ArticleRoleAssignment {
  sourceBlockId: string;
  orderIndex: number;
  role: string;
  status: 'classified' | 'uncertain';
  confidence: number | null;
  evidence: ArticleClassificationEvidence[];
}

export interface ArticleImageClassification {
  imageId: string;
  targetPath: string;
  sourceBlockIds: string[];
  relationshipStatus: 'linked' | 'ambiguous' | 'unlinked';
}

export interface ArticleClassificationReport {
  format: 'folioweave-article-classification';
  version: 1;
  articleId: string;
  source: { fileId: string; fileName: string; sha256: string };
  traceability: {
    sourceByteSha256: string;
    sourceTextSha256: string | null;
    ledgerFingerprint: string | null;
  };
  fields: {
    articleType: ArticleClassificationField<EditorialContentRole>;
    headline: ArticleClassificationField<string>;
    subtitleSpot: ArticleClassificationField<string>;
    body: ArticleClassificationField<string[]>;
    images: ArticleClassificationField<ArticleImageClassification[]>;
    captions: ArticleClassificationField<Array<{ sourceBlockId: string; text: string }>>;
    editorialRoles: ArticleClassificationField<ArticleRoleAssignment[]>;
  };
  coverage: {
    totalFields: 7; classifiedFields: number; uncertainFields: number; notFoundFields: number; percent: number;
    totalSourceBlocks: number; blocksWithClassifiedRole: number; sourceBlockPercent: number;
  };
  uncertainty: Array<{ field: string; reason: string; sourceBlockIds: string[] }>;
}

const ROLE_STYLE_PATTERNS: Array<{ role: string; pattern: RegExp }> = [
  { role: 'headline', pattern: /^(?:title|headline|baslik|başlık)$/u },
  { role: 'subtitle', pattern: /^(?:subtitle|altbaslik|altbaşlık|deck|dek|spot)$/u },
  { role: 'byline', pattern: /(?:byline|author|yazar|hazirlayan|hazırlayan)/u },
  { role: 'pullQuote', pattern: /(?:pullquote|pull.?quote|alinti|alıntı)/u },
  { role: 'caption', pattern: /(?:caption|cutline|resimalti|resim.?alt|figure|fotograf.?alti|fotoğraf.?altı)/u },
  { role: 'lead', pattern: /(?:^|[^a-z])(?:lead|opening|giris|giriş|spot)(?:$|[^a-z])/u },
  { role: 'heading', pattern: /^(?:heading\s*[1-6]|h[1-6]|ara.?baslik|ara.?başlık)$/u },
  { role: 'body', pattern: /(?:body|gövde|metin|text)/u },
];

function normalizedStyle(value: string | null): string {
  return (value ?? '').toLocaleLowerCase('tr-TR').trim().replace(/[\s_-]+/gu, ' ');
}

function explicitStyleRole(styleName: string | null): string | null {
  const normalized = normalizedStyle(styleName);
  if (!normalized) return null;
  return ROLE_STYLE_PATTERNS.find(({ pattern }) => pattern.test(normalized))?.role ?? null;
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

function inferArticleType(article: StructuredArticle): ArticleClassificationField<EditorialContentRole> {
  const allText = article.segments.map((segment) => segment.text).join('\n');
  const body = article.segments.filter((segment) => segment.role === 'body' || segment.role === 'lead');
  const speakerLines = body.filter((segment) => /^[A-ZÇĞİÖŞÜ][a-zçğıöşüA-ZÇĞİÖŞÜ\s.]{1,28}:\s+\S/u.test(segment.text.trim()));
  let role: EditorialContentRole | null = null;
  let matched: typeof article.segments = [];
  let rationale = '';
  let ruleStatus: ArticleClassificationStatus = 'uncertain';
  let confidence: number | null = 0.65;

  if (speakerLines.length >= 2) {
    role = 'interview'; matched = speakerLines;
    rationale = 'At least two source body blocks contain speaker-label structure.';
    ruleStatus = 'classified'; confidence = 0.9;
  } else if (/söyleşi|röportaj/iu.test(allText)) {
    role = 'interview'; matched = article.segments.filter((segment) => /söyleşi|röportaj/iu.test(segment.text));
    rationale = 'Source text contains an interview-type marker.';
  } else if (body.length >= 4 && body.every((segment) => segment.wordCount > 0 && segment.wordCount <= 14)) {
    role = 'poetry'; matched = body;
    rationale = 'All four or more body/lead blocks are short (at most 14 words), matching the existing poetry heuristic.';
  } else if (/kitap incelemesi|eleştiri|isbn|yayınları/iu.test(allText)) {
    role = 'review'; matched = article.segments.filter((segment) => /kitap incelemesi|eleştiri|isbn|yayınları/iu.test(segment.text));
    rationale = 'Source text contains an existing review marker.';
  } else if (/dosya|özel bölüm/iu.test(allText)) {
    role = 'dossier'; matched = article.segments.filter((segment) => /dosya|özel bölüm/iu.test(segment.text));
    rationale = 'Source text contains an existing dossier marker.';
  }

  if (role) {
    return field(role, ruleStatus, confidence, matched.map((segment) => sourceEvidence(segment, undefined, `deterministic type candidate rule: ${rationale}`)), rationale);
  }

  // Preserve the legacy parser's candidate for display, but do not turn its default
  // essay fallback into evidence-backed certainty.
  const candidates = article.segments.slice(0, Math.min(article.segments.length, 3));
  return field(
    article.editorialType,
    'uncertain',
    null,
    candidates.map((segment) => sourceEvidence(segment, undefined, 'legacy editorialType candidate; no classification rule matched')),
    'The legacy parser supplies a candidate but its essay fallback has no positive source evidence; human review is required.'
  );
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

  const roles: ArticleRoleAssignment[] = article.segments.map((segment) => {
    const explicit = explicitStyleRole(segment.styleName);
    const semanticRole = segment.footnoteId !== null && segment.footnoteId !== undefined ? 'footnote' :
      segment.tableMetadata !== null && segment.tableMetadata !== undefined ? 'table' :
      segment.role === 'unsupported' ? 'unsupported' : explicit;
    const status = semanticRole ? 'classified' as const : 'uncertain' as const;
    return {
      sourceBlockId: segment.sourceBlockId,
      orderIndex: segment.orderIndex,
      role: semanticRole ?? segment.role,
      status,
      confidence: semanticRole ? 0.95 : null,
      evidence: [evidenceFor(segment, semanticRole ? `explicit style/structure: ${segment.styleName ?? semanticRole}` : 'parser role is a fallback candidate without explicit style evidence')],
    };
  });

  const headlineSegments = article.segments.filter((segment) => segment.role === 'headline' || explicitStyleRole(segment.styleName) === 'headline');
  const headline = headlineSegments[0];
  const headlineExplicit = headline ? explicitStyleRole(headline.styleName) === 'headline' || headline.headingLevel === 1 && Boolean(headline.styleName) : false;
  const headlineField = headline
    ? field(headline.text, headlineExplicit ? 'classified' : 'uncertain', headlineExplicit ? 0.95 : null,
      [evidenceFor(headline, headlineExplicit ? 'explicit headline paragraph style/level' : 'first/short paragraph parser fallback')],
      headlineExplicit ? 'Headline is supported by an explicit paragraph style or heading level.' : 'Headline is only a parser fallback candidate; explicit source labeling was not found.')
    : field<string>(null, 'not-found', null, [], 'No headline candidate was detected.');

  const subtitleSegments = article.segments.filter((segment) => segment.role === 'subtitle' || segment.role === 'lead' || ['subtitle', 'lead'].includes(explicitStyleRole(segment.styleName) ?? ''));
  const subtitle = subtitleSegments[0];
  const subtitleExplicit = subtitle ? ['subtitle', 'lead'].includes(explicitStyleRole(subtitle.styleName) ?? '') : false;
  const subtitleField = subtitle
    ? field(subtitle.text, subtitleExplicit ? 'classified' : 'uncertain', subtitleExplicit ? 0.9 : null,
      [evidenceFor(subtitle, subtitleExplicit ? 'explicit subtitle/spot style' : 'parser subtitle/spot candidate')],
      subtitleExplicit ? 'Subtitle/spot is supported by an explicit source style.' : 'Subtitle/spot is a parser candidate without explicit source labeling.')
    : field<string>(null, 'not-found', null, [], 'No subtitle or spot candidate was detected.');

  const bodySegments = article.segments.filter((segment) => segment.role === 'body' || segment.role === 'lead');
  const bodyExplicit = bodySegments.length > 0 && bodySegments.every((segment) => explicitStyleRole(segment.styleName) === 'body' || explicitStyleRole(segment.styleName) === 'lead');
  const bodyField = bodySegments.length
    ? field(bodySegments.map((segment) => segment.sourceBlockId), bodyExplicit ? 'classified' : 'uncertain', bodyExplicit ? 0.9 : null,
      bodySegments.map((segment) => evidenceFor(segment, bodyExplicit ? 'explicit body/lead style' : 'body/lead role candidate from parser')),
      bodyExplicit ? 'Body blocks carry explicit body/lead styles.' : 'Body blocks are available, but at least one role comes from parser fallback.')
    : field<string[]>(null, 'not-found', null, [], 'No body or lead text blocks were identified.');

  const imageRecords = article.images.map((image) => ({
    imageId: image.imageId,
    targetPath: image.targetPath,
    sourceBlockIds: [] as string[],
    relationshipStatus: 'unlinked' as ArticleImageClassification['relationshipStatus'],
  }));
  const mediaBlocks = (ledger?.blocks ?? []).filter((block) => block.media.length > 0);
  const mediaEvidence = mediaBlocks.flatMap((block) => {
    const segment = article.segments.find((item) => ledgerBySegment.get(item.sourceBlockId)?.id === block.id);
    return segment ? [evidenceFor(segment, `embedded media references: ${block.media.map((media) => media.relationshipId).join(', ')}`)] : [];
  });
  const normalizeWordMediaTarget = (target: string) => target.startsWith('word/') ? target.slice('word/'.length) : target;
  const targetSources = new Map<string, { sourceBlockIds: Set<string>; unmatchedLedgerBlocks: number }>();
  for (const block of mediaBlocks) for (const media of block.media) if (media.target) {
    const target = normalizeWordMediaTarget(media.target);
    const sources = targetSources.get(target) ?? { sourceBlockIds: new Set<string>(), unmatchedLedgerBlocks: 0 };
    const segment = article.segments.find((item) => ledgerBySegment.get(item.sourceBlockId)?.id === block.id);
    if (segment) sources.sourceBlockIds.add(segment.sourceBlockId);
    else sources.unmatchedLedgerBlocks += 1;
    targetSources.set(target, sources);
  }
  for (const image of imageRecords) {
    const sources = targetSources.get(normalizeWordMediaTarget(image.targetPath));
    if (!sources) continue;
    image.sourceBlockIds = [...sources.sourceBlockIds].sort((left, right) => {
      const leftOrder = article.segments.find((segment) => segment.sourceBlockId === left)?.orderIndex ?? Number.MAX_SAFE_INTEGER;
      const rightOrder = article.segments.find((segment) => segment.sourceBlockId === right)?.orderIndex ?? Number.MAX_SAFE_INTEGER;
      return leftOrder - rightOrder || left.localeCompare(right);
    });
    image.relationshipStatus = image.sourceBlockIds.length === 1 && sources.unmatchedLedgerBlocks === 0
      ? 'linked'
      : 'ambiguous';
  }
  const everyImageLinked = imageRecords.length > 0 && imageRecords.every((image) => image.relationshipStatus === 'linked');
  const legacyImageEvidence = article.segments.filter((segment) => segment.notes.some((note) => /görsel|image|media|çizim/i.test(note)));
  const imagesEvidence = mediaEvidence.length ? mediaEvidence : legacyImageEvidence.map((segment) => evidenceFor(segment, 'parser embedded-media note'));
  const imagesField = imageRecords.length
    ? field(imageRecords, everyImageLinked ? 'classified' : 'uncertain', everyImageLinked ? 0.9 : null, imagesEvidence,
      everyImageLinked ? 'Every image target is linked to exactly one source block through ledger media references.' : 'Image records exist, but one or more targets are ambiguous or have no proven source block relationship.')
    : field<typeof imageRecords>([], ledger?.accounting.mediaReferenceCount === 0 ? 'classified' : 'not-found', ledger?.accounting.mediaReferenceCount === 0 ? 0.95 : null,
      mediaEvidence, ledger ? 'The content ledger observed no image relationships.' : 'No image record was produced; without a ledger, absence is unverified.');

  const captions: Array<{ sourceBlockId: string; text: string }> = [];
  const captionEvidence: ArticleClassificationEvidence[] = [];
  const captionExplicitness: boolean[] = [];
  for (const segment of article.segments) {
    const explicit = explicitStyleRole(segment.styleName) === 'caption' || segment.role === 'caption';
    if (explicit) {
      captions.push({ sourceBlockId: segment.sourceBlockId, text: segment.text });
      captionEvidence.push(evidenceFor(segment, explicitStyleRole(segment.styleName) === 'caption' ? 'caption paragraph style' : 'legacy caption role candidate'));
      captionExplicitness.push(explicitStyleRole(segment.styleName) === 'caption');
    }
  }
  if (ledger) for (const block of ledger.blocks) for (const media of block.media) {
    const segment = article.segments.find((item) => ledgerBySegment.get(item.sourceBlockId)?.id === block.id);
    if (!media.captionText || !segment || captions.some((caption) => caption.sourceBlockId === segment.sourceBlockId && caption.text === media.captionText)) continue;
    captions.push({ sourceBlockId: segment.sourceBlockId, text: media.captionText });
    captionEvidence.push(evidenceFor(segment, `captionText associated with media ${media.relationshipId}`));
    captionExplicitness.push(true);
  }
  const captionsField = captions.length
    ? field(captions, captionExplicitness.every(Boolean) ? 'classified' : 'uncertain',
      captionExplicitness.every(Boolean) ? 0.9 : null, captionEvidence,
      'Caption text was found in a caption-styled block or as ledger media caption evidence.')
    : field<typeof captions>(null, mediaEvidence.length ? 'not-found' : 'uncertain', null, mediaEvidence,
      mediaEvidence.length ? 'Images were observed but no caption text was linked.' : 'Caption absence cannot be established without linked image evidence.');

  const rolesField = field(roles, roles.length > 0 && roles.every((role) => role.status === 'classified') ? 'classified' : roles.length ? 'uncertain' : 'not-found',
    roles.length > 0 && roles.every((role) => role.status === 'classified') ? 0.95 : null,
    roles.flatMap((role) => role.evidence),
    'Roles are classified only from explicit styles/structure; fallback parser roles remain uncertain.');

  const fields = {
    articleType: inferArticleType(article), headline: headlineField, subtitleSpot: subtitleField,
    body: bodyField, images: imagesField, captions: captionsField, editorialRoles: rolesField,
  };
  const fieldValues = Object.values(fields);
  const classifiedFields = fieldValues.filter((item) => item.status === 'classified').length;
  const uncertainFields = fieldValues.filter((item) => item.status === 'uncertain').length;
  const notFoundFields = fieldValues.filter((item) => item.status === 'not-found').length;
  const blocksWithClassifiedRole = roles.filter((role) => role.status === 'classified').length;
  const uncertainty = fieldValues.flatMap((item, index) => item.status === 'classified' ? [] : [{
    field: Object.keys(fields)[index], reason: item.rationale,
    sourceBlockIds: item.evidence.map((evidence) => evidence.sourceBlockId),
  }]);

  return {
    format: 'folioweave-article-classification', version: 1,
    articleId: article.articleId,
    source: { fileId: article.sourceFileId, fileName: article.sourceFileName, sha256: article.sourceSha256 },
    traceability: {
      sourceByteSha256: ledger?.source.sha256 ?? article.sourceSha256,
      sourceTextSha256: ledger?.fingerprints.sourceTextSha256 ?? null,
      ledgerFingerprint: ledger?.fingerprints.representationSha256 ?? null,
    },
    fields,
    coverage: {
      totalFields: 7, classifiedFields, uncertainFields, notFoundFields,
      percent: Number(((classifiedFields / 7) * 100).toFixed(1)),
      totalSourceBlocks: article.segments.length, blocksWithClassifiedRole,
      sourceBlockPercent: article.segments.length ? Number(((blocksWithClassifiedRole / article.segments.length) * 100).toFixed(1)) : 0,
    },
    uncertainty,
  };
}
