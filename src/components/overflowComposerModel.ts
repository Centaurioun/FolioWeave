import type {
  CompositionProfileRef,
  IdmlInspectionReport,
  IdmlStoryRecord,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';

export type ComposerProducer = 'existing-story-v1' | 'overflow-safe-v1';

export type OverflowEligibilityConstraintId =
  | 'single-article'
  | 'single-frame'
  | 'paragraph-only';

export interface OverflowEligibilityBadge {
  id: OverflowEligibilityConstraintId;
  status: 'pass' | 'fail' | 'pending';
  label: string;
  detail: string;
}

export interface OverflowSafeEligibilitySummary {
  eligible: boolean;
  badges: OverflowEligibilityBadge[];
  blockingReasons: string[];
}

export function isSameCompositionProfileRef(
  a: CompositionProfileRef | null | undefined,
  b: CompositionProfileRef | null | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    a.profileId === b.profileId &&
    a.profileVersion === b.profileVersion &&
    a.profileContentSha256 === b.profileContentSha256
  );
}

export function articleHasNonParagraphDocxContent(
  article: StructuredArticle,
  lossReport?: {
    overallDisposition: 'supported' | 'review-required' | 'unsupported';
    summary: {
      tableCount: number;
      endnoteCount: number;
      unsupportedBlocks: number;
    };
  } | null,
): { blocked: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const hasEndnote =
    (article.lossAccounting.endnotesDetected ?? 0) > 0 ||
    (article.lossAccounting.unlinkedEndnotesCount ?? 0) > 0 ||
    (lossReport?.summary.endnoteCount ?? 0) > 0 ||
    article.segments.some(
      (segment) =>
        segment.role === 'endnote' ||
        segment.noteKind === 'endnote' ||
        segment.inlineFormatting.hasEndnoteRefs ||
        (segment.referencedEndnoteIds?.length ?? 0) > 0,
    );
  if (hasEndnote) {
    reasons.push('DOCX içinde sonnot (endnote) içeriği tespit edildi.');
  }

  const hasTable =
    (article.lossAccounting.tablesDetected ?? 0) > 0 ||
    (lossReport?.summary.tableCount ?? 0) > 0 ||
    article.segments.some((segment) => segment.role === 'table');
  if (hasTable) {
    reasons.push('DOCX içinde tablo (table) bloğu tespit edildi.');
  }

  const hasUnsupported =
    (article.lossAccounting.unsupportedBlocks ?? 0) > 0 ||
    (lossReport?.summary.unsupportedBlocks ?? 0) > 0 ||
    lossReport?.overallDisposition === 'unsupported';
  if (hasUnsupported && !hasEndnote && !hasTable) {
    reasons.push('DOCX içinde yalnızca paragraf kapsamı dışında desteklenmeyen yapı bulunuyor.');
  }

  return { blocked: reasons.length > 0, reasons };
}

