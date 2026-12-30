import React from 'react';
import { CheckCircle2, ChevronDown, ChevronUp, ShieldCheck } from 'lucide-react';
import {
  type ContentSegment,
  type IdmlStoryRecord,
  type IdmlStyleRecord,
  type StructuredArticle,
} from '../../../packages/contracts/src/index.ts';
import { type CompiledManuscriptResponse } from '../../lib/api.ts';
import { ComposerEffectiveEmphasisSummary } from '../ComposerEmphasisControls.tsx';
import {
  type ArticleComposerMappingState,
  type ArticleStyleGroupSummary,
  blockIsBlocked,
  type ComposerArticleMappings,
  getMappingForStyleGroup,
  getStyleGroupKey,
  resolveBlockStyleMapping,
} from '../composerModel.ts';
import {
  type ArticleReadinessWithCompiled,
  type ComposerMode,
} from './composerTypes.ts';
import {
  formatArticleReadinessLabel,
  formatStyleGroupSummaryText,
} from './draftStateHelpers.ts';

export interface ComposerValidationSummarySectionProps {
  mode: ComposerMode;
  planVersion: number;
  selectedArticles: StructuredArticle[];
  articleReadiness: ArticleReadinessWithCompiled[];
  readyArticleCount: number;
  allReady: boolean;
  allTargetsDistinct: boolean;
  storiesById: ReadonlyMap<string, IdmlStoryRecord>;
  stylesById: ReadonlyMap<string, IdmlStyleRecord>;
  articleMappings: ComposerArticleMappings;
  expandedArticleBlocks: Record<string, number>;
  onToggleExpandedArticleBlocks: (articleId: string) => void;
  onLoadMoreExpandedArticleBlocks: (articleId: string) => void;
  allowStructuredTablesAndEndnotes?: boolean;
}

function ArticleLossReportBox(props: {
  articleTitle: string;
  compiledEntry: CompiledManuscriptResponse | null;
  compiledError: string | null;
  lossReportUnsupported: boolean;
}) {
  const { articleTitle, compiledEntry, compiledError, lossReportUnsupported } = props;
  const lossReport = compiledEntry?.lossReport;
  const lossDigest = compiledEntry?.lossReportDigest;

  return (
    <div
      className={`rounded border p-2.5 text-xs ${
        lossReportUnsupported || compiledError
          ? 'border-[#F59E0B] bg-[#FFFBEB]'
          : 'border-[#E7E2D8] bg-[#FBF9F5]'
      }`}
      aria-label={`${articleTitle} kayıp muhasebesi raporu`}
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
  );
}

