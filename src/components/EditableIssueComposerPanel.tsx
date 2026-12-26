import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileText,
  Layers,
  Loader2,
  SlidersHorizontal,
} from 'lucide-react';
import type {
  IdmlStoryRecord,
  IdmlStyleRecord,
  IssueCompositionRequest,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { useIssueComposerState } from '../hooks/useIssueComposerState.ts';
import { VirtualizedBlockInspectorDrawer } from './VirtualizedBlockInspectorDrawer.tsx';

export interface ComposerMapping {
  articleId: string;
  sourceBlockId: string;
  storyId: string;
  styleId: string | null;
  characterStyleId?: string | null;
}

export interface EditableIssueComposerPanelProps {
  projectId: string;
  plan: VersionedIssuePlan;
  idmlSources: UploadedFileRecord[];
  sourceIdmlFileId: string;
  onSourceIdmlFileIdChange: (fileId: string) => void;
  articles: StructuredArticle[];
  activeStories: IdmlStoryRecord[];
  styles: IdmlStyleRecord[];
  onCompose: (payload: IssueCompositionRequest) => Promise<void> | void;
  /** Optional legacy prop retained for backwards-compatible test signatures; state is isolated internally. */
  confirmed?: boolean;
  /** Optional legacy prop retained for backwards-compatible test signatures; state is isolated internally. */
  onConfirmationChange?: (confirmed: boolean) => void;
  status?: 'idle' | 'loading' | 'refused' | 'success' | 'error';
  statusMessage?: string;
  structuralDownloadUrl?: string | null;
  qcDownloadUrl?: string | null;
  nativeDownloadUrl?: string | null;
  disabled?: boolean;
}

const selectClass =
  'rounded-md border border-[#D6CEBE] bg-white px-2.5 py-1.5 text-xs text-[#1C1917] focus:border-[#9A3412] focus:outline-none focus:ring-2 focus:ring-[#9A3412]/25 disabled:cursor-not-allowed disabled:opacity-60';

export const EditableIssueComposerPanel: React.NamedExoticComponent<EditableIssueComposerPanelProps> = React.memo((props) => {
  const {
    projectId,
    plan,
    idmlSources,
    sourceIdmlFileId,
    onSourceIdmlFileIdChange,
    articles,
    activeStories,
    styles,
    onCompose,
    status = 'idle',
    statusMessage,
    structuralDownloadUrl,
    qcDownloadUrl,
    nativeDownloadUrl,
    disabled = false,
  } = props;

  const composer = useIssueComposerState({
    projectId,
    plan,
    idmlSources,
    sourceIdmlFileId,
    articles,
    activeStories,
    styles,
    status,
    disabled,
    onCompose,
  });

  const [overrideArticleId, setOverrideArticleId] = useState<string | null>(null);
  const statusIsSuccess = status === 'success';
  const controlsDisabled = composer.busy || disabled;

  const inspectedStoryId = composer.inspectedArticleConfig?.targetStoryId ?? '';
  const inspectedStory = inspectedStoryId ? composer.storiesById.get(inspectedStoryId) : undefined;
  const inspectedStoryLabel = inspectedStory
    ? `${inspectedStory.storyTitle || inspectedStory.storyId} (${inspectedStory.storyId})`
    : 'atanmadı';

  return (
    <section className="space-y-4" aria-labelledby="editable-composer-title">
      {/* Header */}
      <header className="flex flex-col gap-3 border-b border-[#E7E2D8] pb-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <p className="mb-1 text-xs font-semibold uppercase tracking-widest text-[#9A3412]">
            Düzenlenebilir sayı oluşturucu
          </p>
          <h2
            id="editable-composer-title"
            className="font-serif-editorial text-xl font-semibold text-[#1C1917] sm:text-2xl"
          >
            Tek kaynak IDML içinde çoklu makale eşlemesi
          </h2>
          <p className="mt-1 max-w-3xl text-sm text-[#57534E]">
            Özgün IDML ve DOCX dosyaları değişmeden kalır. Her makale ayrı etkin Story&apos;ye atanır; tüm seçimler tek yapısal çıktı olarak doğrulanır.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[#D6CEBE] bg-[#FBF9F5] px-3 py-1 font-medium text-[#57534E]">
            <FileText className="h-3.5 w-3.5 text-[#57534E]" aria-hidden="true" />
            Yaklaşık yapısal IDML · Adobe InDesign renderı değildir
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[#F59E0B]/40 bg-[#FEF3C7] px-3 py-1 font-medium text-[#92400E]">
            <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
            Native InDesign: {nativeDownloadUrl ? 'çıktı mevcut; doğrulanmış render değil' : 'NOT TESTED'}
          </span>
        </div>
      </header>

      {/* Zone 1: Top Horizontal Control Bar (Source & Issue-Wide Role Defaults) */}
      <section
        aria-label="Kaynak seçimi ve sayı geneli varsayılan rol stilleri"
        className="flex flex-col gap-4 rounded-lg border border-[#D6CEBE] bg-[#FBF9F5] p-4 xl:flex-row xl:items-center xl:justify-between"
      >
        {/* Left: IDML Source & Scope Toggle */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-2">
            <label
              className="whitespace-nowrap text-xs font-semibold text-[#57534E]"
              htmlFor="composer-idml"
            >
              Tek kaynak IDML
            </label>
            <select
              id="composer-idml"
              className={`${selectClass} font-mono-tabular`}
              value={sourceIdmlFileId}
              onChange={(event) => onSourceIdmlFileIdChange(event.target.value)}
              disabled={controlsDisabled}
            >
              {idmlSources.map((file) => (
                <option key={file.fileId} value={file.fileId}>
                  {file.originalName} · {file.sha256.slice(0, 12)}
                </option>
              ))}
            </select>
          </div>

          <div className="hidden h-6 w-px bg-[#D6CEBE] sm:block" aria-hidden="true" />

          <div
            role="group"
            aria-label="Oluşturma kapsamı"
            className="inline-flex items-center rounded-md border border-[#D6CEBE] bg-[#F3EFE8] p-0.5"
          >
            <button
              type="button"
              aria-pressed={composer.mode === 'single'}
              disabled={controlsDisabled}
              onClick={() => composer.setMode('single')}
              className={`rounded px-3 py-1 text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412] ${
                composer.mode === 'single'
                  ? 'bg-[#9A3412] text-white'
                  : 'text-[#57534E] hover:text-[#1C1917]'
              }`}
            >
              Tek makale
            </button>
            <button
              type="button"
              aria-pressed={composer.mode === 'issue'}
              disabled={controlsDisabled}
              onClick={() => composer.setMode('issue')}
              className={`rounded px-3 py-1 text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412] ${
                composer.mode === 'issue'
                  ? 'bg-[#9A3412] text-white'
                  : 'text-[#57534E] hover:text-[#1C1917]'
              }`}
            >
              Sayı oluşturma
            </button>
          </div>

          <span className="text-[11px] text-[#57534E]">
            SHA-256:{' '}
            <code className="font-mono-tabular text-[#1C1917]">
              {composer.sourceIdml?.sha256.slice(0, 12) ?? 'seçilmedi'}
            </code>
          </span>
        </div>

        {/* Right: Issue-Wide Default Role Styles */}
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="text-xs font-semibold text-[#57534E]">
            Sayı Geneli Varsayılan Rol Stilleri
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {composer.issueRoles.map((role) => {
              const roleDefault = composer.issueRoleDefaults[role];
              const needsChar = composer.issueRolesNeedingCharStyle.has(role);
              return (
                <div
                  key={role}
                  className="flex flex-wrap items-center gap-1.5 rounded-md border border-[#D6CEBE] bg-white px-2 py-1"
                >
                  <label
                    htmlFor={`issue-default-para-${role}`}
                    className="font-mono-tabular text-[11px] font-medium text-[#57534E]"
                  >
                    {role} →
                  </label>
                  <select
                    id={`issue-default-para-${role}`}
                    aria-label={`${role} varsayılan paragraf stili`}
                    value={roleDefault?.paragraphStyleId ?? ''}
                    onChange={(event) =>
                      composer.setIssueRoleDefault(role, 'paragraphStyleId', event.target.value)
                    }
                    disabled={controlsDisabled}
                    className="rounded border-0 bg-transparent py-0.5 pr-4 font-mono-tabular text-[11px] text-[#1C1917] focus:outline-none focus:ring-2 focus:ring-[#9A3412]/30"
                  >
                    <option value="">Paragraf stili</option>
                    {composer.paragraphStyles.map((style) => (
                      <option key={style.styleId} value={style.styleId}>
                        {style.name}
                      </option>
                    ))}
                  </select>
                  {needsChar && (
                    <select
                      id={`issue-default-char-${role}`}
                      aria-label={`${role} varsayılan karakter stili`}
                      value={roleDefault?.characterStyleId ?? ''}
                      onChange={(event) =>
                        composer.setIssueRoleDefault(role, 'characterStyleId', event.target.value)
                      }
                      disabled={controlsDisabled}
                      className="rounded border-l border-[#E7E2D8] bg-transparent py-0.5 pl-2 pr-4 font-mono-tabular text-[11px] text-[#1C1917] focus:outline-none focus:ring-2 focus:ring-[#9A3412]/30"
                    >
                      <option value="">Karakter stili</option>
                      {composer.characterStyles.map((style) => (
                        <option key={style.styleId} value={style.styleId}>
                          {style.name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              );
            })}
          </div>
          <button
            type="button"
            disabled={controlsDisabled || composer.selectedArticleIds.length === 0 || composer.issueRoles.length === 0}
            onClick={composer.applyDefaultsToSelected}
            className="whitespace-nowrap rounded-md bg-[#9A3412] px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#7C2D12] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412] disabled:cursor-not-allowed disabled:opacity-50"
          >
            Seçili makalelere uygula
          </button>
        </div>
      </section>

      {!composer.activeEditableStories.length && (
        <p className="rounded-md border border-[#F59E0B] bg-[#FFFBEB] p-3 text-sm text-[#92400E]">
          Etkin, güvenle düzenlenebilir Story bulunamadı.
        </p>
      )}

      {/* Zone 2: Main Two-Zone Workspace (Matrix + Footer on left, Virtualized Drawer on right) */}
      <div className="flex flex-col items-start gap-4 lg:flex-row">
        {/* Left/Center Zone: Sayı Eşleme Matrisi + Proposal Confirmation Footer */}
        <div
          className={`flex w-full min-w-0 flex-col gap-4 ${
            composer.inspectedArticleMeta ? 'lg:w-[64%]' : 'lg:w-full'
          }`}
        >
          {/* Issue Mapping Matrix */}
          <div className="overflow-hidden rounded-lg border border-[#D6CEBE] bg-white">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E7E2D8] bg-[#FBF9F5] px-4 py-3">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-[#1C1917]">Sayı Eşleme Matrisi</h3>
                <span className="rounded border border-[#D6CEBE] bg-white px-2 py-0.5 font-mono-tabular text-[11px] text-[#57534E]">
                  {composer.plannedArticles.length} makale
                </span>
              </div>
              <span className="text-xs text-[#57534E]">
                Toplam {composer.totalBlocks} blok · {composer.totalBlockedBlocks} engelli blok
              </span>
            </div>

            {composer.plannedArticles.length === 0 ? (
              <p className="p-5 text-sm text-[#57534E]">Sayı planında gerçek makale yok.</p>
            ) : (
              <div className="divide-y divide-[#E7E2D8]" role="list" aria-label="Sayı eşleme matrisi satırları">
                {composer.plannedArticles.map((article) => {
                  const meta = composer.articleMetadataById.get(article.articleId)!;
                  const isSelected = composer.selectedArticleIdSet.has(article.articleId);
                  const config = composer.articleConfigs[article.articleId] ?? {
                    targetStoryId: '',
                    roleStyles: {},
                  };
                  const readiness = composer.readinessById.get(article.articleId);
                  const isInspected = composer.inspectedArticleId === article.articleId;
                  const isOverrideOpen = overrideArticleId === article.articleId;

                  const availableStoriesForRow = composer.activeEditableStories.filter((story) => {
                    const owner = composer.claimedStoryOwnerByStoryId.get(story.storyId);
                    return !owner || owner === article.articleId;
                  });

                  let badgeClass =
                    'border-[#D6CEBE] bg-[#F3EFE8] text-[#57534E]';
                  let badgeLabel = 'Seçilmedi';
                  if (isSelected) {
                    if (readiness?.lossReportUnsupported) {
                      badgeClass = 'border-[#F59E0B]/40 bg-[#FEF3C7] text-[#92400E]';
                      badgeLabel = 'Desteklenmeyen DOCX yapısı';
                    } else if (meta.blockedCount > 0) {
                      badgeClass = 'border-[#F59E0B]/40 bg-[#FEF3C7] text-[#92400E]';
                      badgeLabel = `${meta.blockedCount} engelli`;
                    } else if (meta.ambiguousEmphasisGroups.length > 0) {
                      badgeClass = 'border-[#F59E0B]/40 bg-[#FEF3C7] text-[#92400E]';
                      badgeLabel = 'Karışık vurgu';
                    } else if (readiness?.ready) {
                      badgeClass = 'border-[#15803D]/25 bg-[#DCFCE7] text-[#166534]';
                      badgeLabel = 'Hazır';
                    } else if (readiness && !readiness.missingStory && readiness.missingRoles.length === 0 && !readiness.compiledEntry) {
                      badgeClass = 'border-[#D6CEBE] bg-[#F3EFE8] text-[#57534E]';
                      badgeLabel = 'Kayıp raporu bekleniyor';
                    } else {
                      badgeClass = 'border-[#9A3412]/30 bg-[#FFF7ED] text-[#9A3412]';
                      badgeLabel = readiness?.missingStory ? 'Story gerekli' : 'Stil eksik';
                    }
                  }

                  return (
                    <div
                      key={article.articleId}
                      role="listitem"
                      data-testid={`matrix-row-${article.articleId}`}
                      className={`transition-colors ${
                        isInspected
                          ? 'border-l-4 border-l-[#9A3412] bg-[#FFF7ED]/60'
                          : 'hover:bg-[#FBF9F5]/80'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 xl:flex-nowrap">
                        {/* Selection & Article Info */}
                        <div className="flex min-w-[210px] flex-1 items-start gap-3">
                          <input
                            type="checkbox"
                            aria-label={`${article.title} makalesini seç`}
                            checked={isSelected}
                            disabled={controlsDisabled}
                            onChange={(event) =>
                              composer.toggleArticle(article.articleId, event.target.checked)
                            }
                            className="mt-1 h-4 w-4 shrink-0 rounded border-[#D6CEBE] accent-[#9A3412]"
                          />
                          <div className="min-w-0">
                            <p className="text-sm font-semibold text-[#1C1917] [overflow-wrap:anywhere]">
                              {article.title}
                            </p>
                            <p className="text-xs text-[#57534E]">
                              {meta.sortedBlocks.length} blok ·{' '}
                              <span className="font-mono-tabular">{article.sourceFileName}</span>
                            </p>
                          </div>
                        </div>

                        {/* Story Selector, Role Chips, Readiness, Inspect */}
                        <div className="flex flex-wrap items-center gap-2">
                          <select
                            id={`matrix-story-${article.articleId}`}
                            aria-label={`${article.title} etkin Story`}
                            value={config.targetStoryId}
                            disabled={controlsDisabled || !isSelected}
                            onChange={(event) =>
                              composer.setArticleStory(article.articleId, event.target.value)
                            }
                            className={`${selectClass} max-w-[200px] font-mono-tabular`}
                          >
                            <option value="">Story seçin</option>
                            {availableStoriesForRow.map((story) => (
                              <option key={story.storyId} value={story.storyId}>
                                {story.storyTitle || story.storyId} · {story.storyId}
                              </option>
                            ))}
                          </select>

                          <div className="hidden items-center gap-1 sm:flex">
                            {meta.roles.map((role) => {
                              const assigned = config.roleStyles[role];
                              const hasStyle = Boolean(assigned?.paragraphStyleId);
                              return (
                                <span
                                  key={role}
                                  title={
                                    hasStyle
                                      ? `${role}: ${composer.stylesById.get(assigned!.paragraphStyleId)?.name ?? assigned!.paragraphStyleId}`
                                      : `${role}: atanmadı`
                                  }
                                  className={`rounded px-1.5 py-0.5 font-mono-tabular text-[11px] ${
                                    hasStyle
                                      ? 'bg-[#EBE6DF] text-[#1C1917]'
                                      : 'border border-dashed border-[#D6CEBE] bg-white text-[#625C56]'
                                  }`}
                                >
                                  {role}
                                </span>
                              );
                            })}
                          </div>

                          <button
                            type="button"
                            disabled={controlsDisabled || !isSelected}
                            aria-expanded={isOverrideOpen}
                            aria-controls={`role-overrides-${article.articleId}`}
                            aria-label={`Roller — ${article.title}`}
                            onClick={() =>
                              setOverrideArticleId((prev) =>
                                prev === article.articleId ? null : article.articleId,
                              )
                            }
                            className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412] disabled:cursor-not-allowed disabled:opacity-50 ${
                              isOverrideOpen
                                ? 'border-[#9A3412] bg-[#FFF7ED] text-[#9A3412]'
                                : 'border-[#D6CEBE] bg-white text-[#57534E] hover:bg-[#F3EFE8] hover:text-[#1C1917]'
                            }`}
                          >
                            <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Roller</span>
                          </button>

                          <span
                            className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold ${badgeClass}`}
                          >
                            {badgeLabel}
                          </span>

                          <button
                            type="button"
                            aria-expanded={isInspected}
                            aria-controls="composer-block-inspector-drawer"
                            aria-label={`Blokları incele — ${article.title}`}
                            onClick={() =>
                              composer.setInspectedArticleId(
                                isInspected ? null : article.articleId,
                              )
                            }
                            className={`rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412] ${
                              isInspected
                                ? 'border-[#9A3412] bg-[#9A3412] text-white'
                                : 'border-[#D6CEBE] bg-white text-[#1C1917] hover:bg-[#F3EFE8]'
                            }`}
                          >
                            Blokları incele
                          </button>
                        </div>
                      </div>

                      {/* Inline Per-Article Role Style Override Panel */}
                      {isOverrideOpen && isSelected && (
                        <div
                          id={`role-overrides-${article.articleId}`}
                          role="region"
                          aria-label={`${article.title} makalesi için rol stili geçersiz kılma`}
                          className="border-t border-[#E7E2D8] bg-[#FBF9F5] px-4 py-3"
                        >
                          <p className="mb-2 text-xs font-semibold text-[#57534E]">
                            Makale özelinde rol stili geçersiz kılma ({article.title})
                          </p>
                          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                            {meta.roles.map((role) => {
                              const assigned = config.roleStyles[role];
                              const needsChar = meta.rolesNeedingCharStyle.has(role);
                              const roleGroups = meta.styleGroups.filter((group) => group.role === role);
                              const ambiguousGroup = roleGroups.find((group) => group.hasAmbiguousDirectEmphasis);
                              const mixedGroup = roleGroups.find(
                                (group) => group.mixedCharacterStyleBlocks && !group.hasAmbiguousDirectEmphasis,
                              );
                              return (
                                <div
                                  key={role}
                                  className="flex flex-col gap-1.5 rounded border border-[#E7E2D8] bg-white p-2.5"
                                >
                                  <span className="font-mono-tabular text-xs font-semibold text-[#1C1917]">
                                    {role}
                                  </span>
                                  <label
                                    htmlFor={`override-para-${article.articleId}-${role}`}
                                    className="text-[11px] font-medium text-[#57534E]"
                                  >
                                    Paragraf stili
                                  </label>
                                  <select
                                    id={`override-para-${article.articleId}-${role}`}
                                    value={assigned?.paragraphStyleId ?? ''}
                                    disabled={controlsDisabled}
                                    onChange={(event) =>
                                      composer.setArticleRoleStyle(
                                        article.articleId,
                                        role,
                                        'paragraphStyleId',
                                        event.target.value,
                                      )
                                    }
                                    className={selectClass}
                                  >
                                    <option value="">Stil seçilmedi</option>
                                    {composer.paragraphStyles.map((style) => (
                                      <option key={style.styleId} value={style.styleId}>
                                        {style.name}
                                      </option>
                                    ))}
                                  </select>
                                  {needsChar && !ambiguousGroup && (
                                    <>
                                      <label
                                        htmlFor={`override-char-${article.articleId}-${role}`}
                                        className="text-[11px] font-medium text-[#57534E]"
                                      >
                                        {mixedGroup
                                          ? `Karakter stili (yalnızca vurgulu ${mixedGroup.characterStyleBlockCount}/${mixedGroup.blockCount} blok)`
                                          : 'Karakter stili'}
                                      </label>
                                      <select
                                        id={`override-char-${article.articleId}-${role}`}
                                        value={assigned?.characterStyleId ?? ''}
                                        disabled={controlsDisabled}
                                        onChange={(event) =>
                                          composer.setArticleRoleStyle(
                                            article.articleId,
                                            role,
                                            'characterStyleId',
                                            event.target.value,
                                          )
                                        }
                                        className={selectClass}
                                      >
                                        <option value="">Stil seçilmedi</option>
                                        {composer.characterStyles.map((style) => (
                                          <option key={style.styleId} value={style.styleId}>
                                            {style.name}
                                          </option>
                                        ))}
                                      </select>
                                    </>
                                  )}
                                  {ambiguousGroup && (
                                    <p className="text-[11px] font-medium text-[#9A3412]">
                                      Aynı rol ve kaynak stilinde birden fazla farklı doğrudan vurgu (
                                      {ambiguousGroup.distinctEmphasisKeys.join(', ')}) tek karakter stiline eşlenemez. Oluşturma reddedilir.
                                    </p>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Persistent Proposal Summary & Confirmation Footer */}
          <section
            aria-label="Teklif özeti ve onay"
            className="space-y-3 rounded-lg border border-[#D6CEBE] bg-[#FBF9F5] p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#57534E]">
              <span>
                {composer.mode === 'single'
                  ? 'Tek makale taslağı'
                  : 'Sayı düzeyinde çoklu makale taslağı'}{' '}
                · plan sürümü <strong className="text-[#1C1917]">v{plan.version}</strong> ·{' '}
                <strong className="text-[#1C1917]">{composer.readinessList.length}</strong> seçili makale
              </span>
              {composer.proposalDigest && composer.confirmed && (
                <span
                  data-testid="composer-proposal-digest"
                  className="rounded border border-[#D6CEBE] bg-white px-2.5 py-1 font-mono-tabular text-xs text-[#1C1917]"
                  title={composer.proposalDigest}
                >
                  SHA-256: {composer.proposalDigest.slice(0, 8)}…{composer.proposalDigest.slice(-8)}
                </span>
              )}
            </div>

            {composer.readinessList.length > 0 && (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {composer.readinessList.map((item) => {
                  const story = item.targetStoryId
                    ? composer.storiesById.get(item.targetStoryId)
                    : undefined;
                  const meta = composer.articleMetadataById.get(item.article.articleId);
                  const lossReport = item.compiledEntry?.lossReport;
                  const lossDigest = item.compiledEntry?.lossReportDigest;
                  return (
                    <div
                      key={item.article.articleId}
                      className="space-y-2 rounded border border-[#E7E2D8] bg-white px-3 py-2.5 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-semibold text-[#1C1917]">
                          {item.article.title}
                        </span>
                        <span
                          className={`shrink-0 font-semibold ${
                            item.ready ? 'text-[#166534]' : 'text-[#9A3412]'
                          }`}
                        >
                          {item.ready
                            ? 'Hazır'
                            : item.lossReportUnsupported
                              ? 'Desteklenmeyen DOCX yapısı'
                              : !item.compiledEntry
                                ? 'Kayıp raporu bekleniyor'
                                : 'Eksik'}
                        </span>
                      </div>
                      <p className="truncate text-[11px] text-[#57534E]">
                        Story:{' '}
                        <code className="font-mono-tabular">
                          {story?.storyTitle || story?.storyId || 'seçilmedi'}
                        </code>{' '}
                        · DOCX:{' '}
                        <code className="font-mono-tabular">
                          {item.article.sourceSha256.slice(0, 8)}
                        </code>{' '}
                        · {item.sortedBlocks.length} blok
                      </p>

                      {meta && meta.mixedEmphasisGroups.length > 0 && (
                        <div className="space-y-1 rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2 text-[11px] text-[#57534E]">
                          {meta.mixedEmphasisGroups.map((group) => {
                            const plainCount = group.blockCount - group.characterStyleBlockCount;
                            const assigned = item.roleStyles[group.role];
                            const paragraphStyle = assigned?.paragraphStyleId
                              ? composer.stylesById.get(assigned.paragraphStyleId)
                              : undefined;
                            const characterStyle = assigned?.characterStyleId
                              ? composer.stylesById.get(assigned.characterStyleId)
                              : undefined;
                            return (
                              <p key={group.groupKey}>
                                <span className="font-mono-tabular font-semibold text-[#1C1917]">
                                  {group.role}
                                </span>
                                : {paragraphStyle?.name ?? 'atanmadı'} (düz {plainCount} · vurgulu{' '}
                                {group.characterStyleBlockCount}: + {characterStyle?.name ?? 'atanmadı'}) —
                                karakter stili yalnızca vurgulu {group.characterStyleBlockCount}/{group.blockCount} blok
                                için uygulanır.
                              </p>
                            );
                          })}
                        </div>
                      )}

                      {meta && meta.ambiguousEmphasisGroups.length > 0 && (
                        <div className="space-y-1 rounded border border-[#F59E0B] bg-[#FFFBEB] p-2 text-[11px] text-[#9A3412]">
                          {meta.ambiguousEmphasisGroups.map((group) => (
                            <p key={group.groupKey} className="font-medium">
                              <span className="font-mono-tabular font-semibold">{group.role}</span> · desteklenmeyen
                              karışık vurgu ({group.distinctEmphasisKeys.join(', ')}): Aynı rol ve kaynak stilinde
                              birden fazla farklı doğrudan vurgu ({group.distinctEmphasisKeys.join(', ')}) tek karakter
                              stiline eşlenemez. Oluşturma reddedilir.
                            </p>
                          ))}
                        </div>
                      )}

                      <div
                        className={`rounded border p-2 text-[11px] ${
                          item.lossReportUnsupported || item.compiledError
                            ? 'border-[#F59E0B] bg-[#FFFBEB]'
                            : 'border-[#E7E2D8] bg-[#FBF9F5]'
                        }`}
                        aria-label={`${item.article.title} kayıp muhasebesi raporu`}
                      >
                        <p className="font-semibold text-[#1C1917]">Kayıp muhasebesi raporu</p>
                        {item.compiledError ? (
                          <p className="mt-1 text-[#9A3412]">Kayıp raporu yüklenemedi: {item.compiledError}</p>
                        ) : !lossReport || !lossDigest ? (
                          <p className="mt-1 text-[#57534E]">Derlenmiş kayıp muhasebesi raporu yükleniyor…</p>
                        ) : (
                          <>
                            <p className="mt-1 text-[#57534E]">
                              Genel durum:{' '}
                              <strong className="font-mono-tabular text-[#1C1917]">
                                {lossReport.overallDisposition}
                              </strong>
                              {' · '}Bloklar: {lossReport.summary.supportedBlocks}/
                              {lossReport.summary.totalSourceBlocks} desteklenen
                              {lossReport.summary.reviewRequiredBlocks > 0
                                ? `, ${lossReport.summary.reviewRequiredBlocks} inceleme gerekli`
                                : ''}
                              {lossReport.summary.unsupportedBlocks > 0
                                ? `, ${lossReport.summary.unsupportedBlocks} desteklenmeyen`
                                : ''}
                              {' · '}Karakterler: {lossReport.summary.preservedCharacters}/
                              {lossReport.summary.totalCharacters} korunan
                            </p>
                            <p className="mt-1 text-[#57534E]">
                              Yapılar: tablo {lossReport.summary.tableCount} · dipnot{' '}
                              {lossReport.summary.footnoteCount} · sonnot {lossReport.summary.endnoteCount} ·
                              medya {lossReport.summary.mediaAssetCount} · alan{' '}
                              {lossReport.summary.fieldReferenceCount}
                            </p>
                            <p className="mt-1 break-all text-[#57534E]">
                              Kayıp raporu SHA-256:{' '}
                              <code className="font-mono-tabular text-[#1C1917]">{lossDigest}</code>
                            </p>
                            {lossReport.findings.length === 0 ? (
                              <p className="mt-1 text-[#15803D]">Kayıp veya inceleme bulgusu yok (0 bulgu).</p>
                            ) : (
                              <ul className="mt-1.5 space-y-1 border-t border-[#E7E2D8] pt-1.5">
                                {lossReport.findings.map((finding, findingIndex) => (
                                  <li
                                    key={`${finding.sourcePath}:${finding.blockId ?? 'doc'}:${finding.construct}:${findingIndex}`}
                                    className="text-[#57534E]"
                                  >
                                    <span className="font-mono-tabular font-semibold text-[#9A3412]">
                                      [{finding.disposition}]
                                    </span>{' '}
                                    <code className="font-mono-tabular text-[#1C1917]">{finding.construct}</code>
                                    {finding.blockId ? ` (${finding.blockId})` : ''}: {finding.reason}
                                    {finding.evidenceText ? ` — "${finding.evidenceText}"` : ''}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {!composer.modeCountValid && (
              <p className="text-xs font-medium text-[#9A3412]">
                {composer.mode === 'issue'
                  ? 'Sayı oluşturmak için en az iki makale seçin.'
                  : 'Tek makale modunda bir makale seçin.'}
              </p>
            )}
            {!composer.allTargetsDistinct && composer.readinessList.length > 1 && (
              <p className="text-xs font-medium text-[#9A3412]">
                Her makaleye farklı etkin Story atanmalıdır.
              </p>
            )}

            <div className="flex flex-col gap-3 border-t border-[#E7E2D8] pt-3 sm:flex-row sm:items-center sm:justify-between">
              <label className="flex cursor-pointer items-start gap-2.5 text-sm text-[#1C1917]">
                <input
                  id="composer-confirm-checkbox"
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 shrink-0 accent-[#9A3412] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
                  checked={composer.confirmed}
                  onChange={(event) => void composer.handleConfirm(event.target.checked)}
                  disabled={
                    !composer.allReady ||
                    !composer.modeCountValid ||
                    !composer.sourceIdml ||
                    controlsDisabled ||
                    composer.digestPending
                  }
                />
                <span>
                  {composer.digestPending
                    ? 'Teklif özeti hazırlanıyor…'
                    : 'Yukarıdaki tüm kaynakları, kayıp muhasebesi raporlarını ve SHA-256 özetlerini, sıralı blokları, Story ve stil eşlemelerini inceledim; tam teklifi onaylıyorum.'}
                </span>
              </label>

              <button
                type="button"
                onClick={() => void composer.submitProposal()}
                disabled={!composer.canCompose}
                className="inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md bg-[#9A3412] px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-[#7C2D12] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {composer.busy ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Layers className="h-4 w-4" aria-hidden="true" />
                )}
                {composer.busy
                  ? 'Tek yapısal çıktı hazırlanıyor…'
                  : composer.mode === 'single'
                    ? 'Tek makale taslağı oluştur'
                    : 'Tek sayı çıktısı oluştur'}
              </button>
            </div>

            <div
              role="status"
              aria-live="polite"
              aria-busy={composer.busy}
              className="min-h-5 text-sm [overflow-wrap:anywhere]"
            >
              {status === 'loading' && (
                <span className="text-[#57534E]">Tek işlem ve tek yapısal çıktı hazırlanıyor.</span>
              )}
              {status === 'refused' && (
                <span className="flex gap-2 text-[#9A3412]">
                  <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  İşlem reddedildi{statusMessage ? `: ${statusMessage}` : '.'}
                </span>
              )}
              {status === 'error' && (
                <span className="flex gap-2 text-[#9A3412]">
                  <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  Oluşturma başarısız{statusMessage ? `: ${statusMessage}` : '.'}
                </span>
              )}
              {statusIsSuccess && (
                <span className="flex gap-2 text-[#166534]">
                  <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                  {composer.mode === 'single'
                    ? 'Tek makale yapısal taslağı'
                    : 'Sayı düzeyinde yapısal taslak'}{' '}
                  ve QC tamamlandı{statusMessage ? `: ${statusMessage}` : '.'} Native InDesign durumu: doğrulanmadı.
                </span>
              )}
            </div>

            {statusIsSuccess && (structuralDownloadUrl || qcDownloadUrl || nativeDownloadUrl) && (
              <div className="flex flex-wrap items-center gap-2">
                {structuralDownloadUrl && (
                  <a
                    className="inline-flex items-center gap-2 rounded-md border border-[#D6CEBE] bg-white px-3 py-1.5 text-xs font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
                    href={structuralDownloadUrl}
                    download
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    Tek IDML çıktısını indir
                  </a>
                )}
                {qcDownloadUrl && (
                  <a
                    className="inline-flex items-center gap-2 rounded-md border border-[#D6CEBE] bg-white px-3 py-1.5 text-xs font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
                    href={qcDownloadUrl}
                    download
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    Tek QC raporunu indir
                  </a>
                )}
                {nativeDownloadUrl && (
                  <a
                    className="inline-flex items-center gap-2 rounded-md border border-[#D6CEBE] bg-white px-3 py-1.5 text-xs font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
                    href={nativeDownloadUrl}
                    download
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    Native çıktı indir
                  </a>
                )}
              </div>
            )}

            {statusIsSuccess && !nativeDownloadUrl && (
              <p className="text-xs text-[#57534E]">
                Native InDesign renderı: NOT TESTED. İndirilebilir dosya yaklaşık yapısal IDML taslağıdır.
              </p>
            )}
          </section>
        </div>

        {/* Right Slide-Over Panel: Virtualized Block Inspector Drawer */}
        {composer.inspectedArticleMeta && (
          <VirtualizedBlockInspectorDrawer
            articleMeta={composer.inspectedArticleMeta}
            roleStyles={composer.inspectedArticleConfig?.roleStyles ?? {}}
            stylesById={composer.stylesById}
            targetStoryLabel={inspectedStoryLabel}
            onClose={() => composer.setInspectedArticleId(null)}
          />
        )}
      </div>
    </section>
  );
});
EditableIssueComposerPanel.displayName = 'EditableIssueComposerPanel';
