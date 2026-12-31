import {
  type ArticleClassificationReport,
  type EditorialSectionRole,
  type IssueSectionConstraint,
  type LockedArticleConstraint,
  type PlannedArticlePlacement,
  type StructuredArticle,
} from '../../contracts/src/index.ts';
import {
  type EditorialArticleOverride,
  resolveEditorialOverrideSection,
} from './editorial-overrides.ts';

export const CANONICAL_SECTION_ORDER: readonly EditorialSectionRole[] = [
  'contents',
  'editorial',
  'focus',
  'dossier',
  'essay',
  'interview',
  'poetry',
  'critique',
  'review',
  'arts',
  'news',
  'reportage',
  'general',
  'other',
  'colophon',
] as const;

export const DEFAULT_TURKISH_SECTION_LABELS: Readonly<Record<EditorialSectionRole, string>> = {
  contents: 'İçindekiler',
  editorial: 'Sunuş',
  focus: 'Dosya',
  dossier: 'Özel Dosya',
  essay: 'Deneme',
  interview: 'Söyleşi',
  poetry: 'Şiir',
  critique: 'Eleştiri / Kitaplık',
  review: 'İnceleme',
  arts: 'Kültür Sanat',
  news: 'Haber / Aktüel',
  reportage: 'Röportaj',
  general: 'Genel Yazılar',
  other: 'Diğer',
  colophon: 'Künye',
};

export interface ResolvedSectionAssignment {
  sectionId: string;
  sectionLabel: string;
  sectionRole: EditorialSectionRole;
}

export interface UnscheduledEntry {
  article: StructuredArticle;
  sectionId: string;
  sectionSortKey: number;
  articleLock?: LockedArticleConstraint;
  editorialOverride?: EditorialArticleOverride;
  originalIndex: number;
  placement: PlannedArticlePlacement;
}

function resolvePersistedSectionAssignment(params: {
  classification: ArticleClassificationReport;
  article: StructuredArticle;
  articleLock: LockedArticleConstraint | undefined;
  persistedSectionId: string;
  sectionConstraintById?: ReadonlyMap<string, IssueSectionConstraint>;
}): ResolvedSectionAssignment {
  const { classification, article, articleLock, persistedSectionId, sectionConstraintById } = params;
  const constraint = sectionConstraintById?.get(persistedSectionId);
  if (!constraint) {
    throw new Error(
      `UNKNOWN_SECTION_MEMBERSHIP: Article ${article.articleId} references missing section ${persistedSectionId}.`,
    );
  }
  const lockedLabel = articleLock?.lockedSectionLabel;
  const hasLabelConflict =
    Boolean(lockedLabel) &&
    lockedLabel !== constraint.sectionLabel &&
    lockedLabel !== constraint.sectionId;
  if (hasLabelConflict) {
    throw new Error(
      `LOCKED_SECTION_IDENTITY_LABEL_CONFLICT: Article ${article.articleId} has a locked legacy label that conflicts with section ${persistedSectionId}.`,
    );
  }
  const fallbackRole = classification.sectionRole?.value ?? 'general';
  const role = (constraint.sectionRole ?? fallbackRole) as EditorialSectionRole;
  if (!CANONICAL_SECTION_ORDER.includes(role)) {
    throw new Error(`INVALID_SECTION_ROLE: Section ${persistedSectionId} has an unsupported editorial role.`);
  }
  return { sectionId: persistedSectionId, sectionLabel: constraint.sectionLabel, sectionRole: role };
}

function resolveLockedSectionLabelAssignment(
  classification: ArticleClassificationReport,
  lockedLabel: string,
  sectionConstraints: readonly IssueSectionConstraint[],
): ResolvedSectionAssignment {
  const matched = sectionConstraints.find(
    (s) => s.sectionLabel === lockedLabel || s.sectionId === lockedLabel,
  );
  const classifiedRole = classification.sectionRole?.value as EditorialSectionRole | undefined;
  const role = (matched?.sectionRole ?? classifiedRole ?? 'general') as EditorialSectionRole;
  const slug = lockedLabel.toLocaleLowerCase('tr-TR').replace(/\s+/gu, '-');
  return {
    sectionId: matched?.sectionId ?? `sec-${role}-${slug}`,
    sectionLabel: matched?.sectionLabel ?? lockedLabel,
    sectionRole: role,
  };
}

