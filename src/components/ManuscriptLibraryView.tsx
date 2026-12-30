import { WordObjectReview } from './WordObjectReview.tsx';
import { ManuscriptRevisionPanel } from './ManuscriptRevisionPanel.tsx';
import { IssueFolderImport, type ImportFolder } from './IssueFolderImport.tsx';
import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FileText,
  Search,
  Sparkles,
} from 'lucide-react';
import { ManuscriptReadinessPanel } from './ManuscriptReadinessPanel.tsx';
import { FileUploadButton } from './FileUploadButton.tsx';
import {
  AIArticleProposal,
  AISuggestionJob,
  AISuggestionJobMode,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';

interface ManuscriptLibraryViewProps {
  projectId?: string | null;
  onImportFolder?: ImportFolder;
  articles: StructuredArticle[];
  selectedArticleId: string | null;
  onSelectArticle: (articleId: string) => void;
  onUploadDocx: (file: File) => Promise<void>;
  onLoadFixture: (fixtureKey: string) => Promise<void>;
  onRequestAISuggestion: (articleId: string, mode?: AISuggestionJobMode) => Promise<void>;
  onCancelAISuggestion?: (articleId: string) => Promise<void>;
  aiProposalsByArticleId: Record<string, AIArticleProposal>;
  aiJobsByArticleId?: Record<string, AISuggestionJob>;
  aiAvailable: boolean;
  aiNotice: string;
  isBusy: boolean;
}

export const ManuscriptLibraryView: React.FC<ManuscriptLibraryViewProps> = ({
  projectId,
  onImportFolder,
  articles,
  selectedArticleId,
  onSelectArticle,
  onUploadDocx,
  onLoadFixture,
  onRequestAISuggestion,
  onCancelAISuggestion,
  aiProposalsByArticleId,
  aiJobsByArticleId = {},
  aiAvailable,
  aiNotice,
  isBusy,
}) => {
  const [blockSearch, setBlockSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<string>('all');

  const currentArticle = useMemo(
    () => articles.find((a) => a.articleId === selectedArticleId) ?? articles[0] ?? null,
    [articles, selectedArticleId]
  );

  const filteredSegments = useMemo(() => {
    if (!currentArticle) return [];
    return currentArticle.segments.filter((seg) => {
      if (roleFilter !== 'all' && seg.role !== roleFilter) return false;
      if (!blockSearch.trim()) return true;
      const q = blockSearch.toLowerCase();
      return (
        seg.sourceBlockId.toLowerCase().includes(q) ||
        seg.text.toLowerCase().includes(q) ||
        (seg.styleName ?? '').toLowerCase().includes(q)
      );
    });
  }, [currentArticle, blockSearch, roleFilter]);

  const currentProposal = currentArticle
    ? aiProposalsByArticleId[currentArticle.articleId]
    : undefined;
  const currentJob = currentArticle
    ? aiJobsByArticleId[currentArticle.articleId]
    : undefined;
  const isSuggestionRunning = currentJob?.state === 'queued' || currentJob?.state === 'running';
  const isNoMatchProposal = Boolean(
    currentProposal &&
    (currentProposal.matchStatus === 'no-match' || currentProposal.recommendedArchetypeIds.length === 0)
  );

  return (
    <div className="space-y-8">
      {/* Top Section Header */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-6 pb-6 border-b border-[#E7E2D8]">
        <div>
          <p className="text-xs uppercase tracking-widest text-[#625C56] mb-1">
            04. İçerik Kütüphanesi ve DOCX Kaynak Blok Denetimi
          </p>
          <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
            Makale Yazmaları ve Kayıp Muhasebesi (Loss Accounting)
          </h1>
          <p className="text-sm text-[#57534E] mt-1 max-w-2xl">
            Word (<code className="font-mono text-xs">.docx</code>) belgelerinden paragraf sırası ve kaynak blok kimlikleri (<code className="font-mono text-xs">block-1</code>, <code className="font-mono text-xs">block-2</code>) korunarak ayrıştırılan gerçek içerik. Kaynak metin asla sessizce yeniden yazılmaz.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <FileUploadButton
            label="DOCX Yazması Yükle"
            accept=".docx"
            disabled={isBusy}
            onSelectFile={onUploadDocx}
          />

          <button
            type="button"
            disabled={isBusy}
            onClick={() => void onLoadFixture('complex-article.docx')}
            className="px-3.5 py-2 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            Tablolu & Dipnotlu DOCX Fikstürü Ekle
          </button>
        </div>
      </div>

      {projectId && onImportFolder && (
        <IssueFolderImport key={projectId} projectId={projectId} onImport={onImportFolder} disabled={isBusy} />
      )}

      {projectId && currentArticle && (
        <ManuscriptReadinessPanel
          key={JSON.stringify([projectId, articles.map(a => [a.sourceFileId, a.sourceSha256])])}
          projectId={projectId} articles={articles} current={currentArticle}
        />
      )}

      {projectId && currentArticle && <WordObjectReview key={projectId + currentArticle.sourceFileId}
        projectId={projectId} article={currentArticle} />}

      {/* Main Split Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left List of Manuscripts */}
        <div className="lg:col-span-4 border border-[#E7E2D8] bg-[#FBF9F5] rounded-md divide-y divide-[#E7E2D8]">
          <div className="px-4 py-3 flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
              İçe Aktarılan Yazmalar ({articles.length})
            </span>
            <span className="text-xs font-mono tabular-nums text-[#625C56]">Birebir Metin</span>
          </div>

          {articles.length === 0 ? (
            <div className="p-6 text-sm text-[#57534E]">
              Henüz içe aktarılmış bir Word (.docx) makalesi bulunmuyor.
            </div>
          ) : (
            articles.map((art) => {
              const isSelected = currentArticle?.articleId === art.articleId;
              return (
                <button
                  key={art.articleId}
                  type="button"
                  onClick={() => onSelectArticle(art.articleId)}
                  className={`w-full text-left p-4 transition-colors ${
                    isSelected ? 'bg-[#F0ECE1]' : 'hover:bg-[#F5F1E8]'
                  }`}
                >
                  <div className="flex items-start gap-2">
                    <FileText className="w-4 h-4 text-[#9A3412] shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold text-[#1C1917] line-clamp-2">
                        {art.title}
                      </h3>
                      <p className="text-xs text-[#57534E] mt-1 font-mono tabular-nums">
                        {art.sourceFileName} · {art.editorialType.toUpperCase()} ·{' '}
                        {art.lossAccounting.totalWordsExtracted} kelime
                        {art.isSampleData ? ' · ÖRNEK VERİ' : ''}
                      </p>
                      <p className="text-xs text-[#625C56] mt-1 font-mono tabular-nums">
                        {art.lossAccounting.totalSourceBlocks} blok ({art.lossAccounting.preservedBlocks}{' '}
                        korundu · {art.lossAccounting.reviewRequiredBlocks} inceleme)
                      </p>
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>

        {/* Right Detailed Block Inspector */}
        <div className="lg:col-span-8 border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-6">
          {!currentArticle ? (
            <div className="py-12 text-center text-sm text-[#57534E]">
              İncelemek için sol listeden bir makale seçin.
            </div>
          ) : (
            <div className="space-y-6">
              {/* Article Metadata & Provenance Header */}
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 border-b border-[#E7E2D8] pb-4">
                <div>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-[#57534E] font-mono tabular-nums">
                    <span>Makale ID: {currentArticle.articleId}</span>
                    <span aria-hidden="true">·</span>
                    <span>Tür: {currentArticle.editorialType}</span>
                    <span aria-hidden="true">·</span>
                    <span>Yöntem: {currentArticle.classificationMethod}</span>
                    {currentArticle.isSampleData && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-[#9A3412] font-semibold">ÖRNEK VERİ</span>
                      </>
                    )}
                  </div>
                  <h2 className="text-xl font-serif-editorial font-semibold text-[#1C1917] mt-1">
                    {currentArticle.title}
                  </h2>
                  {currentArticle.subtitleCandidate && (
                    <p className="text-sm text-[#44403C] mt-1">{currentArticle.subtitleCandidate}</p>
                  )}
                  {currentArticle.bylineCandidate && (
                    <p className="text-xs font-medium text-[#57534E] mt-1">
                      Yazar / Künye Adayı: {currentArticle.bylineCandidate}
                    </p>
                  )}
                  <p className="text-xs font-mono tabular-nums text-[#625C56] mt-1.5 break-all">
                    Kaynak SHA-256: {currentArticle.sourceSha256}
                  </p>
                </div>

                {/* Opt-in AI / Offline Deterministic Suggestion Action */}
                <div className="flex flex-col items-end gap-1.5 shrink-0">
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <button
                      type="button"
                      disabled={isSuggestionRunning}
                      onClick={() => void onRequestAISuggestion(currentArticle.articleId, aiAvailable ? 'gemini' : 'offline')}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] disabled:opacity-50 rounded-md transition-colors whitespace-nowrap shrink-0"
                    >
                      <Sparkles className="w-3.5 h-3.5 text-[#9A3412]" />
                      <span>
                        {isSuggestionRunning
                          ? 'Öneri İşi Çalışıyor...'
                          : aiAvailable
                            ? 'Gemini ile Arketip Öner (İsteğe Bağlı)'
                            : 'Yerel Deterministik Öneri Al (Çevrimdışı)'}
                      </span>
                    </button>
                    {isSuggestionRunning && onCancelAISuggestion && (
                      <button
                        type="button"
                        onClick={() => void onCancelAISuggestion(currentArticle.articleId)}
                        className="inline-flex items-center px-3 py-2 text-xs font-medium text-[#9A3412] bg-white border border-[#D6CEBE] hover:bg-[#F3EFE6] rounded-md transition-colors whitespace-nowrap shrink-0"
                      >
                        İptal Et
                      </button>
                    )}
                  </div>
                  <span className="text-[11px] text-[#625C56] max-w-xs text-right">
                    {aiAvailable
                      ? 'Sunucu anahtarı hazır (iptal edilebilir iş)'
                      : 'GEMINI_API_KEY tanımlı değil — yerel deterministik öneri (deterministic-offline) hazır'}
                  </span>
                </div>
              </div>

              {projectId && articles.length > 1 && (
                <ManuscriptRevisionPanel
                  key={JSON.stringify([projectId, currentArticle.articleId, articles.map(a => a.sourceSha256)])}
                  projectId={projectId} original={currentArticle} articles={articles}
                />
              )}

              {/* Non-blocking Job Stage Indicator */}
              {currentJob && (isSuggestionRunning || currentJob.state === 'cancelled' || currentJob.state === 'failed') && (
                <div
                  role="status"
                  aria-live="polite"
                  className="p-3.5 bg-white border border-[#D6CEBE] rounded-md flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
                >
                  <div className="space-y-0.5">
                    <div className="font-mono text-[#1C1917]">
                      <strong>ÖNERİ İŞİ:</strong> {currentJob.state} · aşama: {currentJob.stage}
                    </div>
                    <p className="text-[#57534E]">
                      {isSuggestionRunning
                        ? 'Öneri arka planda çalışıyor; diğer çalışma alanı işlemlerine devam edebilirsiniz.'
                        : currentJob.state === 'cancelled'
                          ? 'İstek kullanıcı tarafından iptal edildi. İsterseniz yerel deterministik öneri çalıştırabilirsiniz.'
                          : 'Sağlayıcı yanıtı alınamadı. Yeniden deneyebilir veya yerel deterministik öneriye geçebilirsiniz.'}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {isSuggestionRunning && onCancelAISuggestion && (
                      <button
                        type="button"
                        onClick={() => void onCancelAISuggestion(currentArticle.articleId)}
                        className="px-3 py-1.5 text-xs font-medium text-[#9A3412] border border-[#D6CEBE] bg-[#FBF9F5] hover:bg-[#F3EFE6] rounded"
                      >
                        İşi İptal Et
                      </button>
                    )}
                    {!isSuggestionRunning && (
                      <button
                        type="button"
                        onClick={() => void onRequestAISuggestion(currentArticle.articleId, 'offline')}
                        className="px-3 py-1.5 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded"
                      >
                        Yerel Deterministik Öneri Al
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* AI / Deterministic Proposal or Neutral No-Match Uncertainty Card */}
              {currentProposal && (
                isNoMatchProposal ? (
                  <div
                    role="status"
                    className="p-4 bg-[#FBF9F5] border border-[#D6CEBE] rounded-md space-y-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums text-[#1C1917]">
                      <strong>ARKETİP EŞLEŞMESİ BELİRSİZ (no-match — Tasarımcı İncelemesi Gerekir)</strong>
                      <span className="px-2 py-0.5 rounded bg-[#EBE6DF] text-[#44403C]">
                        Kaynak: {currentProposal.source ?? 'gemini'}
                      </span>
                    </div>
                    <p className="text-[#44403C]">{currentProposal.rationale}</p>
                    {currentProposal.unknowns.length > 0 && (
                      <div className="font-mono text-[11px] text-[#625C56]">
                        Belirsizlikler: {currentProposal.unknowns.join(', ')}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <span className="text-[#57534E]">
                        İlk şablon sessizce seçilmedi. Adayı manuel olarak değerlendirin:
                      </span>
                      <button
                        type="button"
                        disabled={isSuggestionRunning}
                        onClick={() => void onRequestAISuggestion(currentArticle.articleId, 'offline')}
                        className="px-3 py-1 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded"
                      >
                        Yerel Deterministik Adayları İncele
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="p-4 bg-[#F3EFE6] border border-[#D6CEBE] rounded-md space-y-2 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums text-[#1C1917]">
                      <strong>
                        {currentProposal.source === 'deterministic-offline'
                          ? 'YEREL DETERMİNİSTİK ÖNERİ (deterministic-offline · Onay Bekliyor)'
                          : 'GEMINI YAPISAL ÖNERİSİ (Onay Bekliyor)'}
                      </strong>
                      <span>
                        Kaynak: {currentProposal.source ?? 'gemini'} · Güven: {(currentProposal.confidence * 100).toFixed(0)}%
                      </span>
                    </div>
                    <p className="text-[#292524]">{currentProposal.rationale}</p>
                    <div className="font-mono text-[#57534E]">
                      Önerilen Tür: <strong>{currentProposal.suggestedEditorialType}</strong> · Aday Arketipler:{' '}
                      <strong>{currentProposal.recommendedArchetypeIds.join(', ')}</strong>
                    </div>
                    {currentJob?.fallbackReason && (
                      <div className="font-mono text-[11px] text-[#625C56]">
                        Yedekleme nedeni: {currentJob.fallbackReason}
                      </div>
                    )}
                  </div>
                )
              )}

              {/* Loss Accounting Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 py-3 px-4 bg-[#F3EFE6] border border-[#E7E2D8] rounded-md text-xs">
                <div>
                  <span className="text-[#625C56] block">Toplam Blok / Kelime</span>
                  <span className="text-base font-semibold font-mono tabular-nums text-[#1C1917]">
                    {currentArticle.lossAccounting.totalSourceBlocks} blok ·{' '}
                    {currentArticle.lossAccounting.totalWordsExtracted} k.
                  </span>
                </div>
                <div>
                  <span className="text-[#625C56] block">Koruma Durumu</span>
                  <span className="text-base font-semibold font-mono tabular-nums text-[#137A3B]">
                    {currentArticle.lossAccounting.preservedBlocks} tam korundu
                  </span>
                </div>
                <div>
                  <span className="text-[#625C56] block">İnceleme Gerektiren</span>
                  <span className="text-base font-semibold font-mono tabular-nums text-[var(--color-warning-text)]">
                    {currentArticle.lossAccounting.reviewRequiredBlocks} blok
                  </span>
                </div>
                <div>
                  <span className="text-[#625C56] block">Tablo / Dipnot / Medya</span>
                  <span className="text-base font-semibold font-mono tabular-nums text-[#1C1917]">
                    {currentArticle.lossAccounting.tablesDetected} tbl ·{' '}
                    {currentArticle.lossAccounting.footnotesDetected} dipnot ·{' '}
                    {currentArticle.lossAccounting.embeddedMediaCount} görsel
                  </span>
                </div>
              </div>

              {/* Warnings if any */}
              {currentArticle.lossAccounting.warnings.length > 0 && (
                <div className="p-3.5 bg-white border border-[#E7E2D8] rounded-md space-y-1.5 text-xs">
                  <div className="font-semibold text-[#B45309] flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4" />
                    <span>Kayıp Muhasebesi ve Yapısal Uyarılar ({currentArticle.lossAccounting.warnings.length})</span>
                  </div>
                  <ul className="list-disc list-inside text-[#44403C] space-y-1">
                    {currentArticle.lossAccounting.warnings.map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Filter & Search Bar for Segments */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-1 p-1 bg-[#EBE6DF] rounded-md">
                  {(['all', 'headline', 'heading', 'body', 'pullQuote', 'table', 'footnote', 'caption'] as const).map(
                    (roleKey) => (
                      <button
                        key={roleKey}
                        type="button"
                        onClick={() => setRoleFilter(roleKey)}
                        className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                          roleFilter === roleKey
                            ? 'bg-[#FBF9F5] text-[#1C1917] shadow-xs'
                            : 'text-[#57534E] hover:text-[#1C1917]'
                        }`}
                      >
                        {roleKey === 'all' ? 'Tüm Bloklar' : roleKey}
                      </button>
                    )
                  )}
                </div>

                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-[#625C56] absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="search"
                    value={blockSearch}
                    onChange={(e) => setBlockSearch(e.target.value)}
                    placeholder="Blok ID veya metin ara..."
                    aria-label="Blok ID veya metin ara"
                    className="pl-8 pr-3 py-1.5 text-xs bg-white border border-[#D6CEBE] rounded-md text-[#1C1917] focus:outline-none focus:border-[#9A3412]"
                  />
                </div>
              </div>

              {/* Ordered Segments List */}
              <div className="divide-y divide-[#E7E2D8] border border-[#E7E2D8] bg-white rounded-md">
                {filteredSegments.map((seg) => (
                  <div key={seg.sourceBlockId} className="p-4 space-y-1.5 hover:bg-[#FBF9F5]">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono tabular-nums text-[#57534E]">
                      <div className="flex items-center gap-2">
                        <strong className="text-[#1C1917]">{seg.sourceBlockId}</strong>
                        <span aria-hidden="true">·</span>
                        <span>Sıra #{seg.orderIndex + 1}</span>
                        <span aria-hidden="true">·</span>
                        <span className="text-[#9A3412] font-semibold">{seg.role}</span>
                        {seg.styleName && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>Stil: {seg.styleName}</span>
                          </>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {seg.paragraphFormatting?.hasParagraphDefaultBold && (
                          <span className="text-[#1E3A8A]">[Paragraf Varsayılan Kalın]</span>
                        )}
                        {seg.inlineFormatting.hasBold && (
                          <span>
                            [Run Kalın{seg.inlineFormatting.isPartialRunFormatting ? ' (Kısmi)' : ''}]
                          </span>
                        )}
                        {seg.inlineFormatting.hasItalic && (
                          <span>
                            [Run İtalik{seg.inlineFormatting.isPartialRunFormatting ? ' (Kısmi)' : ''}]
                          </span>
                        )}
                        {seg.referencedFootnoteIds?.length > 0 && (
                          <span className="text-[#9A3412] font-semibold">
                            [Dipnot Ref: #{seg.referencedFootnoteIds.join(', #')}]
                          </span>
                        )}
                        {seg.footnoteId && (
                          <span className="text-[#9A3412] font-semibold">
                            [Dipnot #{seg.footnoteId}
                            {seg.parentBlockId ? ` ← ${seg.parentBlockId}` : ' (Bağsız)'}]
                          </span>
                        )}
                        <span>{seg.wordCount} kelime</span>
                        <span aria-hidden="true">·</span>
                        {seg.preservationStatus === 'preserved' ? (
                          <span className="text-[#137A3B] inline-flex items-center gap-1">
                            <CheckCircle2 className="w-3 h-3" /> Korundu
                          </span>
                        ) : (
                          <span className="text-[var(--color-warning-text)] inline-flex items-center gap-1">
                            <AlertTriangle className="w-3 h-3" /> {seg.preservationStatus}
                          </span>
                        )}
                      </div>
                    </div>

                    <p
                      className={`text-[#1C1917] whitespace-pre-wrap ${
                        seg.role === 'headline'
                          ? 'text-lg font-serif-editorial font-semibold'
                          : seg.role === 'heading'
                          ? 'text-base font-semibold'
                          : seg.role === 'pullQuote'
                          ? 'text-base font-serif-editorial italic text-[#44403C]'
                          : seg.role === 'table'
                          ? 'font-mono text-xs bg-[#F7F4EE] p-2.5 rounded border border-[#E7E2D8]'
                          : 'text-sm leading-relaxed'
                      }`}
                    >
                      {seg.text}
                    </p>

                    {seg.revisions && seg.revisions.length > 0 && (
                      <div className="p-2.5 bg-[#FEF3C7] border border-[#F59E0B] rounded text-xs font-mono space-y-1">
                        <div className="font-semibold text-[#92400E]">
                          İzlenen Değişiklikler (Track Changes — Ana Metne Sessizce Birleştirilmedi):
                        </div>
                        {seg.revisions.map((rev, rIdx) => (
                          <div key={rIdx} className="text-[#78350F]">
                            [{rev.type === 'insertion' ? 'EKLEME (w:ins)' : 'SİLME (w:del)'}
                            {rev.author ? ` · ${rev.author}` : ''}]: &quot;{rev.text}&quot;
                          </div>
                        ))}
                      </div>
                    )}

                    {seg.notes.length > 0 && (
                      <div className="text-xs text-[#B45309] font-mono">
                        Not: {seg.notes.join(' | ')}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
