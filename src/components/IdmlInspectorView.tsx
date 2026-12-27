import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileArchive,
  FileText,
  Layers,
  Search,
} from 'lucide-react';
import { FileUploadButton } from './FileUploadButton.tsx';
import {
  IdmlInspectionReport,
  UploadedFileRecord,
} from '../../packages/contracts/src/index.ts';
import { buildIdmlSpreadPreview } from '../../packages/idml-core/src/structural-preview.ts';

interface IdmlInspectorViewProps {
  files: UploadedFileRecord[];
  idmlReports: Record<string, IdmlInspectionReport>;
  selectedFileId: string | null;
  onSelectFile: (fileId: string) => void;
  onUploadFile: (file: File) => Promise<void>;
  onLoadFixture: (fixtureKey: string) => Promise<void>;
  isBusy: boolean;
  totalFilesCount?: number;
  hasMoreFiles?: boolean;
  isLoadingMoreFiles?: boolean;
  onLoadMoreFiles?: () => Promise<void>;
  hydratingFileId?: string | null;
}

export const IdmlInspectorView: React.FC<IdmlInspectorViewProps> = ({
  files,
  idmlReports,
  selectedFileId,
  onSelectFile,
  onUploadFile,
  onLoadFixture,
  isBusy,
  totalFilesCount,
  hasMoreFiles = false,
  isLoadingMoreFiles = false,
  onLoadMoreFiles,
  hydratingFileId = null,
}) => {
  const [activeTab, setActiveTab] = useState<'preview' | 'stories' | 'frames' | 'styles' | 'manifest' | 'findings'>('preview');
  const [searchQuery, setSearchQuery] = useState('');
  const [storyFilter, setStoryFilter] = useState<'all' | 'active' | 'orphan'>('all');
  const [previewSpreadId, setPreviewSpreadId] = useState<string | null>(null);

  const archiveFiles = useMemo(
    () => files.filter((f) => f.kind === 'idml' || f.kind === 'pdf' || f.kind === 'unsupported'),
    [files]
  );

  const currentFile = useMemo(
    () => archiveFiles.find((f) => f.fileId === selectedFileId) ?? archiveFiles[0] ?? null,
    [archiveFiles, selectedFileId]
  );

  const currentReport = currentFile ? idmlReports[currentFile.fileId] : undefined;

  const filteredStories = useMemo(() => {
    if (!currentReport) return [];
    return currentReport.stories.filter((s) => {
      if (storyFilter === 'active' && !s.isActive) return false;
      if (storyFilter === 'orphan' && s.isActive) return false;
      if (!searchQuery.trim()) return true;
      const q = searchQuery.toLowerCase();
      return (
        s.storyId.toLowerCase().includes(q) ||
        (s.storyTitle ?? '').toLowerCase().includes(q) ||
        s.sampleExcerpt.toLowerCase().includes(q) ||
        s.referencedByFrameIds.some((fid) => fid.toLowerCase().includes(q))
      );
    });
  }, [currentReport, searchQuery, storyFilter]);

  const filteredFrames = useMemo(() => {
    if (!currentReport) return [];
    return currentReport.textFrames.filter((tf) => {
      if (!searchQuery.trim()) return true;
      const q = searchQuery.toLowerCase();
      return (
        tf.frameId.toLowerCase().includes(q) ||
        (tf.parentStoryId ?? '').toLowerCase().includes(q) ||
        tf.spreadId.toLowerCase().includes(q) ||
        (tf.pageName ?? '').toLowerCase().includes(q)
      );
    });
  }, [currentReport, searchQuery]);

  const handleDownloadReportJson = (report: IdmlInspectionReport) => {
    const blob = new Blob([JSON.stringify(report, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `idml-inspection-${report.fileName}-${report.sha256.slice(0, 8)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-8">
      {/* Header & Upload Bar */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-6 pb-6 border-b border-[#E7E2D8]">
        <div>
          <p className="text-xs uppercase tracking-widest text-[#625C56] mb-1">
            02. Dergi Arşivi ve Yapısal IDML Denetçisi
          </p>
          <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
            Kaynak Sayı Paketleri ve Öykü-Çerçeve Bağlantıları
          </h1>
          <p className="text-sm text-[#57534E] mt-1 max-w-2xl">
            İçe aktarılan gerçek <code className="font-mono text-xs">.idml</code> arşivlerinin ZIP manifestosu, aktif <code className="font-mono text-xs">ParentStory</code> eşleşmeleri, yetim öykü (<code className="font-mono text-xs">Self=&quot;uc29&quot;</code> vb.) uyarıları ve stil envanteri.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <FileUploadButton
            label="IDML veya Kaynak PDF Yükle"
            accept=".idml,.pdf,.indd,.zip"
            disabled={isBusy}
            onSelectFile={onUploadFile}
          />

          <button
            type="button"
            disabled={isBusy}
            onClick={() => void onLoadFixture('broken-ref.idml')}
            className="px-3.5 py-2 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            Kırık Referanslı IDML Test Et
          </button>
        </div>
      </div>

      {/* Main Split Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Column: Archive File List */}
        <div className="lg:col-span-4 border border-[#E7E2D8] bg-[#FBF9F5] rounded-md divide-y divide-[#E7E2D8]">
          <div className="px-4 py-3 flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
              Arşiv Dosyaları (
              {totalFilesCount && totalFilesCount > files.length
                ? `${archiveFiles.length} / ${totalFilesCount}`
                : archiveFiles.length}
              )
            </span>
            <span className="text-xs text-[#625C56] font-mono tabular-nums">SHA-256 Korumalı</span>
          </div>

          {archiveFiles.length === 0 ? (
            <div className="p-6 text-sm text-[#57534E]">
              Henüz içe aktarılmış bir IDML veya PDF dosyası yok. Yukarıdan dosya yükleyebilir veya sentetik test fikstürü çalıştırabilirsiniz.
            </div>
          ) : (
            archiveFiles.map((file) => {
              const isSelected = currentFile?.fileId === file.fileId;
              const rep = idmlReports[file.fileId];
              return (
                <button
                  key={file.fileId}
                  type="button"
                  onClick={() => onSelectFile(file.fileId)}
                  className={`w-full text-left p-4 transition-colors ${
                    isSelected ? 'bg-[#F0ECE1]' : 'hover:bg-[#F5F1E8]'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      {file.kind === 'idml' ? (
                        <FileArchive className="w-4 h-4 text-[#9A3412] shrink-0" />
                      ) : (
                        <FileText className="w-4 h-4 text-[#1E3A8A] shrink-0" />
                      )}
                      <span className="text-sm font-semibold text-[#1C1917] truncate">
                        {file.originalName}
                      </span>
                    </div>
                  </div>

                  {/* Clean unboxed metadata per Zero-Pill Discipline */}
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-[#57534E] font-mono tabular-nums">
                    <span>{file.kind.toUpperCase()}</span>
                    <span aria-hidden="true">·</span>
                    <span>{(file.sizeBytes / 1024).toFixed(1)} KB</span>
                    <span aria-hidden="true">·</span>
                    <span>SHA:{file.sha256.slice(0, 8)}</span>
                    {file.isSampleData && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-[#9A3412] font-semibold">ÖRNEK VERİ</span>
                      </>
                    )}
                  </div>

                  <div className="mt-1.5 text-xs text-[#44403C]">
                    Durum: <strong className="font-medium">{file.status}</strong>
                    {rep && (
                      <span>
                        {' '}
                        · {rep.counts.storiesActive} aktif öykü / {rep.counts.storiesOrphan} yetim öykü ·{' '}
                        {rep.counts.textFrames} çerçeve
                      </span>
                    )}
                  </div>
                </button>
              );
            })
          )}

          {hasMoreFiles && onLoadMoreFiles && (
            <div className="p-3 bg-[#FBF9F5]">
              <button
                type="button"
                disabled={isLoadingMoreFiles}
                onClick={() => void onLoadMoreFiles()}
                className="w-full px-3 py-2 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded transition-colors disabled:opacity-60"
              >
                {isLoadingMoreFiles ? 'Daha fazla dosya yükleniyor…' : 'Daha Fazla Dosya Yükle'}
              </button>
            </div>
          )}
        </div>

        {/* Right Column: Detailed Structural Inspector */}
        <div className="lg:col-span-8 border border-[#E7E2D8] bg-[#FBF9F5] rounded-md p-6">
          {!currentFile ? (
            <div className="py-12 text-center text-sm text-[#57534E]">
              Denetlemek için sol listeden bir arşiv dosyası seçin.
            </div>
          ) : currentFile.kind === 'pdf' ? (
            <div className="space-y-4">
              <div className="flex items-center justify-between border-b border-[#E7E2D8] pb-4">
                <div>
                  <p className="text-xs uppercase tracking-widest text-[#1E3A8A]">
                    Kaynak PDF Provası (Source Proof)
                  </p>
                  <h2 className="text-lg font-semibold text-[#1C1917] mt-0.5">
                    {currentFile.originalName}
                  </h2>
                  <p className="text-xs text-[#57534E] font-mono tabular-nums mt-1">
                    SHA-256: {currentFile.sha256} · {(currentFile.sizeBytes / 1024).toFixed(2)} KB
                  </p>
                </div>
                <a
                  href={`/api/files/${encodeURIComponent(currentFile.fileId)}/download`}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#1C1917] border border-[#D6CEBE] rounded-md hover:bg-[#EBE6DF] whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Kaynak PDF İndir</span>
                </a>
              </div>
              <p className="text-sm text-[#44403C]">
                Bu dosya kullanıcı/arşiv tarafından sağlanan görsel referans provasıdır (Source Proof). Düzenlenebilir yapısal kaynak olarak kullanılmaz; <strong>Mizanpaj Çalışma Alanı</strong> sekmesinde yan yana görsel referans olarak incelenebilir.
              </p>
            </div>
          ) : hydratingFileId === currentFile.fileId &&
            (!currentReport ||
              (currentReport.spreads.length === 0 &&
                currentReport.stories.length === 0 &&
                (currentReport.counts.spreads > 0 || currentReport.counts.storiesTotal > 0))) ? (
            <div role="status" className="py-12 text-center text-sm text-[#57534E]">
              Yapısal IDML raporu detayları yükleniyor…
            </div>
          ) : !currentReport ? (
            <div className="space-y-3">
              <h2 className="text-lg font-semibold text-[#9A3412]">
                Yapısal IDML Raporu Mevcut Değil ({currentFile.status})
              </h2>
              <p className="text-sm text-[#44403C]">{currentFile.statusMessage}</p>
            </div>
          ) : (
            <div className="space-y-6">
              {/* Report Top Header */}
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4 border-b border-[#E7E2D8] pb-4">
                <div>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-[#57534E] font-mono tabular-nums">
                    <span>DOM Sürümü: {currentReport.idmlVersion ?? 'Bilinmiyor'}</span>
                    <span aria-hidden="true">·</span>
                    <span>Parmak İzi: {currentReport.documentFingerprint}</span>
                    {currentReport.isSampleData && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-[#9A3412] font-semibold">ÖRNEK VERİ (Sentetik Fikstür)</span>
                      </>
                    )}
                  </div>
                  <h2 className="text-xl font-serif-editorial font-semibold text-[#1C1917] mt-1">
                    {currentReport.fileName}
                  </h2>
                  <p className="text-xs font-mono tabular-nums text-[#625C56] mt-1 break-all">
                    SHA-256: {currentReport.sha256}
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleDownloadReportJson(currentReport)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded-md transition-colors whitespace-nowrap shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Denetim JSON İndir</span>
                  </button>
                </div>
              </div>

              {/* Metrics Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 py-3 px-4 bg-[#F3EFE6] border border-[#E7E2D8] rounded-md text-xs">
                <div>
                  <span className="text-[#625C56] block">Forma / Sayfa</span>
                  <span className="text-sm font-semibold font-mono tabular-nums text-[#1C1917]">
                    {currentReport.counts.spreads} forma · {currentReport.counts.pages} s.
                  </span>
                </div>
                <div>
                  <span className="text-[#625C56] block">Aktif / Yetim Öykü</span>
                  <span className="text-sm font-semibold font-mono tabular-nums text-[#1C1917]">
                    {currentReport.counts.storiesActive} aktif ·{' '}
                    <span className={currentReport.counts.storiesOrphan > 0 ? 'text-[var(--color-warning-text)]' : ''}>
                      {currentReport.counts.storiesOrphan} yetim
                    </span>
                  </span>
                </div>
                <div>
                  <span className="text-[#625C56] block">Çerçeveler</span>
                  <span className="text-sm font-semibold font-mono tabular-nums text-[#1C1917]">
                    {currentReport.counts.textFrames} metin · {currentReport.counts.imageFrames} görsel
                  </span>
                </div>
                <div>
                  <span className="text-[#625C56] block">Stil & Renk</span>
                  <span className="text-sm font-semibold font-mono tabular-nums text-[#1C1917]">
                    {currentReport.counts.paragraphStyles} P · {currentReport.counts.characterStyles} K ·{' '}
                    {currentReport.counts.swatches} renk
                  </span>
                </div>
              </div>

              {/* Interactive Segmented Tabs & Search */}
              <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
                <div className="inline-flex flex-wrap items-center gap-1 p-1 bg-[#EBE6DF] rounded-md self-start">
                  {(
                    [
                      { id: 'preview', label: 'Yapısal Önizleme' },
                      { id: 'stories', label: `Öyküler (${currentReport.stories.length})` },
                      { id: 'frames', label: `Metin Çerçeveleri (${currentReport.textFrames.length})` },
                      { id: 'styles', label: `Stiller (${currentReport.styles.length})` },
                      { id: 'manifest', label: `ZIP Manifest (${currentReport.zipManifest.length})` },
                      { id: 'findings', label: `Bulgular (${currentReport.findings.length})` },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setActiveTab(tab.id)}
                      className={`px-2.5 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                        activeTab === tab.id
                          ? 'bg-[#FBF9F5] text-[#1C1917] shadow-xs'
                          : 'text-[#57534E] hover:text-[#1C1917]'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                {(activeTab === 'stories' || activeTab === 'frames') && (
                  <div className="relative shrink-0">
                    <Search className="w-3.5 h-3.5 text-[#625C56] absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="search"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Story Self, Frame ID veya metin ara..."
                      aria-label="Story Self, Frame ID veya metin ara"
                      className="w-full sm:w-56 pl-8 pr-3 py-1.5 text-xs bg-white border border-[#D6CEBE] rounded-md text-[#1C1917] focus:outline-none focus:border-[#9A3412]"
                    />
                  </div>
                )}
              </div>

              {activeTab === 'preview' && (() => {
                const documentSpreads = currentReport.spreads.filter((spread) => spread.spreadType === 'document-spread');
                const selectedSpreadId = documentSpreads.some((spread) => spread.spreadId === previewSpreadId)
                  ? previewSpreadId!
                  : documentSpreads[0]?.spreadId;
                const preview = selectedSpreadId ? buildIdmlSpreadPreview(currentReport, selectedSpreadId) : null;
                return (
                  <section className="space-y-4" aria-label="Yaklaşık IDML yapısal önizlemesi">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h3 className="text-sm font-semibold text-[#1C1917]">Forma yerleşim iskeleti</h3>
                        <p className="mt-1 text-xs text-[#625C56]">{currentReport.fileName} · {currentReport.sha256.slice(0, 16)}… · yaklaşık yapısal IDML önizlemesi</p>
                      </div>
                      {documentSpreads.length > 1 && (
                        <label className="text-xs text-[#57534E] flex items-center gap-2">
                          Forma
                          <select
                            value={selectedSpreadId ?? ''}
                            onChange={(event) => setPreviewSpreadId(event.target.value)}
                            className="px-2.5 py-1.5 text-xs bg-white border border-[#D6CEBE] rounded-md text-[#1C1917]"
                          >
                            {documentSpreads.map((spread) => <option key={spread.spreadId} value={spread.spreadId}>{spread.spreadId} · {spread.pageCount} sayfa</option>)}
                          </select>
                        </label>
                      )}
                    </div>
                    {preview ? (
                      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_260px] gap-4 items-start">
                        <div className="bg-[#D8D2C8] border border-[#C9C1B5] rounded-md p-4 sm:p-6 overflow-hidden">
                          <div
                            className="relative mx-auto w-full max-w-3xl bg-white shadow-sm border border-[#C7C1B8] overflow-hidden"
                            style={{ aspectRatio: String(preview.aspectRatio) }}
                            role="img"
                            aria-label={`${preview.spreadId} için yaklaşık yerleşim önizlemesi`}
                          >
                            {preview.items.map((item) => (
                              <div
                                key={`${item.kind}-${item.id}`}
                                title={`${item.id}${item.storyId ? ` · Story ${item.storyId}` : ''}${item.pageName ? ` · Sayfa ${item.pageName}` : ''} · ${item.confidence}`}
                                className={`absolute overflow-hidden border ${item.kind === 'text' ? 'border-[#9A3412] bg-[#F5E7DC]/80' : 'border-[#1E3A8A] bg-[#DBEAFE]/75'} ${!item.visible ? 'opacity-30 border-dashed' : ''} ${item.confidence === 'nested-group-approximate' || item.confidence === 'ambiguous' ? 'border-dashed' : ''}`}
                                style={{ left: `${item.x}%`, top: `${item.y}%`, width: `${item.width}%`, height: `${item.height}%` }}
                                aria-label={`${item.kind === 'text' ? 'Metin' : 'Görsel'} ${item.id}`}
                              >
                                <span className="block px-1 py-0.5 text-[9px] sm:text-[10px] leading-tight text-[#1C1917] font-mono truncate">{item.storyId ? `${item.storyId} · ` : ''}{item.id}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                        <aside className="space-y-3 text-xs text-[#57534E]">
                          <div className="border border-[#E7E2D8] rounded-md p-3 bg-white">
                            <p className="font-semibold text-[#1C1917]">{preview.spreadId}</p>
                            <p className="mt-1">{preview.items.length} ölçülebilir çerçeve · {preview.items.filter((item) => item.kind === 'text').length} metin · {preview.items.filter((item) => item.kind === 'image').length} görsel</p>
                          </div>
                          <p className="leading-relaxed">Bu çizim IDML koordinatlarından oluşturulmuş yapısal bir taslaktır. InDesign görüntülemesi, tipografi, taşma veya baskı provası değildir.</p>
                          <div className="flex flex-wrap gap-x-4 gap-y-1">
                            <span className="inline-flex items-center gap-1.5"><i className="w-3 h-3 border border-[#9A3412] bg-[#F5E7DC]" />Metin</span>
                            <span className="inline-flex items-center gap-1.5"><i className="w-3 h-3 border border-[#1E3A8A] bg-[#DBEAFE]" />Görsel</span>
                            <span className="inline-flex items-center gap-1.5"><i className="w-3 h-3 border border-dashed border-[#78716C]" />Yaklaşık / gizli</span>
                          </div>
                        </aside>
                      </div>
                    ) : (
                      <div className="border border-dashed border-[#D6CEBE] rounded-md p-8 text-center text-sm text-[#57534E]">Bu formadaki çerçeveler için güvenilir koordinat bulunamadı; önizleme çizilmedi.</div>
                    )}
                  </section>
                );
              })()}

              {/* Tab 1: Stories Table */}
              {activeTab === 'stories' && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between text-xs text-[#57534E]">
                    <span>
                      Görünür bir <code className="font-mono">TextFrame</code> tarafından referans alınmayan öyküler <strong>Yetim Öykü (Orphan)</strong> olarak işaretlenir ve içerik değiştirme işlemlerinde engellenir.
                    </span>
                    <div className="flex items-center gap-1 shrink-0">
                      {(['all', 'active', 'orphan'] as const).map((fKey) => (
                        <button
                          key={fKey}
                          type="button"
                          onClick={() => setStoryFilter(fKey)}
                          className={`px-2.5 py-1 rounded text-xs font-medium whitespace-nowrap shrink-0 ${
                            storyFilter === fKey
                              ? 'bg-[#1C1917] text-white'
                              : 'bg-[#EBE6DF] text-[#57534E] hover:text-[#1C1917]'
                          }`}
                        >
                          {fKey === 'all' ? 'Tümü' : fKey === 'active' ? 'Yalnızca Aktif' : 'Yalnızca Yetim'}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="overflow-x-auto border border-[#E7E2D8] rounded-md">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="bg-[#F3EFE6] border-b border-[#E7E2D8] text-[#57534E]">
                          <th className="py-2.5 px-2.5 font-semibold whitespace-nowrap">Story Self</th>
                          <th className="py-2.5 px-2.5 font-semibold whitespace-nowrap">Durum</th>
                          <th className="py-2.5 px-2.5 font-semibold whitespace-nowrap">Çerçeve (TextFrame)</th>
                          <th className="py-2.5 px-2.5 font-semibold text-right whitespace-nowrap">Kelime</th>
                          <th className="py-2.5 px-2.5 font-semibold">İçerik Önizlemesi & Stiller</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E7E2D8] bg-white">
                        {filteredStories.map((story) => (
                          <tr key={story.storyId} className="hover:bg-[#FBF9F5]">
                            <td className="py-2.5 px-2.5 font-mono tabular-nums font-semibold text-[#1C1917] align-top whitespace-nowrap">
                              {story.storyId}
                              <div className="text-[11px] font-normal text-[#625C56]">{story.filePath}</div>
                            </td>
                            <td className="py-2.5 px-2.5 align-top whitespace-nowrap">
                              {story.isActive ? (
                                <div className="space-y-0.5">
                                  <span className="inline-flex items-center gap-1 text-[#137A3B] font-medium">
                                    <CheckCircle2 className="w-3.5 h-3.5" />
                                    Aktif
                                  </span>
                                  <div className="text-[11px] font-mono text-[#57534E]">
                                    {story.editSafety}
                                  </div>
                                </div>
                              ) : story.storyContext === 'master-spread-only' ? (
                                <div className="space-y-0.5">
                                  <span className="inline-flex items-center gap-1 text-[#1E3A8A] font-medium">
                                    <AlertTriangle className="w-3.5 h-3.5" />
                                    MasterSpread (Kalıp)
                                  </span>
                                  <div className="text-[11px] font-mono text-[#625C56]">
                                    {story.editSafety}
                                  </div>
                                </div>
                              ) : story.storyContext === 'hidden-only' ? (
                                <div className="space-y-0.5">
                                  <span className="inline-flex items-center gap-1 text-[#B45309] font-medium">
                                    <AlertTriangle className="w-3.5 h-3.5" />
                                    Gizli çerçeve
                                  </span>
                                  <div className="text-[11px] font-mono text-[#625C56]">
                                    {story.editSafety}
                                  </div>
                                </div>
                              ) : (
                                <div className="space-y-0.5">
                                  <span className="inline-flex items-center gap-1 text-[#B45309] font-medium">
                                    <AlertTriangle className="w-3.5 h-3.5" />
                                    Yetim (Orphan)
                                  </span>
                                  <div className="text-[11px] font-mono text-[#625C56]">
                                    {story.editSafety}
                                  </div>
                                </div>
                              )}
                            </td>
                            <td className="py-2.5 px-2.5 font-mono tabular-nums text-[#44403C] align-top whitespace-nowrap">
                              {story.referencedByFrameIds.length > 0
                                ? story.referencedByFrameIds.join(' -> ')
                                : story.referencedByMasterFrameIds?.length > 0
                                ? `Master: ${story.referencedByMasterFrameIds.join(' -> ')}`
                                : 'Bağlı değil'}
                            </td>
                            <td className="py-2.5 px-2.5 font-mono tabular-nums text-right text-[#44403C] align-top whitespace-nowrap">
                              {story.wordCount} k.
                            </td>
                            <td className="py-2.5 px-2.5 text-[#1C1917] align-top">
                              <p className="line-clamp-2 text-xs text-[#292524]">
                                {story.sampleExcerpt || '(Boş öykü)'}
                              </p>
                              <div className="mt-1 text-[11px] text-[#625C56] font-mono break-all">
                                Stiller: {story.appliedParagraphStyles.join(', ') || 'Yok'}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Tab 2: TextFrames Table */}
              {activeTab === 'frames' && (
                <div className="overflow-x-auto border border-[#E7E2D8] rounded-md">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-[#F3EFE6] border-b border-[#E7E2D8] text-[#57534E]">
                        <th className="py-2.5 px-3 font-semibold">TextFrame Self</th>
                        <th className="py-2.5 px-3 font-semibold">Forma / Sayfa</th>
                        <th className="py-2.5 px-3 font-semibold">ParentStory Bağlantısı</th>
                        <th className="py-2.5 px-3 font-semibold">Zincir (Prev / Next)</th>
                        <th className="py-2.5 px-3 font-semibold text-right">Geometri (Üst Sol Alt Sağ)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E7E2D8] bg-white">
                      {filteredFrames.map((tf) => (
                        <tr key={tf.frameId} className="hover:bg-[#FBF9F5]">
                          <td className="py-2.5 px-3 font-mono tabular-nums font-semibold text-[#1C1917]">
                            {tf.frameId}
                            {tf.nestingDepth > 0 && (
                              <div className="text-[11px] font-normal text-[#9A3412]">
                                Grup: {tf.parentGroupId} (Derinlik: {tf.nestingDepth})
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-3 font-mono tabular-nums text-[#44403C]">
                            {tf.spreadId} ({tf.spreadType === 'master-spread' ? 'Master' : 'Belge'}) · Sayfa {tf.pageName ?? '-'}
                          </td>
                          <td className="py-2.5 px-3 font-mono tabular-nums">
                            {tf.parentStoryId ? (
                              tf.parentStoryResolved ? (
                                <span className="text-[#137A3B] font-medium">
                                  {tf.parentStoryId} (Doğrulandı)
                                </span>
                              ) : (
                                <span className="text-[#DC2626] font-semibold">
                                  {tf.parentStoryId} (KIRIK REFERANS!)
                                </span>
                              )
                            ) : (
                              <span className="text-[#625C56]">Boş Çerçeve</span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 font-mono tabular-nums text-[#57534E]">
                            {tf.previousFrameId ?? 'n'} → {tf.nextFrameId ?? 'n'}
                          </td>
                          <td className="py-2.5 px-3 font-mono tabular-nums text-right text-[#57534E]">
                            {tf.bounds
                              ? `${tf.bounds.top}, ${tf.bounds.left}, ${tf.bounds.bottom}, ${tf.bounds.right}`
                              : 'Belirtilmemiş'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Tab 3: Styles Inventory */}
              {activeTab === 'styles' && (
                <div className="space-y-4">
                  <div className="text-xs text-[#57534E]">
                    Tanımlı Yazı Tipleri: <strong className="font-mono">{currentReport.fonts.join(' · ') || 'Yok'}</strong> · Renk Paleti (Swatches): <strong className="font-mono">{currentReport.swatches.join(' · ') || 'Yok'}</strong>
                  </div>
                  <div className="overflow-x-auto border border-[#E7E2D8] rounded-md">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead>
                        <tr className="bg-[#F3EFE6] border-b border-[#E7E2D8] text-[#57534E]">
                          <th className="py-2.5 px-3 font-semibold">Özgün Stil Kimliği (Self)</th>
                          <th className="py-2.5 px-3 font-semibold">Tür</th>
                          <th className="py-2.5 px-3 font-semibold">Yazı Tipi Ailesi</th>
                          <th className="py-2.5 px-3 font-semibold text-right">Punto / Satır Aralığı</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E7E2D8] bg-white">
                        {currentReport.styles.map((st) => (
                          <tr key={st.styleId} className="hover:bg-[#FBF9F5]">
                            <td className="py-2 px-3 font-mono tabular-nums text-[#1C1917]">{st.styleId}</td>
                            <td className="py-2 px-3 text-[#57534E]">{st.kind}</td>
                            <td className="py-2 px-3 text-[#44403C]">{st.fontFamily ?? '—'}</td>
                            <td className="py-2 px-3 font-mono tabular-nums text-right text-[#44403C]">
                              {st.pointSize ? `${st.pointSize} pt` : '—'} / {st.leading ?? '—'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Tab 4: ZIP Manifest */}
              {activeTab === 'manifest' && (
                <div className="overflow-x-auto border border-[#E7E2D8] rounded-md">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-[#F3EFE6] border-b border-[#E7E2D8] text-[#57534E]">
                        <th className="py-2.5 px-3 font-semibold">Arşiv İçi Yol (Path)</th>
                        <th className="py-2.5 px-3 font-semibold">Kategori</th>
                        <th className="py-2.5 px-3 font-semibold text-right">Açılmış Boyut</th>
                        <th className="py-2.5 px-3 font-semibold text-right">Sıkıştırma Oranı</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E7E2D8] bg-white">
                      {currentReport.zipManifest.map((entry) => (
                        <tr key={entry.path} className="hover:bg-[#FBF9F5]">
                          <td className="py-2 px-3 font-mono text-[#1C1917]">{entry.path}</td>
                          <td className="py-2 px-3 text-[#57534E]">{entry.category}</td>
                          <td className="py-2 px-3 font-mono tabular-nums text-right text-[#44403C]">
                            {entry.uncompressedBytes} B
                          </td>
                          <td className="py-2 px-3 font-mono tabular-nums text-right text-[#57534E]">
                            {entry.compressionRatio}:1
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Tab 5: Validation Findings */}
              {activeTab === 'findings' && (
                <div className="space-y-3">
                  {currentReport.findings.length === 0 ? (
                    <div className="p-4 bg-white border border-[#E7E2D8] rounded-md text-xs text-[#137A3B] flex items-center gap-2">
                      <CheckCircle2 className="w-4 h-4" />
                      <span>Bu IDML arşivinde kırık referans veya yetim öykü tespit edilmedi.</span>
                    </div>
                  ) : (
                    currentReport.findings.map((f) => (
                      <div
                        key={f.findingId}
                        className="p-3.5 bg-white border border-[#E7E2D8] rounded-md flex items-start gap-3 text-xs"
                      >
                        <AlertTriangle
                          className={`w-4 h-4 shrink-0 mt-0.5 ${
                            f.severity === 'error'
                              ? 'text-[#DC2626]'
                              : f.severity === 'warning'
                              ? 'text-[#D97706]'
                              : 'text-[#1E3A8A]'
                          }`}
                        />
                        <div className="space-y-1">
                          <div className="font-mono text-[#1C1917] font-semibold">
                            [{f.severity.toUpperCase()}] {f.code}
                            {f.targetId ? ` · Hedef: ${f.targetId}` : ''}
                            {f.filePath ? ` · Dosya: ${f.filePath}` : ''}
                          </div>
                          <p className="text-[#44403C]">{f.message}</p>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
