import {
  EditorialContentRole,
  EditorialStyleRole,
  IdmlInspectionReport,
  IdmlStyleRecord,
  IssueSectionConstraint,
  IssuePlanArticleItem,
  LayoutArchetype,
  PageRangeEstimate,
  ReviewedSectionTransition,
  ReviewedSectionTransitionSchema,
  SCHEMA_VERSION,
  StructuredArticle,
  VersionedIssuePlan,
  VersionedIssuePlanSchema,
  classifyEditorialStyleRole,
  collapseStyleName,
  inferEditorialContentRoleHint,
} from '../../contracts/src/index.ts';

export const UNASSIGNED_ARCHETYPE_ID = 'unassigned-archetype' as const;

const STYLE_ROLE_TO_SLOT: Partial<Record<EditorialStyleRole, string>> = {
  headline: 'headline',
  subtitle: 'subtitle',
  heading: 'heading',
  byline: 'byline',
  pullquote: 'pullQuote',
  caption: 'caption',
  footnote: 'footnote',
  table: 'table',
  body: 'body',
};

function groupBy<T>(
  items: readonly T[],
  predicate: (item: T) => boolean,
  keyOf: (item: T) => string
): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    if (!predicate(item)) continue;
    const key = keyOf(item);
    let bucket = grouped.get(key);
    if (!bucket) {
      bucket = [];
      grouped.set(key, bucket);
    }
    bucket.push(item);
  }
  return grouped;
}

function buildParagraphStyleLookup(styles: readonly IdmlStyleRecord[]): Map<string, IdmlStyleRecord> {
  const lookup = new Map<string, IdmlStyleRecord>();
  for (const style of styles) {
    if (style.kind !== 'paragraph') continue;
    lookup.set(style.styleId, style);
    lookup.set(style.name, style);
  }
  return lookup;
}

interface SpreadEditorialEvidence {
  expectedSlots: Set<string>;
  observedStyleNames: string[];
  activeStoryCount: number;
  totalActiveWords: number;
}

function collectSpreadActiveStories(
  textFrames: readonly IdmlInspectionReport['textFrames'][number][],
  activeStoriesById: ReadonlyMap<string, IdmlInspectionReport['stories']>
): IdmlInspectionReport['stories'] {
  const storyIds = new Set(
    textFrames.map((frame) => frame.parentStoryId).filter((id): id is string => Boolean(id))
  );
  return [...storyIds].flatMap((storyId) => activeStoriesById.get(storyId) ?? []);
}

function recordStoryConstructSlots(
  unsupportedConstructs: readonly string[],
  expectedSlots: Set<string>
): void {
  const normalized = unsupportedConstructs.map((construct) =>
    construct.normalize('NFC').toLocaleLowerCase('tr-TR')
  );
  if (normalized.includes('table')) expectedSlots.add('table');
  if (normalized.includes('footnote')) expectedSlots.add('footnote');
}

function collectSpreadEditorialEvidence(
  textFrames: readonly IdmlInspectionReport['textFrames'][number][],
  imageFrames: readonly IdmlInspectionReport['imageFrames'][number][],
  activeStoriesById: ReadonlyMap<string, IdmlInspectionReport['stories']>,
  paragraphStyleByKey: ReadonlyMap<string, IdmlStyleRecord>
): SpreadEditorialEvidence {
  const activeStories = collectSpreadActiveStories(textFrames, activeStoriesById);
  const expectedSlots = new Set<string>();
  const observedStyleNames: string[] = [];
  let totalActiveWords = 0;

  for (const story of activeStories) {
    totalActiveWords += story.wordCount;
    recordStorySlots(story, paragraphStyleByKey, expectedSlots, observedStyleNames);
  }

  if (imageFrames.length > 0) expectedSlots.add('image');
  if (expectedSlots.size === 0) expectedSlots.add('body');

  return {
    expectedSlots,
    observedStyleNames,
    activeStoryCount: activeStories.length,
    totalActiveWords,
  };
}

