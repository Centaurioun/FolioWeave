import { ProofFindings } from './ProofFindings.tsx';
import React, { useEffect, useState } from 'react';
import { apiFetch } from '../lib/local-api-token.ts';
import type { readNativeDelivery } from '../server/native-issue-delivery.ts';

type Receipt = Awaited<ReturnType<typeof readNativeDelivery>>['receipt'];
export function NativeProofPages({ receipt, request }: { receipt: Receipt; request: object }) {
  const [page, setPage] = useState(1);
  const [spread, setSpread] = useState(false);
  const [zoom, setZoom] = useState(false);
  const [urls, setUrls] = useState<{ key: string; items: string[] }>();
  const [error, setError] = useState(false);
  const spreads = receipt.spreadPages ?? [];
  const index = spreads.findIndex(group => group.includes(page));
  const group = index >= 0 ? spreads[index] : [page];
  const pages = spread && group.length <= 4 ? group : [page];
  const key = JSON.stringify([receipt.pdf.sha256, pages, zoom, request]);
  const body = JSON.stringify(request);
  useEffect(() => {
    const controller = new AbortController();
    const items: string[] = [];
    setError(false);
    setUrls(undefined);
    async function render() {
      for (const number of pages) {
        const response = await apiFetch('/api/native-issue-delivery', {
          method: 'POST', cache: 'no-store', signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...JSON.parse(body), kind: 'page', page: number, scale: zoom ? 1920 : 960 }),
        });
        if (!response.ok || !response.headers.get('Content-Type')?.startsWith('image/png') ||
            response.headers.get('X-Proof-SHA256') !== receipt.pdf.sha256 ||
            response.headers.get('X-Proof-Page') !== String(number)) throw new Error();
        const data = await response.arrayBuffer();
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)),
          n => n.toString(16).padStart(2, '0')).join('');
        if (controller.signal.aborted) return;
        if (digest !== response.headers.get('X-Artifact-SHA256')) throw new Error();
        items.push(URL.createObjectURL(new Blob([data], { type: 'image/png' })));
      }
      if (!controller.signal.aborted) setUrls({ key, items });
    }
    void render().catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => { controller.abort(); items.forEach(url => URL.revokeObjectURL(url)); };
  }, [key]);
  const start = pages[0], end = pages[pages.length - 1];
  return <section aria-label="InDesign PDF provası" className="space-y-2 border-t pt-3">
    <ProofFindings key={receipt.pdf.sha256} receipt={receipt} page={page} go={setPage} />
    <div className="flex flex-wrap gap-3 items-center">
      <button type="button" disabled={start <= 1} onClick={() => setPage(start - 1)}>Önceki</button>
      <label>Sayfa <select value={page} onChange={e => setPage(Number(e.target.value))}>
        {Array.from({ length: receipt.pages }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
      </select> / {receipt.pages}</label>
      <button type="button" disabled={end >= receipt.pages} onClick={() => setPage(end + 1)}>Sonraki</button>
      {spreads.length > 0 && <label><input type="checkbox" checked={spread} onChange={e => setSpread(e.target.checked)} /> Forma</label>}
      <button type="button" className="underline" onClick={() => setZoom(!zoom)}>{zoom ? 'Ekrana sığdır' : 'Büyüt'}</button>
    </div>
    <div className="flex gap-2 flex-wrap">
      {receipt.articles.map(article => article.firstComposedPageIndex === null ? null :
        <button type="button" className="underline" key={article.position}
          onClick={() => setPage(article.firstComposedPageIndex! + 1)}>{article.position}. yazı</button>)}
    </div>
    {spread && group.length > 4 && <p>Bu formada dört sayfadan fazla olduğu için tek sayfa gösteriliyor.</p>}
    {error ? <p role="alert">Sayfa açılamadı. PDF’yi indirerek inceleyin. Yerel sayfa görünümü için Poppler pdftoppm gerekir.</p> :
      urls?.key === key ? <div className="flex overflow-auto max-h-[76vh] bg-stone-200 p-2" tabIndex={0}>
        {urls.items.map((url, i) => <figure key={url} className="shrink-0"
          style={{ width: zoom ? '1200px' : (100 / pages.length) + '%' }}>
          <img src={url} alt={'PDF prova sayfası ' + pages[i]} className="block w-full" />
          <figcaption className="text-center">Sayfa {pages[i]}</figcaption>
        </figure>)}
      </div> : <p role="status">PDF sayfası hazırlanıyor…</p>}
    {receipt.images.filter(image => pages.includes(image.pageIndex + 1)).map(image =>
      <p key={image.frameRef}>Sayfa {image.pageIndex + 1} · {image.fit === 'cover' ?
        'Kırpılan kenarları ve odak noktasını inceleyin.' : 'Görsel çevresindeki boşlukları inceleyin.'}</p>)}
    <p>InDesign PDF provasından oluşturuldu. Forma görünümü sayfaları yan yana gösterir. Baskı onayı verilmedi.</p>
  </section>;
}
