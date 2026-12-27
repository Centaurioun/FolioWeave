import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Layers,
  Loader2,
  Search,
  ShieldCheck,
} from 'lucide-react';
import type { CompiledManuscriptResponse } from '../lib/api.ts';
import type {
  IdmlStoryRecord,
  IdmlStyleRecord,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  type ArticleReadinessItem,
  blockNeedsCharacterStyle,
  type ComposerBlockStatusFilter,
  type ComposerPageSize,
  filterComposerBlocks,
  isRoleAmbiguityCoveredByEmphasisMappings,
  paginateItems,
  type PaginationSlice,
  resolveBlockEffectiveCharacterStyleId,
} from '../lib/issue-composer.ts';
import { ComposerEffectiveEmphasisSummary } from './ComposerEmphasisControls.tsx';

export interface EnrichedArticleReadinessItem extends ArticleReadinessItem {
  compiledEntry: CompiledManuscriptResponse | undefined;
  compiledError: string | undefined;
  lossReportUnsupported: boolean;
}

export interface ComposerReviewColumnProps {
  panelClass: string;
  compactInputClass: string;
  mode: 'single' | 'issue';
  plan: VersionedIssuePlan;
  sourceIdml: UploadedFileRecord | undefined;
  selectedArticlesCount: number;
  totalSelectedBlocks: number;
  articleReadiness: EnrichedArticleReadinessItem[];
  reviewArticleSlice: PaginationSlice<EnrichedArticleReadinessItem>;
  storiesById: ReadonlyMap<string, IdmlStoryRecord>;
  stylesById: ReadonlyMap<string, IdmlStyleRecord>;
  reviewSearch: string;
  onReviewSearchChange: (value: string) => void;
  reviewRoleFilter: string;
  onReviewRoleFilterChange: (value: string) => void;
  allReviewRoles: string[];
  reviewStatusFilter: ComposerBlockStatusFilter;
  onReviewStatusFilterChange: (value: ComposerBlockStatusFilter) => void;
  reviewPageSize: ComposerPageSize;
  onReviewPageSizeChange: (value: ComposerPageSize) => void;
  expandedReviewArticles: Record<string, boolean>;
  onToggleExpandArticle: (articleId: string) => void;
  reviewBlockPages: Record<string, number>;
  onSetReviewBlockPage: (articleId: string, page: number) => void;
  onSetReviewArticlePage: (updater: (page: number) => number) => void;
  allTargetsDistinct: boolean;
  allReady: boolean;
  modeCountValid: boolean;
  confirmed: boolean;
  digestPending: boolean;
  proposalDigest: string;
  canCompose: boolean;
  busy: boolean;
  disabled: boolean;
  status: 'idle' | 'loading' | 'refused' | 'success' | 'error';
  statusMessage?: string;
  structuralDownloadUrl?: string | null;
  qcDownloadUrl?: string | null;
  nativeDownloadUrl?: string | null;
  onConfirmChange: (checked: boolean) => void;
  onBuildProposal: () => void;
}