function recordStorySlots(
  story: IdmlInspectionReport['stories'][number],
  paragraphStyleByKey: ReadonlyMap<string, IdmlStyleRecord>,
  expectedSlots: Set<string>,
  observedStyleNames: string[]
): void {
  recordStoryConstructSlots(story.unsupportedConstructs, expectedSlots);

  if (story.appliedParagraphStyles.length === 0) {
    expectedSlots.add('body');
    return;
  }

  for (const styleRef of story.appliedParagraphStyles) {
    const matchedStyle = paragraphStyleByKey.get(styleRef);
    const resolvedName = matchedStyle?.name ?? styleRef;
    observedStyleNames.push(resolvedName);
    const role = classifyEditorialStyleRole(resolvedName, {
      pointSize: matchedStyle?.pointSize,
    });
    const slot = STYLE_ROLE_TO_SLOT[role];
    if (slot) expectedSlots.add(slot);
  }
}

function inferSpreadContentRole(
  evidence: SpreadEditorialEvidence,
  imageFrameCount: number,
  pageCount: number
): EditorialContentRole {
  const styleRoleHint = inferEditorialContentRoleHint(evidence.observedStyleNames);
  if (styleRoleHint) return styleRoleHint;

  const { expectedSlots, activeStoryCount, totalActiveWords } = evidence;
  if (imageFrameCount > 0 && !expectedSlots.has('body') && !expectedSlots.has('headline')) {
    return 'photo-essay';
  }
  if (imageFrameCount >= 2 && totalActiveWords < 200 && activeStoryCount > 0) {
    return 'photo-essay';
  }
  if (activeStoryCount === 0) return 'other';

  if (expectedSlots.has('table') || totalActiveWords > 1500) return 'dossier';
  if (pageCount === 1 && expectedSlots.has('body') && totalActiveWords <= 900) return 'column';

  const hasEditorialFlow =
    expectedSlots.has('body') ||
    expectedSlots.has('headline') ||
    expectedSlots.has('subtitle') ||
    expectedSlots.has('heading') ||
    expectedSlots.has('pullQuote');
  return hasEditorialFlow ? 'essay' : 'other';
}