function ArticleExpandedBlocksList(props: {
  article: StructuredArticle;
  blocks: ContentSegment[];
  expandedBlocks: ContentSegment[];
  styleGroups: ArticleStyleGroupSummary[];
  articleMapping: ArticleComposerMappingState | undefined;
  stylesById: ReadonlyMap<string, IdmlStyleRecord>;
  onLoadMore: () => void;
  allowStructuredTablesAndEndnotes?: boolean;
}) {
  const {
    article,
    blocks,
    expandedBlocks,
    styleGroups,
    articleMapping,
    stylesById,
    onLoadMore,
    allowStructuredTablesAndEndnotes = false,
  } = props;
  const styleGroupByKey = new Map(styleGroups.map((group) => [group.groupKey, group]));

  return (
    <div className="space-y-2 border-t border-[#E7E2D8] pt-2">
      <p className="break-all font-mono-tabular text-[11px] text-[#625C56]">
        DOCX {article.sourceFileId} · SHA-256 {article.sourceSha256}
      </p>
      <ol
        className="max-h-56 space-y-1.5 overflow-y-auto text-xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
        tabIndex={0}
        aria-label={`${article.title} genişletilmiş blok listesi`}
      >
        {expandedBlocks.map((block) => {
          const blockGroup = styleGroupByKey.get(getStyleGroupKey(block.role, block.styleName));
          const mapped = blockGroup ? getMappingForStyleGroup(articleMapping, blockGroup) : undefined;
          const blockStyle = resolveBlockStyleMapping(block, mapped);
          const paragraphStyle = blockStyle.paragraphStyleId
            ? stylesById.get(blockStyle.paragraphStyleId)
            : undefined;
          const characterStyle = blockStyle.characterStyleId
            ? stylesById.get(blockStyle.characterStyleId)
            : undefined;
          const styleText = blockStyle.characterStyleId
            ? `${paragraphStyle?.name ?? 'atanmadı'} + ${characterStyle?.name ?? 'atanmadı'}`
            : paragraphStyle?.name ?? 'atanmadı';
          const blocked = blockIsBlocked(block, { allowStructuredTablesAndEndnotes });
          return (
            <li
              key={block.sourceBlockId}
              className={`flex items-center justify-between gap-2 border-t border-[#E7E2D8]/60 pt-1.5 font-mono-tabular ${
                blocked ? 'text-[#92400E]' : 'text-[#57534E]'
              }`}
            >
              <span className="min-w-0 truncate">
                {block.sourceBlockId} ({block.role}
                {blockGroup?.hasSiblingSourceStyles ? ` · ${block.styleName || 'adsız'}` : ''}) →{' '}
                {styleText}
              </span>
              <span className="shrink-0 font-semibold">{blocked ? 'Engelli' : 'OK'}</span>
            </li>
          );
        })}
      </ol>
      {expandedBlocks.length < blocks.length && (
        <div className="flex items-center justify-between pt-1 text-xs">
          <span className="font-mono-tabular text-[#625C56]">
            {expandedBlocks.length} / {blocks.length} blok
          </span>
          <button
            type="button"
            onClick={onLoadMore}
            className="font-semibold text-[#9A3412] underline-offset-2 hover:underline"
          >
            Daha fazla blok göster
          </button>
        </div>
      )}
    </div>
  );
}