export function ComposerReviewColumn(props: ComposerReviewColumnProps) {
  const {
    panelClass,
    compactInputClass,
    mode,
    plan,
    sourceIdml,
    selectedArticlesCount,
    totalSelectedBlocks,
    articleReadiness,
    reviewArticleSlice,
    storiesById,
    stylesById,
    reviewSearch,
    onReviewSearchChange,
    reviewRoleFilter,
    onReviewRoleFilterChange,
    allReviewRoles,
    reviewStatusFilter,
    onReviewStatusFilterChange,
    reviewPageSize,
    onReviewPageSizeChange,
    expandedReviewArticles,
    onToggleExpandArticle,
    reviewBlockPages,
    onSetReviewBlockPage,
    onSetReviewArticlePage,
    allTargetsDistinct,
    allReady,
    modeCountValid,
    confirmed,
    digestPending,
    proposalDigest,
    canCompose,
    busy,
    disabled,
    status,
    statusMessage,
    structuralDownloadUrl,
    qcDownloadUrl,
    nativeDownloadUrl,
    onConfirmChange,
    onBuildProposal,
  } = props;

  const readyArticleCount = articleReadiness.filter((item) => item.ready).length;
  const statusIsSuccess = status === 'success';

  return (
    <section
      className={`${panelClass} space-y-3 p-4 xl:col-span-4`}
      aria-labelledby="composer-review-heading"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E7E2D8] pb-2">
        <h3
          id="composer-review-heading"
          className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]"
        >
          <ShieldCheck className="h-4 w-4 text-[#9A3412]" />
          3. Tam teklif incelemesi
        </h3>
        <span className="font-mono-tabular text-xs text-[#625C56]">
          {readyArticleCount} / {articleReadiness.length} hazır · {selectedArticlesCount} makale ·{' '}
          {totalSelectedBlocks} blok
        </span>
      </div>

      <p className="rounded border border-[#E7E2D8] bg-white p-2.5 text-xs leading-5 text-[#57534E]">
        {mode === 'single' ? 'Tek makale taslağı' : 'Sayı düzeyinde çoklu makale taslağı'} · plan
        sürümü {plan.version} · {selectedArticlesCount} makale. Her makale için rol-stil özeti ve
        genişletilebilir sayfalanmış blok listesi aşağıda sunulur.
      </p>

      {/* Column 3 Filter Bar */}
      <div className="grid grid-cols-12 gap-2 rounded border border-[#E7E2D8] bg-white p-2">
        <div className="relative col-span-7">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#625C56]" />
          <input
            id="composer-col3-search"
            aria-label="Teklif incelemesinde ara"
            type="search"
            value={reviewSearch}
            onChange={(event) => onReviewSearchChange(event.target.value)}
            placeholder="Teklifte ara..."
            className={`${compactInputClass} pl-7`}
          />
        </div>
        <div className="col-span-5">
          <select
            aria-label="Teklif incelemesi rol filtresi"
            value={reviewRoleFilter}
            onChange={(event) => onReviewRoleFilterChange(event.target.value)}
            className={compactInputClass}
          >
            <option value="all">Tüm roller</option>
            {allReviewRoles.map((role) => (
              <option key={role} value={role}>
                {role}
              </option>
            ))}
          </select>
        </div>
        <div className="col-span-7">
          <select
            aria-label="Teklif incelemesi durum filtresi"
            value={reviewStatusFilter}
            onChange={(event) =>
              onReviewStatusFilterChange(event.target.value as ComposerBlockStatusFilter)
            }
            className={compactInputClass}
          >
            <option value="all">Tüm durumlar</option>
            <option value="unmapped">Eşlenmemiş</option>
            <option value="blocked">Engelli</option>
          </select>
        </div>
        <div className="col-span-5">
          <select
            aria-label="Teklif incelemesi sayfa boyutu"
            value={reviewPageSize}
            onChange={(event) =>
              onReviewPageSizeChange(Number(event.target.value) as ComposerPageSize)
            }
            className={compactInputClass}
          >
            <option value={25}>25 / sayfa</option>
            <option value={50}>50 / sayfa</option>
          </select>
        </div>
      </div>

      {/* Bounded Scrollable Article Review Cards */}
      <div
        className="max-h-[34rem] space-y-3 overflow-y-auto pr-1"
        role="region"
        aria-label="Tüm blok ve stil eşlemeleri"
        tabIndex={0}
      >
        {reviewArticleSlice.items.map((readiness) => {
          const {
            article,
            compiledEntry,
            compiledError,
            lossReportUnsupported,
            blocks,
            mappingByBlockId,
            roleSummaries,
            emphasisRequirements,
            resolvedEmphasis,
            targetStoryId,
            ready,
            blockedCount,
            unmappedCount,
            missingEmphasisCount,
            ambiguousEmphasisRolesCount,
          } = readiness;
          const isExpanded = Boolean(expandedReviewArticles[article.articleId]);
          const targetStory = targetStoryId ? storiesById.get(targetStoryId) : undefined;
          const sanitizedEmphasis = resolvedEmphasis.mappings;
          const lossReport = compiledEntry?.lossReport;
          const lossDigest = compiledEntry?.lossReportDigest;

          const filteredReviewBlocks = isExpanded
            ? filterComposerBlocks(
                blocks,
                mappingByBlockId,
                {
                  role: reviewRoleFilter,
                  status: reviewStatusFilter,
                  search: reviewSearch,
                },
                emphasisRequirements.requiresEmphasisMappings
              )
            : [];
          const articleBlockPage = reviewBlockPages[article.articleId] ?? 1;
          const blockSlice = isExpanded
            ? paginateItems(filteredReviewBlocks, articleBlockPage, reviewPageSize)
            : null;

          return (
            <article
              key={article.articleId}
              className="space-y-2.5 rounded-lg border border-[#E7E2D8] bg-white p-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h4 className="text-sm font-semibold text-[#1C1917] [overflow-wrap:anywhere]">
                    {article.title}
                  </h4>
                  <p className="font-mono-tabular text-xs text-[#625C56]">
                    {targetStory?.storyTitle || targetStoryId || 'Story seçilmedi'}
                  </p>
                </div>
                <span
                  className={`shrink-0 rounded px-2 py-0.5 text-[11px] font-semibold ${
                    ready ? 'bg-[#DCFCE7] text-[#15803D]' : 'bg-[#FFF1EB] text-[#9A3412]'
                  }`}
                >
                  {ready
                    ? 'Eşleme hazır'
                    : lossReportUnsupported
                    ? 'Desteklenmeyen DOCX yapısı'
                    : !compiledEntry
                    ? 'Kayıp raporu bekleniyor'
                    : blockedCount > 0
                    ? `${blockedCount} engelli / ${unmappedCount} eksik`
                    : ambiguousEmphasisRolesCount > 0
                    ? 'Desteklenmeyen karışık vurgu'
                    : missingEmphasisCount > 0 && unmappedCount > 0
                    ? `${unmappedCount} eksik / ${missingEmphasisCount} eksik vurgu`
                    : missingEmphasisCount > 0
                    ? `${missingEmphasisCount} eksik vurgu eşlemesi`
                    : `${blockedCount} engelli / ${unmappedCount} eksik`}
                </span>
              </div>

              <p className="break-all text-[11px] text-[#625C56]">
                DOCX {article.sourceFileId} · SHA-256{' '}
                <code className="font-mono-tabular">{article.sourceSha256.slice(0, 16)}…</code>
              </p>

              <div
                className={`rounded border p-2.5 text-xs ${
                  lossReportUnsupported || compiledError
                    ? 'border-[#F59E0B] bg-[#FFFBEB]'
                    : 'border-[#E7E2D8] bg-[#FBF9F5]'
                }`}
                aria-label={`${article.title} kayıp muhasebesi raporu`}
              >
                <p className="font-semibold text-[#1C1917]">Kayıp muhasebesi raporu</p>
                {compiledError ? (
                  <p className="mt-1 text-[#9A3412]">Kayıp raporu yüklenemedi: {compiledError}</p>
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
                      {lossReport.summary.footnoteCount} · sonnot {lossReport.summary.endnoteCount}{' '}
                      · medya {lossReport.summary.mediaAssetCount} · alan{' '}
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

              {/* Role-to-Style Summary Table */}
              <div className="overflow-hidden rounded border border-[#E7E2D8]">
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="bg-[#F5F2EC] text-[11px] text-[#57534E]">
                    <tr>
                      <th className="px-2 py-1 font-semibold">Rol</th>
                      <th className="px-2 py-1 font-semibold">Stil</th>
                      <th className="px-2 py-1 text-right font-semibold">Blok</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E7E2D8] font-mono-tabular text-[11px] text-[#1C1917]">
                    {roleSummaries.map((summary) => {
                      const pStyle = summary.paragraphStyleId
                        ? stylesById.get(summary.paragraphStyleId)
                        : undefined;
                      const cStyle = summary.characterStyleId
                        ? stylesById.get(summary.characterStyleId)
                        : undefined;
                      const ambiguityCovered = isRoleAmbiguityCoveredByEmphasisMappings(
                        summary,
                        emphasisRequirements,
                        sanitizedEmphasis
                      );
                      return (
                        <tr key={summary.role}>
                          <td className="px-2 py-1">{summary.role}</td>
                          <td className="px-2 py-1">
                            {summary.hasAmbiguousDirectEmphasis ? (
                              ambiguityCovered ? (
                                <span>
                                  {pStyle?.name ?? 'Atanmadı'} · makale vurgu eşlemesi (
                                  {summary.distinctEmphasisKeys.join(', ')})
                                </span>
                              ) : (
                                <span className="text-[#9A3412]">
                                  {pStyle?.name ?? 'Atanmadı'} · desteklenmeyen karışık vurgu (
                                  {summary.distinctEmphasisKeys.join(', ')})
                                </span>
                              )
                            ) : !summary.consistent ? (
                              <span className="text-[#9A3412]">Tutarsız stil</span>
                            ) : emphasisRequirements.hasPartialInlineFormatting &&
                              summary.characterStyleBlockCount > 0 ? (
                              <>
                                {pStyle?.name ?? 'Atanmadı'} · makale vurgu eşlemesi
                              </>
                            ) : pStyle && summary.mixedCharacterStyleBlocks ? (
                              <>
                                {pStyle.name} (düz{' '}
                                {summary.blockCount - summary.characterStyleBlockCount} · vurgulu{' '}
                                {summary.characterStyleBlockCount}: +{' '}
                                {cStyle?.name ?? 'atanmadı'})
                              </>
                            ) : pStyle ? (
                              <>
                                {pStyle.name}
                                {cStyle ? ` + ${cStyle.name}` : ''}
                              </>
                            ) : (
                              <span className="text-[#625C56]">Atanmadı</span>
                            )}
                          </td>
                          <td className="px-2 py-1 text-right">{summary.blockCount}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <ComposerEffectiveEmphasisSummary
                articleTitle={article.title}
                emphasisRequirements={emphasisRequirements}
                resolvedEmphasis={resolvedEmphasis}
                stylesById={stylesById}
              />

              <button
                type="button"
                aria-expanded={isExpanded}
                onClick={() => onToggleExpandArticle(article.articleId)}
                className="inline-flex items-center gap-1 text-xs font-medium text-[#9A3412] hover:underline"
              >
                {isExpanded ? (
                  <>
                    <ChevronUp className="h-3.5 w-3.5" />
                    Blokları daralt
                  </>
                ) : (
                  <>
                    <ChevronDown className="h-3.5 w-3.5" />
                    Blokları genişlet ({blocks.length})
                  </>
                )}
              </button>

              {isExpanded && blockSlice && (
                <div className="space-y-2 border-t border-[#E7E2D8] pt-2">
                  <ol className="space-y-2">
                    {blockSlice.items.map((block) => {
                      const mapping = mappingByBlockId.get(block.sourceBlockId);
                      const story = mapping?.storyId
                        ? storiesById.get(mapping.storyId)
                        : undefined;
                      const style = mapping?.styleId
                        ? stylesById.get(mapping.styleId)
                        : undefined;
                      const effectiveCharStyleId = resolveBlockEffectiveCharacterStyleId(
                        block,
                        mapping
                      );
                      const charStyle = effectiveCharStyleId
                        ? stylesById.get(effectiveCharStyleId)
                        : undefined;
                      return (
                        <li
                          key={block.sourceBlockId}
                          className="border-t border-[#E7E2D8] pt-1.5 text-xs first:border-t-0 first:pt-0"
                        >
                          <p className="font-mono-tabular text-[11px] text-[#57534E]">
                            {block.orderIndex + 1}. {block.sourceBlockId} · {block.role} ·{' '}
                            {block.preservationStatus}
                          </p>
                          <p className="mt-0.5 line-clamp-2 whitespace-pre-wrap break-words text-xs text-[#1C1917]">
                            {block.text || '(Boş blok)'}
                          </p>
                          <p className="mt-0.5 text-[11px] text-[#57534E]">
                            Story: {story?.storyTitle || story?.storyId || 'atanmadı'} · paragraf
                            stili: {style?.name || 'atanmadı'}
                            {blockNeedsCharacterStyle(block)
                              ? ` · karakter stili: ${charStyle?.name || 'atanmadı'}`
                              : ''}
                          </p>
                        </li>
                      );
                    })}
                    {blockSlice.items.length === 0 && (
                      <li className="text-xs text-[#625C56]">Filtreye uyan blok bulunamadı.</li>
                    )}
                  </ol>
                  {blockSlice.totalPages > 1 && (
                    <div className="flex items-center justify-between border-t border-[#E7E2D8] pt-1.5 text-[11px]">
                      <button
                        type="button"
                        disabled={blockSlice.page <= 1}
                        onClick={() =>
                          onSetReviewBlockPage(article.articleId, Math.max(1, blockSlice.page - 1))
                        }
                        className="font-medium text-[#57534E] hover:text-[#1C1917] disabled:opacity-40"
                      >
                        Önceki
                      </button>
                      <span className="font-mono-tabular text-[#57534E]">
                        Sayfa {blockSlice.page} / {blockSlice.totalPages}
                      </span>
                      <button
                        type="button"
                        disabled={blockSlice.page >= blockSlice.totalPages}
                        onClick={() =>
                          onSetReviewBlockPage(
                            article.articleId,
                            Math.min(blockSlice.totalPages, blockSlice.page + 1)
                          )
                        }
                        className="font-medium text-[#9A3412] hover:underline disabled:opacity-40"
                      >
                        Sonraki
                      </button>
                    </div>
                  )}
                </div>
              )}
            </article>
          );
        })}
      </div>

      {/* Review Article Pagination */}
      {reviewArticleSlice.totalPages > 1 && (
        <div className="flex items-center justify-between px-1 text-xs text-[#57534E]">
          <button
            type="button"
            disabled={reviewArticleSlice.page <= 1}
            onClick={() => onSetReviewArticlePage((p) => Math.max(1, p - 1))}
            className="font-medium hover:text-[#1C1917] disabled:opacity-40"
          >
            Önceki makaleler
          </button>
          <span className="font-mono-tabular">
            Sayfa {reviewArticleSlice.page} / {reviewArticleSlice.totalPages}
          </span>
          <button
            type="button"
            disabled={reviewArticleSlice.page >= reviewArticleSlice.totalPages}
            onClick={() =>
              onSetReviewArticlePage((p) => Math.min(reviewArticleSlice.totalPages, p + 1))
            }
            className="font-medium text-[#9A3412] hover:underline disabled:opacity-40"
          >
            Sonraki makaleler
          </button>
        </div>
      )}

      {!allTargetsDistinct && articleReadiness.length > 1 && (
        <p className="text-sm font-medium text-[#9A3412]">
          Her makaleye farklı etkin Story atanmalıdır.
        </p>
      )}
      {!articleReadiness.every((item) => item.roleStylesConsistent) && (
        <p className="text-sm font-medium text-[#9A3412]">
          Aynı editoryal rol için her makalede tek tutarlı stil eşlemesi kullanın.
        </p>
      )}

      <label className="flex cursor-pointer items-start gap-2 rounded border border-[#E7E2D8] bg-white p-3 text-sm text-[#1C1917]">
        <input
          type="checkbox"
          className="mt-0.5 h-4 w-4 accent-[#9A3412] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
          checked={confirmed}
          onChange={(event) => onConfirmChange(event.target.checked)}
          disabled={!allReady || !modeCountValid || !sourceIdml || disabled || busy || digestPending}
        />
        <span>
          {digestPending
            ? 'Teklif özeti hazırlanıyor…'
            : 'Yukarıdaki tüm kaynakları, kayıp muhasebesi raporlarını ve SHA-256 özetlerini, sıralı blokları, Story ve stil eşlemelerini inceledim; tam teklifi onaylıyorum.'}
        </span>
      </label>

      {proposalDigest && confirmed && (
        <p className="break-all rounded border border-[#E7E2D8] bg-white px-2.5 py-2 text-xs text-[#57534E]">
          Onaylanan teklif SHA-256: <code className="font-mono-tabular">{proposalDigest}</code>
        </p>
      )}

      <button
        type="button"
        onClick={onBuildProposal}
        disabled={!canCompose}
        className="flex w-full items-center justify-center gap-2 rounded bg-[#1C1917] px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#292524] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412] disabled:cursor-not-allowed disabled:opacity-50"
      >
        {busy ? (
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        ) : (
          <Layers className="h-4 w-4" aria-hidden="true" />
        )}
        {busy
          ? 'Tek yapısal çıktı hazırlanıyor…'
          : mode === 'single'
          ? 'Tek makale taslağı oluştur'
          : 'Tek sayı çıktısı oluştur'}
      </button>

      <div
        role="status"
        aria-live="polite"
        aria-busy={busy}
        className="min-h-6 text-sm [overflow-wrap:anywhere]"
      >
        {status === 'loading' && (
          <span className="text-[#57534E]">Tek işlem ve tek yapısal çıktı hazırlanıyor.</span>
        )}
        {status === 'refused' && (
          <span className="flex gap-2 text-[#9A3412]">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            İşlem reddedildi{statusMessage ? `: ${statusMessage}` : '.'}
          </span>
        )}
        {status === 'error' && (
          <span className="flex gap-2 text-[#9A3412]">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            Oluşturma başarısız{statusMessage ? `: ${statusMessage}` : '.'}
          </span>
        )}
        {statusIsSuccess && (
          <span className="flex gap-2 text-[#15803D]">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            {mode === 'single' ? 'Tek makale yapısal taslağı' : 'Sayı düzeyinde yapısal taslak'} ve
            QC tamamlandı{statusMessage ? `: ${statusMessage}` : '.'} Native InDesign durumu:
            doğrulanmadı.
          </span>
        )}
      </div>

      {statusIsSuccess && structuralDownloadUrl && (
        <a
          className="inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
          href={structuralDownloadUrl}
          download
        >
          <Download className="h-4 w-4" />
          Tek IDML çıktısını indir
        </a>
      )}
      {statusIsSuccess && qcDownloadUrl && (
        <a
          className="ml-2 inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
          href={qcDownloadUrl}
          download
        >
          Tek QC raporunu indir
        </a>
      )}
      {statusIsSuccess && nativeDownloadUrl && (
        <a
          className="ml-2 inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
          href={nativeDownloadUrl}
          download
        >
          Native çıktı indir
        </a>
      )}
      {statusIsSuccess && !nativeDownloadUrl && (
        <p className="text-xs text-[#625C56]">
          Native InDesign renderı: NOT TESTED. İndirilebilir dosya yaklaşık yapısal IDML taslağıdır.
        </p>
      )}
    </section>
  );
}