/** Build source-linked spread candidates without claiming a native or visual measurement. */
export function deriveArchetypesFromIdml(report: IdmlInspectionReport): LayoutArchetype[] {
  if (report.status !== 'parsed' && report.status !== 'partially-parsed') return [];

  const paragraphStyleByKey = buildParagraphStyleLookup(report.styles);
  const visibleTextFramesBySpread = groupBy(report.textFrames, (frame) => frame.isVisible, (frame) => frame.spreadId);
  const visibleImageFramesBySpread = groupBy(report.imageFrames, (frame) => frame.isVisible, (frame) => frame.spreadId);
  const activeStoriesById = groupBy(report.stories, (story) => story.isActive, (story) => story.storyId);

  return report.spreads
    .filter((spread) => spread.spreadType === 'document-spread')
    .map((spread, pageIndex) => {
      const textFrames = visibleTextFramesBySpread.get(spread.spreadId) ?? [];
      const imageFrames = visibleImageFramesBySpread.get(spread.spreadId) ?? [];
      const evidence = collectSpreadEditorialEvidence(
        textFrames,
        imageFrames,
        activeStoriesById,
        paragraphStyleByKey
      );
      const contentRole = inferSpreadContentRole(evidence, imageFrames.length, spread.pages.length);
      const columns = textFrames
        .map((frame) => frame.columnCount)
        .filter((count): count is number => Number.isInteger(count) && count !== undefined && count > 0);
      const recommendedColumns = columns.length
        ? Math.max(1, Math.min(6, Math.round(columns.reduce((sum, count) => sum + count, 0) / columns.length)))
        : undefined;
      const archetypeId = `idml-${report.sha256.slice(0, 10)}-${spread.spreadId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      return {
        schemaVersion: SCHEMA_VERSION,
        archetypeId,
        label: `${report.fileName} · ${spread.spreadId} (${textFrames.length} metin ç.)`,
        description: `${textFrames.length} görünür metin ve ${imageFrames.length} görünür görsel çerçevesi; IDML yapısından türetilmiş aday.`,
        sourceEvidence: [{ issueId: report.fileId, pageIndex, sourceFileHash: report.sha256, spreadId: spread.spreadId, note: report.fileName }],
        contentRole,
        expectedSlots: [...evidence.expectedSlots].sort(),
        hardConstraints: [],
        softConstraints: ['IDML frame/story yapısından türetilmiş; gerçek tipografik uyum ve sayfa taşması ölçülmemiştir.'],
        ...(recommendedColumns ? { recommendedColumns } : {}),
        adjustableGeometry: true,
        confidence: null,
        status: report.isSampleData ? 'sample-only' as const : 'inferred-candidate' as const,
      };
    });
}

export interface ArchetypeRecommendation {
  archetypeId: string;
  label: string;
  score: number;
  rationale: string;
  evidence: string[];
  sourceEvidence: LayoutArchetype['sourceEvidence'];
  confidence: number | null;
  status: LayoutArchetype['status'];
  reviewRequired: true;
}

const SLOT_ROLE_ALIASES: Record<string, string[]> = {
  headline: ['headline', 'title', 'başlık', 'ana başlık'],
  subtitle: ['subtitle', 'dek', 'spot', 'altbaşlık'],
  byline: ['byline', 'author', 'yazar', 'imza'],
  lead: ['lead', 'opening', 'giriş', 'açılış'],
  heading: ['heading', 'section heading', 'ara başlık'],
  body: ['body', 'text', 'metin', 'gövde'],
  pullQuote: ['pullquote', 'pull quote', 'quote', 'alıntı'],
  caption: ['caption', 'cutline', 'altyazı', 'resim altı'],
  table: ['table', 'tablo'],
  footnote: ['footnote', 'dipnot'],
  image: ['image', 'photo', 'visual', 'görsel', 'fotoğraf'],
};

function normalizeSlot(value: string): string {
  return collapseStyleName(value);
}

export interface RecommendArchetypesOptions {
  approvedOnly?: boolean;
}

/**
 * Rank existing, source-backed layout archetypes against extracted article structure.
 * Scores are deterministic relevance scores, not model confidence or measured fit.
 */
function buildPresentNormalizedAliases(presentRoles: ReadonlySet<string>): Set<string> {
  const normalizedAliases = new Set<string>();
  for (const [role, aliases] of Object.entries(SLOT_ROLE_ALIASES)) {
    if (!presentRoles.has(role)) continue;
    for (const alias of aliases) {
      normalizedAliases.add(normalizeSlot(alias));
    }
  }
  return normalizedAliases;
}

export function recommendArchetypes(
  article: StructuredArticle,
  archetypes: readonly LayoutArchetype[],
  limit = 3,
  options?: RecommendArchetypesOptions
): ArchetypeRecommendation[] {
  if (!Number.isInteger(limit) || limit < 1) return [];

  const presentRoles = new Set<string>(article.segments.map((segment) => segment.role));
  if (article.images.length > 0 || article.lossAccounting.embeddedMediaCount > 0) {
    presentRoles.add('image');
  }
  const roleEvidence = Array.from(presentRoles).sort();
  const presentNormalizedAliases = buildPresentNormalizedAliases(presentRoles);

  return archetypes
    .filter((archetype) => {
      if (archetype.status === 'rejected') return false;
      return options?.approvedOnly ? archetype.status === 'approved' : true;
    })
    .map((archetype) => {
      const matches = archetype.expectedSlots.filter((slot) =>
        presentNormalizedAliases.has(normalizeSlot(slot))
      );
      const roleMatch = archetype.contentRole === article.editorialType;
      const totalSignals = Math.max(1, archetype.expectedSlots.length + 1);
      const score = Number(((matches.length + Number(roleMatch)) / totalSignals).toFixed(3));
      const evidence = [
        `DOCX editorialType=${article.editorialType}${roleMatch ? ' (eşleşti)' : ' (eşleşmedi)'}`,
        `Kaynak blok rolleri: ${roleEvidence.join(', ') || 'belirlenmedi'}`,
        matches.length
          ? `Arketip yuvalarıyla eşleşen roller: ${matches.join(', ')}`
          : 'Beklenen yuvalarla eşleşen kaynak rolü yok',
        `Arketip kaynak kanıtı: ${archetype.sourceEvidence.length} referans`,
      ];
      return {
        archetypeId: archetype.archetypeId,
        label: archetype.label,
        score,
        rationale: `Yapısal benzerlik adayı (puan ${score}); yerel dizgi/uyum ölçümü değildir. Tasarımcı doğrulaması gerekir.`,
        evidence,
        sourceEvidence: archetype.sourceEvidence,
        confidence: archetype.confidence,
        status: archetype.status,
        reviewRequired: true as const,
      };
    })
    .sort((a, b) => b.score - a.score || a.archetypeId.localeCompare(b.archetypeId))
    .slice(0, limit);
}

export interface IssuePlanValidationContext {
  knownArticleIds: ReadonlySet<string>;
  knownArchetypeIds: ReadonlySet<string>;
  inspectedIdmlByFileId: ReadonlyMap<string, IdmlInspectionReport>;
}

export function estimateHeuristicPageRange(
  article: StructuredArticle,
  archetype?: LayoutArchetype
): PageRangeEstimate {
  const words = article.lossAccounting.totalWordsExtracted;
  const imageCount = Math.max(article.images.length, article.lossAccounting.embeddedMediaCount);
  const tableCount = article.lossAccounting.tablesDetected;

  // Approximate editorial density: ~320-450 words per magazine page, plus opener/image overhead
  const baseMin = Math.max(1, Math.ceil(words / 460) + (imageCount > 0 ? 1 : 0));
  const baseMax = Math.max(
    baseMin + 1,
    Math.ceil(words / 290) + Math.ceil(imageCount * 0.6) + tableCount + 1
  );

  const roleNote =
    archetype?.contentRole === 'poetry'
      ? 'Şiir/kısa metin geniş boşluklu tek sütun sezgisel tahmini'
      : archetype?.contentRole === 'interview'
      ? 'Söyleşi açılış görseli ve soru-cevap akışı sezgisel tahmini'
      : 'Kelime sayısı, görsel ve tablo yoğunluğuna dayalı sezgisel (ölçülmemiş) tahmin';

  return {
    min: baseMin,
    max: baseMax,
    source: 'heuristic-unmeasured',
    rationale: `${words} kelime, ${imageCount} görsel, ${tableCount} tablo (${roleNote}). Gerçek sayfa sığdırma ölçümü yerel InDesign dizgi motoru gerektirir.`,
  };
}

function assertValidIdmlStoryBinding(
  targetIssueFileId: string,
  targetStoryId: string,
  inspectedIdmlByFileId: ReadonlyMap<string, IdmlInspectionReport>
): void {
  const report = inspectedIdmlByFileId.get(targetIssueFileId);
  if (!report) {
    throw new Error(
      `BILINMEYEN_HEDEF_IDML: "${targetIssueFileId}" kimlikli IDML denetim raporu bulunamadı.`
    );
  }
  const story = report.stories.find((s) => s.storyId === targetStoryId);
  if (!story) {
    throw new Error(
      `BILINMEYEN_HEDEF_OYKU: "${targetStoryId}" öyküsü "${report.fileName}" arşivinde mevcut değil.`
    );
  }
  if (story.storyContext === 'master-spread-only') {
    throw new Error(
      `MASTER_SPREAD_OYKU_BAGLANTISI_REDDEDILDI: "${targetStoryId}" öyküsü "${report.fileName}" içinde yalnızca kalıp sayfada (MasterSpread) yer alıyor; belge makalesi bağlanamaz.`
    );
  }
  if (!story.isActive) {
    throw new Error(
      `YETIM_OYKU_BAGLANTISI_REDDEDILDI: "${targetStoryId}" öyküsü "${report.fileName}" içinde hiçbir görünür TextFrame tarafından referans alınmıyor (yetim öykü).`
    );
  }
  if (story.editSafety === 'unsupported-read-only') {
    throw new Error(
      `DESTEKLENMEYEN_OYKU_BAGLANTISI_REDDEDILDI: "${targetStoryId}" öyküsü "${report.fileName}" içinde desteklenmeyen yapı (${story.unsupportedConstructs.join(', ') || 'bozuk zincir'}) içerdiği için güvenli düzenlenebilir değil.`
    );
  }
}

export function validateIssuePlanProposal(
  plan: VersionedIssuePlan,
  context: IssuePlanValidationContext
): { valid: true; warnings: string[] } {
  // 1. Validate schema
  const parsed = VersionedIssuePlanSchema.parse(plan);
  const warnings: string[] = [];

  // 2. Check duplicate positions or duplicate articleIds
  const seenArticles = new Set<string>();
  const seenPositions = new Set<number>();

  for (const item of parsed.articles) {
    if (!context.knownArticleIds.has(item.articleId)) {
      throw new Error(
        `BILINMEYEN_MAKALE_REFERANSI: Sayı planındaki "${item.articleId}" kimlikli makale projede bulunamadı.`
      );
    }
    if (seenArticles.has(item.articleId)) {
      throw new Error(`TEKRARLANAN_MAKALE: "${item.articleId}" sayı planına birden fazla kez eklenmiş.`);
    }
    seenArticles.add(item.articleId);

    if (seenPositions.has(item.position)) {
      throw new Error(`TEKRARLANAN_SIRA_NO: Sayı planında ${item.position}. sıra birden fazla öğeye atanmış.`);
    }
    seenPositions.add(item.position);

    for (const archId of item.archetypeCandidates) {
      if (archId === UNASSIGNED_ARCHETYPE_ID) {
        warnings.push(
          `Sıra #${item.position} (${item.articleId}): Henüz onaylanmış bir mizanpaj arketipi atanmadı (${UNASSIGNED_ARCHETYPE_ID}).`
        );
        continue;
      }
      if (!context.knownArchetypeIds.has(archId)) {
        throw new Error(
          `BILINMEYEN_ARKETIP_ADAYI: "${item.articleId}" makalesi için belirtilen "${archId}" mizanpaj arketipi kayıtlı değil.`
        );
      }
    }

    if (item.estimatedPages.min > item.estimatedPages.max) {
      throw new Error(
        `GECERSIZ_SAYFA_ARALIGI: "${item.articleId}" için minimum sayfa (${item.estimatedPages.min}) maksimum sayfadan (${item.estimatedPages.max}) büyük olamaz.`
      );
    }

    // 3. Check optional IDML Story binding
    if (item.targetIssueFileId && item.targetStoryId) {
      assertValidIdmlStoryBinding(item.targetIssueFileId, item.targetStoryId, context.inspectedIdmlByFileId);
    }

    if (item.reviewRequired) {
      warnings.push(
        `Sıra #${item.position} (${item.articleId}): Tasarımcı/editör incelemesi bekliyor.`
      );
    }
  }

  const totalMin = parsed.articles.reduce((s, a) => s + a.estimatedPages.min, 0);
  const totalMax = parsed.articles.reduce((s, a) => s + a.estimatedPages.max, 0);
  if (totalMin > parsed.targetPageBudget) {
    warnings.push(
      `Sezgisel en düşük sayfa toplamı (${totalMin} s.), hedef sayı bütçesini (${parsed.targetPageBudget} s.) aşıyor.`
    );
  } else if (totalMax > parsed.targetPageBudget) {
    warnings.push(
      `Sezgisel üst sayfa sınırı (${totalMax} s.), hedef sayı bütçesini (${parsed.targetPageBudget} s.) aşabilir.`
    );
  }

  return { valid: true, warnings };
}