export function resolveSectionRoleAndLabel(params: {
  classification: ArticleClassificationReport;
  article: StructuredArticle;
  articleLock?: LockedArticleConstraint;
  sectionConstraints?: readonly IssueSectionConstraint[];
  sectionIdByArticleId?: ReadonlyMap<string, string>;
  sectionConstraintById?: ReadonlyMap<string, IssueSectionConstraint>;
  editorialOverride?: EditorialArticleOverride;
  editorialSectionIdsByKey?: Map<string, string>;
  reservedSectionIds?: ReadonlySet<string>;
}): ResolvedSectionAssignment {
  const {
    classification,
    article,
    articleLock,
    sectionConstraints = [],
    sectionIdByArticleId,
    sectionConstraintById,
    editorialOverride,
    editorialSectionIdsByKey,
    reservedSectionIds,
  } = params;

  const persistedSectionId = sectionIdByArticleId?.get(article.articleId);
  if (persistedSectionId !== undefined) {
    return resolvePersistedSectionAssignment({
      classification,
      article,
      articleLock,
      persistedSectionId,
      sectionConstraintById,
    });
  }
  if (sectionIdByArticleId) {
    const unconstrained = resolveSectionRoleAndLabel({
      classification,
      article,
      articleLock,
      editorialOverride,
      editorialSectionIdsByKey,
      reservedSectionIds,
    });
    let sectionId = unconstrained.sectionId;
    while (sectionConstraintById?.has(sectionId)) sectionId = `unconstrained-${sectionId}`;
    return { ...unconstrained, sectionId };
  }
  if (articleLock?.lockedSectionLabel) {
    return resolveLockedSectionLabelAssignment(
      classification,
      articleLock.lockedSectionLabel,
      sectionConstraints,
    );
  }

  const rawRole = (classification.sectionRole?.value ?? 'general') as EditorialSectionRole;
  const validRole: EditorialSectionRole = CANONICAL_SECTION_ORDER.includes(rawRole)
    ? rawRole
    : 'general';
  if (editorialOverride?.sectionLabel) {
    return resolveEditorialOverrideSection({
      sectionLabel: editorialOverride.sectionLabel,
      validRole,
      sectionConstraints,
      editorialSectionIdsByKey,
      reservedSectionIds,
    });
  }
  const roleConstraint = sectionConstraints.find((s) => s.sectionRole === validRole);
  if (roleConstraint) {
    return {
      sectionId: roleConstraint.sectionId,
      sectionLabel: roleConstraint.sectionLabel,
      sectionRole: validRole,
    };
  }
  return {
    sectionId: `sec-${validRole}`,
    sectionLabel: DEFAULT_TURKISH_SECTION_LABELS[validRole] ?? 'Genel Yazılar',
    sectionRole: validRole,
  };
}

function compareStartPage(aStart: number | undefined, bStart: number | undefined): number {
  if (aStart !== undefined && bStart !== undefined && aStart !== bStart) return aStart - bStart;
  return 0;
}

function compareUnscheduledEntries(
  a: UnscheduledEntry,
  b: UnscheduledEntry,
  sectionConstraintById: ReadonlyMap<string, IssueSectionConstraint>,
): number {
  const aEditorialPos = a.editorialOverride?.position;
  const bEditorialPos = b.editorialOverride?.position;
  if (aEditorialPos !== undefined && bEditorialPos !== undefined && aEditorialPos !== bEditorialPos) {
    return aEditorialPos - bEditorialPos;
  }
  const secStartDiff = compareStartPage(
    sectionConstraintById.get(a.sectionId)?.lockedStartPage,
    sectionConstraintById.get(b.sectionId)?.lockedStartPage,
  );
  if (secStartDiff !== 0) return secStartDiff;
  if (a.sectionSortKey !== b.sectionSortKey) return a.sectionSortKey - b.sectionSortKey;
  if (a.sectionId !== b.sectionId) return a.sectionId.localeCompare(b.sectionId);
  const artStartDiff = compareStartPage(a.articleLock?.lockedStartPage, b.articleLock?.lockedStartPage);
  if (artStartDiff !== 0) return artStartDiff;
  if (a.originalIndex !== b.originalIndex) return a.originalIndex - b.originalIndex;
  return a.article.articleId.localeCompare(b.article.articleId);
}

function placePinnedEntries(
  sorted: readonly UnscheduledEntry[],
  totalCount: number,
): { slots: Array<UnscheduledEntry | undefined>; floating: UnscheduledEntry[] } {
  const slots = Array.from<UnscheduledEntry | undefined>({ length: totalCount });
  const floating: UnscheduledEntry[] = [];
  for (const entry of sorted) {
    const pos = entry.articleLock?.lockedPosition;
    const isBoundedPin = pos !== undefined && pos >= 1 && pos <= totalCount;
    if (isBoundedPin && !slots[pos - 1]) {
      slots[pos - 1] = entry;
    } else {
      floating.push(entry);
    }
  }
  return { slots, floating };
}

function fillFloatingEntries(
  slots: Array<UnscheduledEntry | undefined>,
  floating: readonly UnscheduledEntry[],
): UnscheduledEntry[] {
  let floatCursor = 0;
  return slots.map((slot) => slot ?? floating[floatCursor++]!);
}

export function orderUnscheduledEntries(
  unscheduledEntries: readonly UnscheduledEntry[],
  sectionConstraintById: ReadonlyMap<string, IssueSectionConstraint>,
): UnscheduledEntry[] {
  const sorted = [...unscheduledEntries].sort((a, b) =>
    compareUnscheduledEntries(a, b, sectionConstraintById),
  );
  const { slots, floating } = placePinnedEntries(sorted, unscheduledEntries.length);
  return fillFloatingEntries(slots, floating);
}
