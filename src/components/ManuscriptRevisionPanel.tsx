import React, { useEffect, useRef, useState } from 'react';
import type { ArticleSummary, StructuredArticle } from '../../packages/contracts/src/index.ts';
import type { compareManuscripts } from '../server/manuscript-revisions.ts';
import { apiFetch } from '../lib/local-api-token.ts';

type Comparison = Awaited<ReturnType<typeof compareManuscripts>>;
type Page = Comparison & { total: number; offset: number };
const kinds = {
  inserted: 'Eklendi', removed: 'Çıkarıldı', changed_range: 'Değişti veya taşındı',
  formatting: 'Biçim veya stil farklı',
};

function range(start: number, count: number) {
  if (!count) return '—';
  return count === 1 ? String(start) : start + '–' + (start + count - 1);
}

export function ManuscriptRevisionPanel({ projectId, original, articles }: {
  projectId: string;
  original: StructuredArticle | ArticleSummary;
  articles: Array<StructuredArticle | ArticleSummary>;
}) {
  const [ranges, setRanges] = useState<number[]>([]);
  const [notice, setNotice] = useState('');
  const [preview, setPreview] = useState<{ digest: string;
    excerpts: { position: number; beforeCount: number; afterCount: number; previous: string; replacement: string }[] } | null>(null);
  const [selected, setSelected] = useState('');
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  const revised = articles.find(article => article.articleId === selected);
  async function prepareCopy(approve: boolean) {
    if (!revised || operation.current || !ranges.length || (approve && !preview)) return;
    const request = new AbortController();
    operation.current = request;
    setBusy(true);
    setNotice('');
    try {
      const response = await apiFetch('/api/word-revision-copy', {
        method: 'POST', signal: request.signal, cache: 'no-store', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, original: { fileId: original.sourceFileId, sourceSha256: original.sourceSha256 },
          revised: { fileId: revised.sourceFileId, sourceSha256: revised.sourceSha256 },
          ranges, approvedDigest: approve ? preview?.digest : undefined }),
      });
      if (response.status === 401) { setNotice('Bu işlem için yerel tarayıcı eşleştirmesi gerekli.'); return; }
      if (!response.ok) throw new Error('MANUAL_REVIEW');
      if (!approve) {
        const data = await response.json();
        if (data.kind !== 'preview' || !/^[a-f0-9]{64}$/.test(data.digest) || !Array.isArray(data.excerpts)) throw new Error();
        setPreview(data);
        return;
      }
      const bytes = await response.arrayBuffer();
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
        b => b.toString(16).padStart(2, '0')).join('');
      if (request.signal.aborted || hash !== response.headers.get('X-Artifact-SHA256') ||
          response.headers.get('X-Validation-Status') !== 'structural') throw new Error();
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }));
      link.download = 'revision-' + hash.slice(0, 16) + '.docx';
      document.body.appendChild(link);
      try { link.click(); } finally { link.remove(); window.setTimeout(() => URL.revokeObjectURL(link.href), 60000); }
      setNotice('Yeni kopyanın indirmesi başladı. Word’de kontrol ettikten sonra ayrı bir kaynak olarak ekleyebilirsiniz.');
      setRanges([]);
      setPreview(null);
    } catch {
      setPreview(null);
      if (!request.signal.aborted) setNotice('Seçim güvenle aktarılamadı. Özel öğeleri, stil farklarını ve paragraf sayılarını Word’de inceleyin.');
    } finally {
      operation.current = null;
      if (!request.signal.aborted) setBusy(false);
    }
  }
  async function compare(offset: number) {
    if (!revised || operation.current) return;
    const request = new AbortController();
    operation.current = request;
    setBusy(true);
    setError(false);
    try {
      const query = new URLSearchParams({
        original: original.sourceFileId, originalSha: original.sourceSha256,
        revised: revised.sourceFileId, revisedSha: revised.sourceSha256, offset: String(offset),
      });
      const response = await apiFetch('/api/projects/' + encodeURIComponent(projectId) +
        '/manuscript-comparison?' + query, { cache: 'no-store', signal: request.signal });
      if (!response.ok) throw new Error('COMPARISON_FAILED');
      const result: Page = await response.json();
      if (!request.signal.aborted) setPage(result);
    } catch {
      if (!request.signal.aborted) {
        setPage(null);
        setError(true);
      }
    } finally {
      operation.current = null;
      if (!request.signal.aborted) setBusy(false);
    }
  }
  return <details className="border rounded-md border-[#D6CEBE] p-4 text-sm space-y-3">
    <summary className="font-semibold cursor-pointer">Yeni Word sürümüyle karşılaştır</summary>
    <p>Önceki sürüm · <bdi>{original.sourceFileName}</bdi></p>
    <div className="flex flex-wrap gap-3 items-center">
      <label className="min-w-0">Yeni sürüm
        <select className="block border rounded p-2 max-w-full" value={selected} disabled={busy}
          onChange={event => { setSelected(event.target.value); setRanges([]); setPreview(null); setNotice(''); setPage(null); setError(false); }}>
          <option value="">Bir yazı seçin</option>
          {articles.filter(a => a.articleId !== original.articleId).map(a =>
            <option value={a.articleId} key={a.articleId}>{a.sourceFileName} · {new Date(a.importedAt).toLocaleString('tr-TR')}</option>)}
        </select>
      </label>
      <button type="button" disabled={busy || !revised} className="underline disabled:opacity-50"
        onClick={() => void compare(0)}>Farkları bul</button>
    </div>
    <p className="text-xs">Yalnızca Word kaynakları karşılaştırılır. Dizgi ve elle yapılan düzenlemeler değişmez.</p>
    <p role="status">{busy ? 'Sürümler karşılaştırılıyor…' : error ?
      'Sürümler karşılaştırılamadı. İki kaynak dosyanın da projede bulunduğunu kontrol edin.' :
      page?.summary.identicalBytes ? 'Dosyalar birebir aynı.' :
      page && (page.total ? page.total + ' metin veya biçim farkı bulundu.' :
        'İncelenen metin ve biçimlerde fark bulunmadı. Dosyaların diğer özellikleri farklı olabilir.')}</p>
    {page && <>
      <p>Görseller · {page.summary.media.added} eklendi, {page.summary.media.removed} çıkarıldı.</p>
      {page.summary.media.unresolved && <p>Bazı görsel kaynakları doğrulanamadı.</p>}
      {page.summary.noteRecordsDiffer && <p>Not kayıtları farklı. Dipnot ve sonnotları inceleyin.</p>}
      {(page.summary.needsObjectReview || page.summary.revisedDisposition !== 'supported' ||
        page.summary.originalDisposition !== 'supported') && <p>Özel öğeler ve Word biçimleri için ayrıca dizgi ön kontrolü yapın.</p>}
      {page.total > 0 && <>
        <table className="w-full text-left text-xs">
          <caption className="text-left py-2">Kaynak blokları · {page.offset + 1}–{page.offset + page.changes.length} / {page.total}</caption>
          <thead><tr><th>Önceki</th><th>Yeni</th><th>Değişiklik</th><th>Kopyaya al</th></tr></thead>
          <tbody>{page.changes.map((item, index) => <tr key={index} className="border-t border-[#E7E2D8]">
            <td className="py-2">{range(item.originalStart, item.originalCount)}</td>
            <td>{range(item.revisedStart, item.revisedCount)}</td><td>{kinds[item.kind]}</td>
            <td>{Math.max(item.originalCount, item.revisedCount) <= 100 &&
              <input type="checkbox" aria-label={'Fark ' + (page.offset + index + 1)} disabled={busy}
                checked={ranges.includes(page.offset + index)}
                onChange={event => {
                  const id = page.offset + index;
                  setPreview(null); setNotice('');
                  setRanges(event.target.checked ? [...ranges, id].sort((a,b) => a-b) : ranges.filter(v => v !== id));
                }} />}</td>
          </tr>)}</tbody>
        </table>
        <p>Sade paragraflarda ekleme, silme ve değiştirme seçebilirsiniz. Tek kopyada en fazla 100 paragraf işlenir. Seçilmeyen değişiklikler uygulanmaz.</p>
        {ranges.length > 0 && <div className="space-y-2 rounded border p-3">
          <p>Seçilen aralıklar ({ranges.length}) · {ranges.map(i => i + 1).join(', ')}</p>
          <button type="button" disabled={busy} className="underline" onClick={() => void prepareCopy(false)}>Seçimleri karşılaştır</button>
          {preview && <>
            <p>Sol tarafta önceki metin, sağ tarafta kopyaya aktarılacak yeni metin var. Seçilen paragrafların Word biçimleri de kopyalanır.
              Burada biçimlerin görsel görünümü gösterilmez.</p>
            <div className="max-h-96 overflow-auto space-y-2">
              {preview.excerpts.map((row, index) => <div key={index} className="border-t pt-2">
                <strong>{row.beforeCount === 0 ? 'Ekleme noktası' : 'Başlangıç paragrafı'} {row.position} · {row.beforeCount} → {row.afterCount} paragraf</strong>
                {row.beforeCount > row.afterCount && <p className="text-amber-900">Bu seçim kopyadaki paragraf sayısını azaltır. Çıkarılan içeriği kontrol edin.</p>}
                <div className="grid md:grid-cols-2 gap-2 whitespace-pre-wrap break-words">
                  <p dir="auto" className="bg-stone-100 p-2">{row.beforeCount ? row.previous : 'Yeni ekleme'}</p>
                  <p dir="auto" className="bg-green-50 p-2">{row.afterCount ? row.replacement : 'Kopyadan çıkarılacak'}</p>
                </div>
              </div>)}
            </div>
            <button type="button" className="rounded bg-stone-900 text-white p-2" disabled={busy}
              onClick={() => void prepareCopy(true)}>Seçili değişiklikleri onayla ve yeni DOCX indir</button>
          </>}
        </div>}
        <p role="status">{notice}</p>
        {notice.includes('eşleştirmesi') && <a className="underline" href="/local-pairing" target="_blank" rel="noreferrer">Tarayıcıyı eşleştir</a>}
        <div className="flex gap-4">
          {page.offset > 0 && <button type="button" disabled={busy} className="underline"
            onClick={() => void compare(Math.max(0, page.offset - 20))}>Önceki farklar</button>}
          {page.offset + page.changes.length < page.total && <button type="button" disabled={busy} className="underline"
            onClick={() => void compare(page.offset + 20)}>Sonraki farklar</button>}
        </div>
      </>}
    </>}
  </details>;
}