function sectionMembers(plan: VersionedIssuePlan, sectionId: string): string[] {
  return plan.articles
    .filter((article) => article.sectionId === sectionId)
    .map((article) => article.articleId)
    .sort();
}

function haveSameMembers(before: readonly string[], after: readonly string[]): boolean {
  return before.length === after.length && before.every((id, index) => id === after[index]);
}

function haveExactSameIds(expected: ReadonlySet<string>, actual: ReadonlySet<string>): boolean {
  return actual.size === expected.size && [...expected].every((id) => actual.has(id));
}

function validateSectionConstraintTransition(
  existing: VersionedIssuePlan,
  updated: VersionedIssuePlan,
  reviewedTransition?: ReviewedSectionTransition
): ReviewedSectionTransition | undefined {
  const nextById = new Map((updated.sectionConstraints ?? []).map((section) => [section.sectionId, section]));
  const removedPersistedSectionIds: string[] = [];
  const membershipChangedPersistedSectionIds: string[] = [];
  const lockedViolations: string[] = [];

  for (const previous of existing.sectionConstraints ?? []) {
    const next = nextById.get(previous.sectionId);
    if (!next) {
      removedPersistedSectionIds.push(previous.sectionId);
      if (previous.locked) {
        lockedViolations.push(previous.sectionId);
      }
      continue;
    }
    const beforeMembers = sectionMembers(existing, previous.sectionId);
    const afterMembers = sectionMembers(updated, previous.sectionId);
    if (!haveSameMembers(beforeMembers, afterMembers)) {
      membershipChangedPersistedSectionIds.push(previous.sectionId);
      if (previous.locked || next.locked) {
        lockedViolations.push(previous.sectionId);
      }
    }
    if (previous.locked && next.locked && !sameConstraintExceptLabel(previous, next)) {
      throw new Error(`LOCKED_SECTION_MUST_BE_UNLOCKED_BEFORE_EDIT:${previous.sectionId}`);
    }
  }

  const allAffectedSectionIds = new Set([
    ...removedPersistedSectionIds,
    ...membershipChangedPersistedSectionIds,
  ]);

  if (allAffectedSectionIds.size === 0) {
    if (reviewedTransition !== undefined) {
      throw new Error('REVIEWED_TRANSITION_NO_PERSISTED_CHANGE');
    }
    return undefined;
  }

  if (!reviewedTransition) {
    if (removedPersistedSectionIds.length > 0) {
      throw new Error(`SECTION_IDENTITY_REMOVAL_REQUIRES_REVIEW:${removedPersistedSectionIds[0]}`);
    }
    throw new Error(`SECTION_MEMBERSHIP_TRANSITION_REQUIRES_REVIEW:${membershipChangedPersistedSectionIds[0]}`);
  }

  if (lockedViolations.length > 0) {
    throw new Error(`LOCKED_SECTION_MUST_BE_UNLOCKED_BEFORE_EDIT:${lockedViolations[0]}`);
  }

  const parsedTransition = ReviewedSectionTransitionSchema.parse(reviewedTransition);
  const expectedType: ReviewedSectionTransition['transitionType'] =
    removedPersistedSectionIds.length > 0 ? 'remove-section' : 'reassign-membership';
  if (parsedTransition.transitionType !== expectedType) {
    throw new Error(`REVIEWED_TRANSITION_TYPE_MISMATCH:expected=${expectedType}`);
  }

  const declaredIds = new Set(parsedTransition.affectedSectionIds);
  if (!haveExactSameIds(allAffectedSectionIds, declaredIds)) {
    const expectedList = [...allAffectedSectionIds].sort().join(',');
    throw new Error(`REVIEWED_TRANSITION_AFFECTED_SECTIONS_MISMATCH:expected=${expectedList}`);
  }

  return {
    ...parsedTransition,
    affectedSectionIds: [...declaredIds].sort(),
  };
}