export function ComposerValidationSummarySection(props: ComposerValidationSummarySectionProps) {
  const {
    mode,
    planVersion,
    selectedArticles,
    articleReadiness,
    readyArticleCount,
    allReady,
    allTargetsDistinct,
    storiesById,
    stylesById,
    articleMappings,
    expandedArticleBlocks,
    onToggleExpandedArticleBlocks,
    onLoadMoreExpandedArticleBlocks,
    allowStructuredTablesAndEndnotes = false,
  } = props;

  return (
    <>
      <div className="flex items-center justify-between gap-2 border-b border-[#E7E2D8] pb-2.5">
        <h3 id="composer-review-heading" className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]">
          <ShieldCheck className="h-4 w-4 text-[#9A3412]" />
          3. Tam teklif incelemesi
        </h3>
        <span
          className={`rounded px-2 py-0.5 font-mono-tabular text-xs font-semibold ${
            allReady ? 'bg-[#DCFCE7] text-[#15803D]' : 'bg-[#FFEDD5] text-[#9A3412]'
          }`}
        >
          {readyArticleCount} / {articleReadiness.length} hazır
        </span>
      </div>

      <p className="rounded border border-[#E7E2D8] bg-white p-3 text-xs leading-5 text-[#57534E]">
        {mode === 'single' ? 'Tek makale taslağı' : 'Sayı düzeyinde çoklu makale taslağı'} · plan sürümü{' '}
        {planVersion} · {selectedArticles.length} makale. Her makalenin Story ve rol eşlemeleri aşağıda özetlenir.
      </p>

      <div
        className="max-h-[34rem] space-y-3 overflow-y-auto"
        role="region"
        aria-label="Tüm blok ve stil eşlemeleri"
        tabIndex={0}
      >
        {articleReadiness.map((readinessItem) => {
          const {
            article,
            compiledEntry,
            compiledError,
            lossReportUnsupported,
            blocks,
            styleGroups,
            emphasisRequirements,
            resolvedEmphasis,
            targetStoryId,
            ready,
          } = readinessItem;
          const story = targetStoryId ? storiesById.get(targetStoryId) : undefined;
          const articleMapping = articleMappings[article.articleId];
          const expandedLimit = expandedArticleBlocks[article.articleId] ?? 0;
          const isExpanded = expandedLimit > 0;
          const expandedBlocks = isExpanded ? blocks.slice(0, expandedLimit) : [];

          return (
            <article
              key={article.articleId}
              className="space-y-2.5 rounded-md border border-[#E7E2D8] bg-white p-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h4 className="truncate text-sm font-semibold text-[#1C1917]">{article.title}</h4>
                  <p className="mt-0.5 font-mono-tabular text-xs text-[#625C56]">
                    {story?.storyTitle || targetStoryId || 'Story seçilmedi'} · {blocks.length} blok
                  </p>
                </div>
                <span
                  className={`shrink-0 inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-semibold ${
                    ready ? 'bg-[#DCFCE7] text-[#15803D]' : 'bg-[#FFEDD5] text-[#9A3412]'
                  }`}
                >
                  {ready && <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />}
                  {formatArticleReadinessLabel(readinessItem)}
                </span>
              </div>

              <ArticleLossReportBox
                articleTitle={article.title}
                compiledEntry={compiledEntry}
                compiledError={compiledError}
                lossReportUnsupported={lossReportUnsupported}
              />

              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[#E7E2D8] text-[#625C56]">
                    <th className="py-1 font-medium">Rol / Kaynak stili</th>
                    <th className="py-1 font-medium">Paragraf / Karakter stili</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E7E2D8]/60 font-mono-tabular text-[#1C1917]">
                  {styleGroups.map((styleGroup) => {
                    const mapped = getMappingForStyleGroup(articleMapping, styleGroup);
                    const styleSummary = formatStyleGroupSummaryText({
                      styleGroup,
                      mapped,
                      emphasisRequirements,
                      resolvedEmphasis,
                      stylesById,
                    });
                    const rowLabel = styleGroup.hasSiblingSourceStyles
                      ? `${styleGroup.role} · ${styleGroup.sourceStyleName ?? 'adsız'} (${styleGroup.blockCount})`
                      : `${styleGroup.role} (${styleGroup.blockCount})`;
                    return (
                      <tr key={styleGroup.groupKey}>
                        <td className="py-1.5 pr-2 text-[#57534E]">{rowLabel}</td>
                        <td className="py-1.5 break-words">{styleSummary}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>

              <ComposerEffectiveEmphasisSummary
                articleTitle={article.title}
                emphasisRequirements={emphasisRequirements}
                resolvedEmphasis={resolvedEmphasis}
                stylesById={stylesById}
              />

              <button
                type="button"
                aria-expanded={isExpanded}
                onClick={() => onToggleExpandedArticleBlocks(article.articleId)}
                className="flex w-full items-center justify-center gap-1.5 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-3 py-1.5 text-xs font-medium text-[#1C1917] transition-colors hover:bg-[#F3EFE6]"
              >
                {isExpanded ? (
                  <>
                    <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Blokları daralt</span>
                  </>
                ) : (
                  <>
                    <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Blokları genişlet ({blocks.length})</span>
                  </>
                )}
              </button>

              {isExpanded && (
                <ArticleExpandedBlocksList
                  article={article}
                  blocks={blocks}
                  expandedBlocks={expandedBlocks}
                  styleGroups={styleGroups}
                  articleMapping={articleMapping}
                  stylesById={stylesById}
                  onLoadMore={() => onLoadMoreExpandedArticleBlocks(article.articleId)}
                  allowStructuredTablesAndEndnotes={allowStructuredTablesAndEndnotes}
                />
              )}
            </article>
          );
        })}
      </div>

      {!allTargetsDistinct && articleReadiness.length > 1 && (
        <p className="text-sm font-medium text-[#9A3412]">
          Her makaleye farklı etkin Story atanmalıdır.
        </p>
      )}
    </>
  );
}