export function evaluateOverflowSafeEligibility(input: {
  mode: 'single' | 'issue';
  selectedArticles: StructuredArticle[];
  targetStory?: IdmlStoryRecord | null;
  textFrames?: ReadonlyArray<IdmlInspectionReport['textFrames'][number]>;
  lossReport?: {
    overallDisposition: 'supported' | 'review-required' | 'unsupported';
    summary: {
      tableCount: number;
      endnoteCount: number;
      unsupportedBlocks: number;
    };
  } | null;
}): OverflowSafeEligibilitySummary {
  const { mode, selectedArticles, targetStory, textFrames, lossReport } = input;
  const badges: OverflowEligibilityBadge[] = [];
  const blockingReasons: string[] = [];

  // 1. Single-article constraint
  if (mode === 'single' && selectedArticles.length === 1) {
    badges.push({
      id: 'single-article',
      status: 'pass',
      label: 'Tek makale',
      detail: 'Tek makale modu ve 1 seçili makale doğrulandı.',
    });
  } else {
    const reason =
      mode !== 'single' || selectedArticles.length > 1
        ? `Taşma korumalı profil yalnızca tek makale modunda çalışır (şu an ${selectedArticles.length} makale / ${mode === 'issue' ? 'sayı modu' : 'tek makale modu'}). Çoklu makale için existing-story-v1 kullanın.`
        : 'Taşma korumalı profil için tam olarak 1 makale seçilmelidir.';
    badges.push({
      id: 'single-article',
      status: 'fail',
      label: 'Tek makale gerekli',
      detail: reason,
    });
    blockingReasons.push(reason);
  }

  // 2. Single-frame source story constraint
  if (!targetStory) {
    const detail = 'Tek çerçeve kontrolü için etkin bir hedef Story seçin.';
    badges.push({
      id: 'single-frame',
      status: 'pending',
      label: 'Tek çerçeve bekleniyor',
      detail,
    });
    blockingReasons.push(detail);
  } else {
    const visibleDocFrames = textFrames
      ? textFrames.filter(
          (frame) =>
            frame.parentStoryId === targetStory.storyId &&
            frame.isVisible &&
            frame.spreadType === 'document-spread',
        )
      : null;
    const frameCount = visibleDocFrames ? visibleDocFrames.length : targetStory.referencedByFrameIds.length;
    const hasPreThreadedLinks = visibleDocFrames
      ? visibleDocFrames.some((frame) => Boolean(frame.previousFrameId || frame.nextFrameId))
      : frameCount > 1;
    const hasGeometry = visibleDocFrames
      ? visibleDocFrames.length === 1 &&
        Boolean(visibleDocFrames[0]?.bounds && visibleDocFrames[0]?.pageId && visibleDocFrames[0]?.spreadId)
      : true;
    const isActiveSafe =
      targetStory.isActive &&
      targetStory.storyContext === 'document-active' &&
      targetStory.editSafety === 'safe-editable';

    if (isActiveSafe && frameCount === 1 && !hasPreThreadedLinks && hasGeometry) {
      badges.push({
        id: 'single-frame',
        status: 'pass',
        label: 'Tek kaynak çerçeve',
        detail: `Story ${targetStory.storyId} tek görünür belge çerçevesine bağlı.`,
      });
    } else {
      const reason = !isActiveSafe
        ? `Story ${targetStory.storyId} etkin ve güvenle düzenlenebilir durumda değil. existing-story-v1 akışını veya başka bir etkin Story seçin.`
        : frameCount !== 1 || hasPreThreadedLinks
        ? `Story ${targetStory.storyId} zaten ${frameCount} çerçeveye yayılıyor (çoklu çerçeveli kaynak öykü desteklenmez). Çoklu çerçeveli öyküler için existing-story-v1 kullanın.`
        : `Story ${targetStory.storyId} için başlangıç çerçeve veya sayfa geometrisi okunamıyor. existing-story-v1 kullanın.`;
      badges.push({
        id: 'single-frame',
        status: 'fail',
        label: 'Tek çerçeve gerekli',
        detail: reason,
      });
      blockingReasons.push(reason);
    }
  }

  // 3. Paragraph-only DOCX constraint
  const primaryArticle = selectedArticles.length === 1 ? selectedArticles[0] : null;
  if (!primaryArticle) {
    badges.push({
      id: 'paragraph-only',
      status: 'pending',
      label: 'Yalnızca paragraf DOCX',
      detail: 'DOCX blok türü kontrolü için tek makale seçin.',
    });
  } else {
    const check = articleHasNonParagraphDocxContent(primaryArticle, lossReport);
    if (!check.blocked) {
      badges.push({
        id: 'paragraph-only',
        status: 'pass',
        label: 'Yalnızca paragraf DOCX',
        detail: 'Tablo, sonnot veya desteklenmeyen blok tespit edilmedi.',
      });
    } else {
      const reason = `${check.reasons.join(' ')} Taşma korumalı profil yalnızca paragraf bloklarını destekler; bu makale için existing-story-v1 kullanın.`;
      badges.push({
        id: 'paragraph-only',
        status: 'fail',
        label: 'Yalnızca paragraf gerekli',
        detail: reason,
      });
      blockingReasons.push(reason);
    }
  }

  return {
    eligible: blockingReasons.length === 0 && badges.every((badge) => badge.status === 'pass'),
    badges,
    blockingReasons,
  };
}