function sameConstraintExceptLabel(a: IssueSectionConstraint, b: IssueSectionConstraint): boolean {
  const { sectionLabel: _aLabel, ...aRest } = a;
  const { sectionLabel: _bLabel, ...bRest } = b;
  return JSON.stringify(aRest) === JSON.stringify(bRest);
}

function hasMaterialSectionChange(a: VersionedIssuePlan, b: VersionedIssuePlan): boolean {
  const oldConstraints = a.sectionConstraints ?? [];
  const newConstraints = b.sectionConstraints ?? [];
  if (JSON.stringify(oldConstraints) !== JSON.stringify(newConstraints)) return true;
  const oldMembership = a.articles.map(({ articleId, sectionId, sectionLabel }) => [articleId, sectionId ?? null, sectionLabel]);
  const newMembership = b.articles.map(({ articleId, sectionId, sectionLabel }) => [articleId, sectionId ?? null, sectionLabel]);
  return JSON.stringify(oldMembership) !== JSON.stringify(newMembership);
}

export function applyIssuePlanUpdate(
  existing: VersionedIssuePlan,
  expectedVersion: number,
  patch: {
    issueTitle?: string;
    issueNumber?: string;
    targetPageBudget?: number;
    status?: VersionedIssuePlan['status'];
    articles?: IssuePlanArticleItem[];
    sectionConstraints?: IssueSectionConstraint[];
    compositionProfileRef?: VersionedIssuePlan['compositionProfileRef'] | null;
    reviewedTransition?: ReviewedSectionTransition;
  },
  context: IssuePlanValidationContext
): { plan: VersionedIssuePlan; warnings: string[]; reviewedTransition?: ReviewedSectionTransition } {
  if (existing.version !== expectedVersion) {
    throw new Error(
      `SURUM_CAKISMASI (VERSION_CONFLICT): Plan sürümü değişmiş (beklenen: v${expectedVersion}, mevcut: v${existing.version}). Üzerine yazma engellendi.`
    );
  }

  const candidate: VersionedIssuePlan = {
    ...existing,
    issueTitle: patch.issueTitle ?? existing.issueTitle,
    issueNumber: patch.issueNumber ?? existing.issueNumber,
    targetPageBudget: patch.targetPageBudget ?? existing.targetPageBudget,
    status: patch.status ?? existing.status,
    articles: patch.articles
      ? patch.articles.map((item, idx) => ({
          ...item,
          position: idx + 1,
        }))
      : existing.articles,
    ...(patch.sectionConstraints !== undefined
      ? { sectionConstraints: patch.sectionConstraints }
      : existing.sectionConstraints !== undefined
        ? { sectionConstraints: existing.sectionConstraints }
        : {}),
    ...(patch.compositionProfileRef === undefined
      ? (existing.compositionProfileRef ? { compositionProfileRef: existing.compositionProfileRef } : {})
      : patch.compositionProfileRef === null
        ? {}
        : { compositionProfileRef: patch.compositionProfileRef }),
    version: existing.version + 1,
    updatedAt: new Date().toISOString(),
    schemaVersion: SCHEMA_VERSION,
    nativeLayoutVerified: false,
  };

  const validatedTransition = validateSectionConstraintTransition(existing, candidate, patch.reviewedTransition);
  const sectionChanged = hasMaterialSectionChange(existing, candidate);
  if (sectionChanged && patch.status === 'approved') {
    throw new Error('APPROVAL_CANNOT_SURVIVE_CONSTRAINT_CHANGE');
  }
  const updated: VersionedIssuePlan = sectionChanged &&
      ['approved', 'processing', 'structurally-validated', 'native-verified'].includes(existing.status)
    ? { ...candidate, status: 'proposed' }
    : candidate;

  const { warnings } = validateIssuePlanProposal(updated, context);
  return {
    plan: updated,
    warnings,
    ...(validatedTransition ? { reviewedTransition: validatedTransition } : {}),
  };
}

