import type {
  IdmlInspectionReport,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import type { DesignerWorkspaceSelection } from './DesignerContextSummary.tsx';

export function resolveFindingWorkspaceSelection(report: IdmlInspectionReport, targetId?: string): DesignerWorkspaceSelection | null {
  if (!targetId) return null;
  const frame = report.textFrames.find((candidate) => candidate.frameId === targetId)
    ?? report.imageFrames.find((candidate) => candidate.frameId === targetId);
  if (frame) {
    if (!report.spreads.some((candidate) => candidate.spreadId === frame.spreadId)) return null;
    const story = report.stories.find((candidate) => candidate.storyId === ('parentStoryId' in frame ? frame.parentStoryId : undefined));
    return {
      fileId: report.fileId, spreadId: frame.spreadId, frameId: frame.frameId,
      ...(story?.isActive && story.storyContext === 'document-active' && story.editSafety === 'safe-editable' ? { storyId: story.storyId } : {}),
    };
  }
  const story = report.stories.find((candidate) => candidate.storyId === targetId);
  if (story) {
    const storyFrame = story.referencedByFrameIds.map((frameId) => report.textFrames.find((candidate) => candidate.frameId === frameId)).find(Boolean);
    if (storyFrame && report.spreads.some((candidate) => candidate.spreadId === storyFrame.spreadId)) return { fileId: report.fileId, spreadId: storyFrame.spreadId, frameId: storyFrame.frameId, ...(story.isActive && story.storyContext === 'document-active' && story.editSafety === 'safe-editable' ? { storyId: story.storyId } : {}) };
    const storySpreadId = [...story.referencedOnSpreadIds, ...story.referencedOnMasterSpreadIds].find((spreadId) => report.spreads.some((candidate) => candidate.spreadId === spreadId));
    if (!storySpreadId) return null;
    return { fileId: report.fileId, spreadId: storySpreadId, ...(story.isActive && story.storyContext === 'document-active' && story.editSafety === 'safe-editable' ? { storyId: story.storyId } : {}) };
  }
  const spread = report.spreads.find((candidate) => candidate.spreadId === targetId || candidate.pages.some((page) => page.pageId === targetId));
  return spread ? { fileId: report.fileId, spreadId: spread.spreadId } : null;
}

export interface DocxAccountabilitySummary {
  articleCount: number;
  totalSourceBlocks: number;
  preservedBlocks: number;
  reviewRequiredBlocks: number;
  unsupportedBlocks: number;
  unlinkedFootnotesCount: number;
  warningsCount: number;
  inconsistentArticlesCount: number;
  hasIssues: boolean;
  status: 'empty' | 'complete' | 'review-required';
  label: string;
  detail: string;
  toneClass: string;
}

export const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

export function summarizeDocxAccountability(
  articles: readonly StructuredArticle[],
): DocxAccountabilitySummary {
  if (articles.length === 0) {
    return {
      articleCount: 0,
      totalSourceBlocks: 0,
      preservedBlocks: 0,
      reviewRequiredBlocks: 0,
      unsupportedBlocks: 0,
      unlinkedFootnotesCount: 0,
      warningsCount: 0,
      inconsistentArticlesCount: 0,
      hasIssues: false,
      status: 'empty',
      label: 'Henüz DOCX yazması yok',
      detail: '',
      toneClass: 'text-[#625C56]',
    };
  }

  let totalSourceBlocks = 0;
  let preservedBlocks = 0;
  let reviewRequiredBlocks = 0;
  let unsupportedBlocks = 0;
  let unlinkedFootnotesCount = 0;
  let unlinkedEndnotesCount = 0;
  let warningsCount = 0;
  let inconsistentArticlesCount = 0;

  for (const article of articles) {
    const la = article?.lossAccounting as Partial<StructuredArticle['lossAccounting']> | undefined;
    const hasValidTotals =
      Boolean(la) &&
      isNonNegativeInt(la?.totalSourceBlocks) &&
      isNonNegativeInt(la?.preservedBlocks) &&
      isNonNegativeInt(la?.reviewRequiredBlocks) &&
      isNonNegativeInt(la?.unsupportedBlocks) &&
      (la?.unlinkedFootnotesCount === undefined || isNonNegativeInt(la.unlinkedFootnotesCount)) &&
      (la?.unlinkedEndnotesCount === undefined || isNonNegativeInt(la.unlinkedEndnotesCount)) &&
      Array.isArray(la?.warnings);

    if (isNonNegativeInt(la?.totalSourceBlocks)) totalSourceBlocks += la.totalSourceBlocks;
    if (isNonNegativeInt(la?.preservedBlocks)) preservedBlocks += la.preservedBlocks;
    if (isNonNegativeInt(la?.reviewRequiredBlocks)) reviewRequiredBlocks += la.reviewRequiredBlocks;
    if (isNonNegativeInt(la?.unsupportedBlocks)) unsupportedBlocks += la.unsupportedBlocks;
    if (isNonNegativeInt(la?.unlinkedFootnotesCount)) unlinkedFootnotesCount += la.unlinkedFootnotesCount;
    if (isNonNegativeInt(la?.unlinkedEndnotesCount)) unlinkedEndnotesCount += la.unlinkedEndnotesCount;
    if (Array.isArray(la?.warnings)) warningsCount += la.warnings.length;

    if (!hasValidTotals) {
      inconsistentArticlesCount += 1;
      continue;
    }

    const accountedBlocks =
      la!.preservedBlocks! + la!.reviewRequiredBlocks! + la!.unsupportedBlocks!;
    if (la!.totalSourceBlocks! === 0 || accountedBlocks !== la!.totalSourceBlocks!) {
      inconsistentArticlesCount += 1;
    }
  }

  const issueParts: string[] = [];
  if (unsupportedBlocks > 0) issueParts.push(`${unsupportedBlocks} desteklenmeyen blok`);
  if (reviewRequiredBlocks > 0) issueParts.push(`${reviewRequiredBlocks} inceleme gereken blok`);
  if (unlinkedFootnotesCount > 0) issueParts.push(`${unlinkedFootnotesCount} eşleşmemiş dipnot`);
  if (unlinkedEndnotesCount > 0) issueParts.push(`${unlinkedEndnotesCount} eşleşmemiş sonnot`);
  if (warningsCount > 0) issueParts.push(`${warningsCount} uyarı`);
  if (inconsistentArticlesCount > 0) {
    issueParts.push(`${inconsistentArticlesCount} makalede tutarsız blok muhasebesi`);
  }

  if (issueParts.length > 0 || totalSourceBlocks === 0 || preservedBlocks !== totalSourceBlocks) {
    return {
      articleCount: articles.length,
      totalSourceBlocks,
      preservedBlocks,
      reviewRequiredBlocks,
      unsupportedBlocks,
      unlinkedFootnotesCount,
      warningsCount,
      inconsistentArticlesCount,
      hasIssues: true,
      status: 'review-required',
      label: 'İnceleme Gerekli',
      detail: issueParts.length > 0 ? issueParts.join(' · ') : 'Blok muhasebesi doğrulanamadı',
      toneClass: 'text-[#B45309]',
    };
  }

  return {
    articleCount: articles.length,
    totalSourceBlocks,
    preservedBlocks,
    reviewRequiredBlocks: 0,
    unsupportedBlocks: 0,
    unlinkedFootnotesCount: 0,
    warningsCount: 0,
    inconsistentArticlesCount: 0,
    hasIssues: false,
    status: 'complete',
    label: '%100 (Sessiz silme yok)',
    detail: '',
    toneClass: 'text-[#137A3B]',
  };
}

export interface RenderStatusPresentation {
  panelState: string;
  statusClassName: string;
  badgeLabel: string;
  isVisuallyVerified: boolean;
  isNativeAppVerified: boolean;
  notice: string | null;
}

export function getRenderStatusPresentation(
  status: string,
  jobState?: string,
): RenderStatusPresentation {
  if (status === 'visually-verified') {
    return {
      panelState: jobState ?? 'succeeded',
      statusClassName: 'text-[#137A3B] font-semibold',
      badgeLabel: status,
      isVisuallyVerified: true,
      isNativeAppVerified: false,
      notice: null,
    };
  }
  if (status === 'native-app-verified') {
    return {
      panelState: jobState ?? 'succeeded',
      statusClassName: 'text-[#137A3B] font-semibold',
      badgeLabel: status,
      isVisuallyVerified: false,
      isNativeAppVerified: true,
      notice: null,
    };
  }
  if (status === 'structurally-validated') {
    return {
      panelState: jobState && jobState !== 'succeeded' ? jobState : 'structurally-validated',
      statusClassName: 'text-[#B45309] font-semibold',
      badgeLabel: `${status} (Yerel InDesign doğrulaması yapılmadı)`,
      isVisuallyVerified: false,
      isNativeAppVerified: false,
      notice: 'Yapısal ön doğrulama tamamlandı; yerel Adobe InDesign doğrulaması henüz yapılmadı.',
    };
  }
  if (status === 'failed') {
    return {
      panelState: jobState ?? 'failed',
      statusClassName: 'text-[#DC2626] font-semibold',
      badgeLabel: status,
      isVisuallyVerified: false,
      isNativeAppVerified: false,
      notice: null,
    };
  }
  return {
    panelState: jobState ?? status,
    statusClassName: 'text-[#B45309] font-semibold',
    badgeLabel: status,
    isVisuallyVerified: false,
    isNativeAppVerified: false,
    notice: null,
  };
}

export function formatReviewBadge(status: string): { label: string; className: string } {
  if (status === 'approved' || status === 'verified') {
    return {
      label: 'Onaylandı',
      className: 'bg-[#E6F4F1] text-[#004F51] border border-[#99D5CF]',
    };
  }
  if (status === 'rejected') {
    return {
      label: 'Reddedildi',
      className: 'bg-[#FEE2E2] text-[#991B1B] border border-[#FCA5A5]',
    };
  }
  if (status === 'sample-only' || status === 'sample') {
    return {
      label: 'Örnek Veri',
      className: 'bg-[#F5EFE6] text-[#57534E] border border-[#E7E2D8]',
    };
  }
  return {
    label: 'İnceleme Bekliyor',
    className: 'bg-[#FFEDD5] text-[#9A3412] border border-[#FDBA74]',
  };
}

export function formatDriftClassification(
  classification: 'identical' | 'compatible-evolution' | 'breaking-redesign',
): string {
  if (classification === 'identical') return 'Özdeş Dönem';
  if (classification === 'compatible-evolution') return 'Uyumlu Evrim';
  return 'Kırıcı Yeniden Tasarım';
}

