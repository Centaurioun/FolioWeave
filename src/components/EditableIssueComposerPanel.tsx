import React, { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Download, FileText, Layers, Loader2, ShieldCheck } from 'lucide-react';
import {
  ContentSegment,
  IdmlStoryRecord,
  IdmlStyleRecord,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';

export interface ComposerMapping {
  articleId: string;
  sourceBlockId: string;
  storyId: string;
  styleId: string | null;
  characterStyleId?: string | null;
}

export interface EditableIssueComposerPanelProps {
  articles: StructuredArticle[];
  activeStories: IdmlStoryRecord[];
  styles: IdmlStyleRecord[];
  mappings: ComposerMapping[];
  onMappingsChange: (mappings: ComposerMapping[]) => void;
  confirmed: boolean;
  onConfirmationChange: (confirmed: boolean) => void;
  onCompose: (payload: { articleId: string; mappings: ComposerMapping[]; confirmed: true }) => Promise<void> | void;
  status?: 'idle' | 'loading' | 'refused' | 'success' | 'error';
  statusMessage?: string;
  structuralDownloadUrl?: string | null;
  qcDownloadUrl?: string | null;
  nativeDownloadUrl?: string | null;
  disabled?: boolean;
}

const inputClass = 'w-full min-w-0 rounded border border-[#D6CEBE] bg-white px-2.5 py-2 text-sm text-[#1C1917] focus:outline-none focus:ring-2 focus:ring-[#9A3412]';
const panelClass = 'rounded-md border border-[#E7E2D8] bg-[#FBF9F5]';

function blockIsBlocked(block: ContentSegment): boolean {
  return block.preservationStatus !== 'preserved' || block.unsupportedFormattingFlags.length > 0 ||
    block.inlineFormatting.isPartialRunFormatting || block.inlineFormatting.hasLinks || block.inlineFormatting.hasFootnoteRefs ||
    block.role === 'table' || block.role === 'footnote' || block.role === 'unsupported';
}

export const EditableIssueComposerPanel: React.FC<EditableIssueComposerPanelProps> = ({
  articles,
  activeStories,
  styles,
  mappings,
  onMappingsChange,
  confirmed,
  onConfirmationChange,
  onCompose,
  status = 'idle',
  statusMessage,
  structuralDownloadUrl,
  qcDownloadUrl,
  nativeDownloadUrl,
  disabled = false,
}) => {
  const [selectedArticleId, setSelectedArticleId] = useState(articles[0]?.articleId ?? '');
  const selectedArticle = articles.find((article) => article.articleId === selectedArticleId) ?? articles[0];
  const blocks = useMemo(
    () => [...(selectedArticle?.segments ?? [])].sort((a, b) => a.orderIndex - b.orderIndex),
    [selectedArticle]
  );
  const blockedCount = blocks.filter(blockIsBlocked).length;
  const activeEditableStories = activeStories.filter(
    (story) => story.isActive && story.editSafety === 'safe-editable' && story.unsupportedConstructs.length === 0
  );
  const busy = status === 'loading';
  const canCompose = Boolean(
    selectedArticle && blocks.length > 0 && !blockedCount && activeEditableStories.length && confirmed && !busy && !disabled &&
      blocks.every((block) => {
        const mapping = mappings.find((item) => item.articleId === selectedArticle?.articleId && item.sourceBlockId === block.sourceBlockId);
        const hasCharacterFormatting = block.inlineFormatting.hasBold || block.inlineFormatting.hasItalic || block.inlineFormatting.hasUnderline || block.paragraphFormatting?.hasParagraphDefaultBold || block.paragraphFormatting?.hasParagraphDefaultItalic;
        return Boolean(mapping?.storyId && mapping.styleId && (!hasCharacterFormatting || mapping.characterStyleId));
      }) &&
      new Set(blocks.map((block) => mappings.find((mapping) => mapping.articleId === selectedArticle?.articleId && mapping.sourceBlockId === block.sourceBlockId)?.storyId).filter(Boolean)).size === 1
  );

  const updateMapping = (block: ContentSegment, field: 'storyId' | 'styleId' | 'characterStyleId', value: string) => {
    if (!selectedArticle) return;
    const current = mappings.find((mapping) => mapping.articleId === selectedArticle.articleId && mapping.sourceBlockId === block.sourceBlockId);
    const next: ComposerMapping = {
      articleId: selectedArticle.articleId,
      sourceBlockId: block.sourceBlockId,
      storyId: field === 'storyId' ? value : current?.storyId ?? '',
      styleId: field === 'styleId' ? (value || null) : current?.styleId ?? null,
      characterStyleId: field === 'characterStyleId' ? (value || null) : current?.characterStyleId ?? null,
    };
    onMappingsChange([
      ...mappings.filter((mapping) => mapping.articleId !== selectedArticle.articleId || mapping.sourceBlockId !== block.sourceBlockId),
      next,
    ]);
  };

  const handleCompose = () => {
    if (!canCompose) return;
    const articleMappings = blocks.map((block) => mappings.find((mapping) => mapping.articleId === selectedArticle?.articleId && mapping.sourceBlockId === block.sourceBlockId));
    if (articleMappings.some((mapping) => !mapping?.storyId)) return;
    void onCompose({ articleId: selectedArticle!.articleId, mappings: articleMappings as ComposerMapping[], confirmed: true });
  };

  return (
    <section className="space-y-4" aria-labelledby="editable-composer-title">
      <header className="flex flex-col gap-2 border-b border-[#E7E2D8] pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="mb-1 text-xs uppercase tracking-widest text-[#78716C]">Düzenlenebilir sayı oluşturucu</p>
          <h2 id="editable-composer-title" className="font-serif-editorial text-xl font-semibold text-[#1C1917]">Kaynak bloklarını etkin öykülere eşleştir</h2>
          <p className="mt-1 max-w-3xl text-sm text-[#57534E]">Metin sırası ve kaynak karakterleri korunur. Oluşturma, özgün dosyayı değiştirmez; yeni bir yapısal taslak üretir.</p>
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          <span className="rounded border border-[#E7E2D8] bg-white px-2.5 py-1.5 font-medium text-[#57534E]">Yaklaşık yapısal taslak · InDesign renderı değildir</span>
          <span className="rounded border border-[#E7E2D8] bg-white px-2.5 py-1.5 font-medium text-[#57534E]">Yerel InDesign bağlantısı: {nativeDownloadUrl ? 'doğrulama bilgisi mevcut' : 'bağlı değil'}</span>
        </div>
      </header>

      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-3">
        <section className={`${panelClass} space-y-3 p-4`} aria-labelledby="composer-source-heading">
          <h3 id="composer-source-heading" className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]"><FileText className="h-4 w-4 text-[#9A3412]" />1. Kaynak ve bloklar</h3>
          <label className="block text-xs font-semibold text-[#57534E]" htmlFor="composer-article">Makale</label>
          <select id="composer-article" className={inputClass} value={selectedArticle?.articleId ?? ''} onChange={(event) => setSelectedArticleId(event.target.value)} disabled={!articles.length}>
            {articles.map((article) => <option key={article.articleId} value={article.articleId}>{article.title} · {article.sourceFileName}</option>)}
          </select>
          {selectedArticle ? <div className="space-y-2" aria-label="Kaynak blokları">
            <p className="text-xs text-[#78716C]">{blocks.length} blok · kaynak SHA-256 <code className="font-mono-tabular break-all">{selectedArticle.sourceSha256}</code></p>
            {blocks.map((block) => (
              <article key={block.sourceBlockId} className={`rounded border p-3 ${blockIsBlocked(block) ? 'border-[#F59E0B] bg-[#FFFBEB]' : 'border-[#E7E2D8] bg-white'}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <code className="font-mono-tabular text-xs text-[#57534E]">{block.sourceBlockId} · {block.orderIndex + 1}</code>
                  <span className="text-xs font-medium text-[#57534E]">{block.preservationStatus === 'preserved' && !block.unsupportedFormattingFlags.length ? 'Korunuyor' : 'Engelli: inceleme gerekli'}</span>
                </div>
                <p className="mt-2 whitespace-pre-wrap break-words text-sm text-[#1C1917]">{block.text || '(Boş kaynak bloğu)'}</p>
                {(block.unsupportedFormattingFlags.length > 0 || block.revisions.length > 0 || block.referencedFootnoteIds.length > 0) && <p className="mt-2 text-xs text-[#9A3412]">Desteklenmeyen biçim: {block.unsupportedFormattingFlags.join(', ') || 'yok'} · değişiklik: {block.revisions.length} · dipnot: {block.referencedFootnoteIds.length}</p>}
              </article>
            ))}
          </div> : <p className="text-sm text-[#78716C]">Eşleştirilecek makale yok.</p>}
        </section>

        <section className={`${panelClass} space-y-3 p-4`} aria-labelledby="composer-mapping-heading">
          <h3 id="composer-mapping-heading" className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]"><Layers className="h-4 w-4 text-[#9A3412]" />2. Öykü ve stil eşlemesi</h3>
          <p className="text-xs leading-5 text-[#57534E]">Yalnızca görünür belge formalarında etkin ve güvenle düzenlenebilir öyküler seçilebilir. Her kaynak blok için bir öykü seçin.</p>
          {blocks.map((block) => {
            const mapping = mappings.find((item) => item.articleId === selectedArticle?.articleId && item.sourceBlockId === block.sourceBlockId);
            return <fieldset key={block.sourceBlockId} className="space-y-2 rounded border border-[#E7E2D8] bg-white p-3" disabled={blockIsBlocked(block) || disabled || busy}>
              <legend className="px-1 font-mono-tabular text-xs text-[#57534E]">{block.sourceBlockId}</legend>
              <label className="block text-xs font-medium text-[#57534E]" htmlFor={`story-${block.sourceBlockId}`}>Etkin Story</label>
              <select id={`story-${block.sourceBlockId}`} className={inputClass} value={mapping?.storyId ?? ''} onChange={(event) => updateMapping(block, 'storyId', event.target.value)}>
                <option value="">Öykü seçin</option>
                {activeEditableStories.map((story) => <option key={story.storyId} value={story.storyId}>{story.storyTitle || story.storyId} · {story.storyId}</option>)}
              </select>
              <label className="block text-xs font-medium text-[#57534E]" htmlFor={`style-${block.sourceBlockId}`}>Mevcut paragraf stili</label>
              <select id={`style-${block.sourceBlockId}`} className={inputClass} value={mapping?.styleId ?? ''} onChange={(event) => updateMapping(block, 'styleId', event.target.value)}>
                <option value="">Stil seçilmedi</option>
                {styles.filter((style) => style.kind === 'paragraph').map((style) => <option key={style.styleId} value={style.styleId}>{style.name}</option>)}
              </select>
              {(block.inlineFormatting.hasBold || block.inlineFormatting.hasItalic || block.inlineFormatting.hasUnderline || block.paragraphFormatting?.hasParagraphDefaultBold || block.paragraphFormatting?.hasParagraphDefaultItalic) && <>
                <label className="block text-xs font-medium text-[#57534E]" htmlFor={`character-style-${block.sourceBlockId}`}>Mevcut karakter stili</label>
                <select id={`character-style-${block.sourceBlockId}`} className={inputClass} value={mapping?.characterStyleId ?? ''} onChange={(event) => updateMapping(block, 'characterStyleId', event.target.value)}>
                  <option value="">Karakter stili seçin</option>
                  {styles.filter((style) => style.kind === 'character').map((style) => <option key={style.styleId} value={style.styleId}>{style.name}</option>)}
                </select>
              </>}
              {blockIsBlocked(block) && <p className="text-xs font-medium text-[#9A3412]">Bu blok desteklenmiyor veya inceleme bekliyor; eşleme ve oluşturma kapalı.</p>}
            </fieldset>;
          })}
          {!activeEditableStories.length && <p className="rounded border border-[#F59E0B] bg-[#FFFBEB] p-3 text-sm text-[#57534E]">Etkin, düzenlenebilir Story bulunamadı. Orphan ve ana forma öyküleri hedef olarak kullanılamaz.</p>}
        </section>

        <section className={`${panelClass} space-y-3 p-4`} aria-labelledby="composer-review-heading">
          <h3 id="composer-review-heading" className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]"><ShieldCheck className="h-4 w-4 text-[#9A3412]" />3. Onay ve oluşturma</h3>
          <div className="rounded border border-[#E7E2D8] bg-white p-3 text-sm leading-6 text-[#57534E]">
            <p>Kaynak metin yeniden yazılmaz. Oluşturma yalnızca eşlemeleri ve yeni yapısal taslak isteğini gönderir; native InDesign doğrulaması anlamına gelmez.</p>
            {blockedCount > 0 && <p className="mt-2 flex gap-2 text-[#9A3412]"><AlertTriangle className="mt-1 h-4 w-4 shrink-0" />{blockedCount} blok engelli; bu makale için işlem başlatılamaz.</p>}
          </div>
          <label className="flex cursor-pointer items-start gap-2 rounded border border-[#E7E2D8] bg-white p-3 text-sm text-[#1C1917]">
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[#9A3412] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]" checked={confirmed} onChange={(event) => onConfirmationChange(event.target.checked)} disabled={disabled || busy} />
            <span>Eşlemeleri gözden geçirdim; kaynak metnin aynen korunmasını ve yeni bir yapısal taslak oluşturulmasını onaylıyorum.</span>
          </label>
          <button type="button" onClick={handleCompose} disabled={!canCompose} className="flex w-full items-center justify-center gap-2 rounded bg-[#1C1917] px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#292524] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412] disabled:cursor-not-allowed disabled:opacity-50">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Layers className="h-4 w-4" aria-hidden="true" />}{busy ? 'Yapısal taslak oluşturuluyor…' : 'Yapısal taslağı oluştur'}
          </button>
          {!canCompose && !blockedCount && blocks.length > 0 && <p className="text-xs text-[#78716C]">Her kaynak bloğu için bir paragraf stili ve aynı etkin hedef Story seçilmelidir.</p>}
          <div role="status" aria-live="polite" className="min-h-6 text-sm">
            {status === 'loading' && <span className="text-[#57534E]">İstek işleniyor.</span>}
            {status === 'refused' && <span className="flex gap-2 text-[#9A3412]"><AlertTriangle className="h-4 w-4 shrink-0" />İşlem reddedildi{statusMessage ? `: ${statusMessage}` : '.'}</span>}
            {status === 'error' && <span className="flex gap-2 text-[#9A3412]"><AlertTriangle className="h-4 w-4 shrink-0" />Oluşturma başarısız{statusMessage ? `: ${statusMessage}` : '.'}</span>}
            {status === 'success' && <span className="flex gap-2 text-[#15803D]"><CheckCircle2 className="h-4 w-4 shrink-0" />Yapısal taslak hazır{statusMessage ? `: ${statusMessage}` : '.'}</span>}
          </div>
          {status === 'success' && structuralDownloadUrl && <a className="inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]" href={structuralDownloadUrl} download><Download className="h-4 w-4" />Yapısal taslağı indir</a>}
          {status === 'success' && qcDownloadUrl && <a className="ml-2 inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]" href={qcDownloadUrl} download>QC raporunu indir</a>}
          {status === 'success' && nativeDownloadUrl && <a className="ml-2 inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]" href={nativeDownloadUrl} download>Yerel InDesign çıktısını indir</a>}
          {status === 'success' && !nativeDownloadUrl && <p className="text-xs text-[#78716C]">Yerel InDesign doğrulanmış çıktısı üretilmedi; yalnızca varsa yapısal taslak indirilebilir.</p>}
        </section>
      </div>
    </section>
  );
};