export {
  classifyArticleStructure,
  extractManuscriptMetrics,
  type DocxFidelityIRLike,
} from './article-classification.ts';
export {
  type DesignDnaArchetypeLike,
  type DesignDnaLibraryLike,
  type DesignDnaProvider,
  type DesignDnaRetrievalOptions,
  convertRecommendationToPlanItem,
  isVerifiedRealProvenance,
  LiveDesignDnaAdapter,
  OfflineFallbackDesignDnaProvider,
} from './design-dna-adapter.ts';
export {
  assertOfflinePageFitHonesty,
  computeHeuristicPageRangeFromMetrics,
  OfflineHeuristicPageFitAdapter,
  type PageFitMeasurementAdapter,
  type PageFitMeasurementInput,
} from './page-fit.ts';
export {
  type BudgetOptimizationInput,
  computeParityPadding,
  computePlacementSchedule,
  validateAndOptimizeIssueBudget,
} from './budget-optimizer.ts';
export {
  buildSyntheticTwentyArticleCorpus,
  CANONICAL_SECTION_ORDER,
  DEFAULT_TURKISH_SECTION_LABELS,
  planWholeIssue,
  type WholeIssuePlanningInput,
} from './whole-issue-planner.ts';
// Note: layout-constraint-contract.ts and script-typography-checks.ts are Node/server-only
// modules (they import `node:crypto`) and must be imported directly rather than re-exported
// from this browser-imported barrel.
export {
  ArticleRoleSchema,
  type ArticleRole,
  EditorialSectionRoleSchema,
  type EditorialSectionRole,
  ArticleClassificationStatusSchema,
  type ArticleClassificationStatus,
  ArticleClassificationEvidenceSchema,
  type ArticleClassificationEvidence,
  ArticleClassificationFieldSchema,
  type ArticleClassificationField,
  ArticleRoleAssignmentSchema,
  type ArticleRoleAssignment,
  ArticleImageClassificationSchema,
  type ArticleImageClassification,
  ManuscriptMetricsSchema,
  type ManuscriptMetrics,
  ArticleClassificationReportSchema,
  type ArticleClassificationReport,
  PageFitEvidenceClassificationSchema,
  type PageFitEvidenceClassification,
  OfflinePageFitEvidenceClassificationSchema,
  type OfflinePageFitEvidenceClassification,
  HeuristicOversetRiskSchema,
  type HeuristicOversetRisk,
  PageFitMeasurementRecordSchema,
  type PageFitMeasurementRecord,
  DesignDnaLifecycleStatusSchema,
  type DesignDnaLifecycleStatus,
  DesignDnaRecommendationSchema,
  type DesignDnaRecommendation,
  DesignDnaDiagnosticReasonSchema,
  type DesignDnaDiagnosticReason,
  DesignDnaRetrievalResultSchema,
  type DesignDnaRetrievalResult,
  SectionStartPageParitySchema,
  type SectionStartPageParity,
  IssueSectionConstraintSchema,
  type IssueSectionConstraint,
  LockedArticleConstraintSchema,
  type LockedArticleConstraint,
  PlannedArticlePlacementSchema,
  type PlannedArticlePlacement,
  PlannedSectionSummarySchema,
  type PlannedSectionSummary,
  ConstraintViolationCodeSchema,
  type ConstraintViolationCode,
  ConstraintDiagnosticSchema,
  type ConstraintDiagnostic,
  AlternativeIssuePlanProposalSchema,
  type AlternativeIssuePlanProposal,
  BudgetValidationAndOptimizationReportSchema,
  type BudgetValidationAndOptimizationReport,
  WholeIssuePlanningResultSchema,
  type WholeIssuePlanningResult,
  type StructuredArticle,
} from '../../contracts/src/index.ts';
