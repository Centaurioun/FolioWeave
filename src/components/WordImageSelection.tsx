import React, { useState } from 'react';
import { apiFetch } from '../lib/local-api-token.ts';

type Page = { sourceSha256: string; next: number | null; items: Array<{
  index: number; digest: string | null; type: string | null; bytes: number | null;
  positions: number[]; caption?: string; selectable: boolean;
}> };

export function WordImageSelection({ url, projectId, fileId, sourceSha256 }: {
  url: string; projectId: string; fileId: string; sourceSha256: string;
}) {
  const [page, setPage] = useState<Page | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function request(offset?: number) {
    if (busy || (offset === undefined && (!confirmed || !selected.length))) return;
    setBusy(true);
    setMessage('');
    try {
      const response = offset !== undefined
        ? await apiFetch(url + '&mode=images&offset=' + offset, { cache: 'no-store' })
        : await apiFetch('/api/word-images', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectId, fileId, sourceSha256, approved: selected, localUseConfirmed: confirmed }) });
      if (response.status === 401) return setMessage('Önce tarayıcınızı yerel uygulamayla eşleyin.');
      if (!response.ok) throw new Error();
      if (offset !== undefined) {
        const result: Page = await response.json();
        if (result.sourceSha256 !== sourceSha256 || !Array.isArray(result.items)) throw new Error();
        setPage(result);
        setSelected([]);
        setConfirmed(false);
        return;
      }
      const bytes = await response.arrayBuffer();
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
        n => n.toString(16).padStart(2, '0')).join('');
      if (digest !== response.headers.get('X-Artifact-SHA256') ||
          response.headers.get('X-Validation-Status') !== 'editor-review-required') throw new Error();
      const href = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }));
      const a = document.createElement('a');
      a.href = href;
      a.download = 'word-images-' + digest.slice(0, 16) + '.zip';
      document.body.appendChild(a);
      try { a.click(); } finally { a.remove(); window.setTimeout(() => URL.revokeObjectURL(href), 60000); }
      setConfirmed(false);
      setMessage('Paketi açıp PNG ve JPEG dosyalarını projeye aktarın. Altyazı önerilerini manifest.json içinde kontrol edin.');
    } catch { setMessage('Kaynağı veya seçilen görüntülerin biçimlerini doğrulayamadım. Dosyaları Word’de inceleyin.'); }
    finally { setBusy(false); }
  }
  return <fieldset disabled={busy} className="space-y-2 border-t pt-3">
    {!page ? <button type="button" className="underline" onClick={() => void request(0)}>Gömülü görselleri seç</button> : <>
      <p>Bu sayfadaki seçimler ayrı bir pakete alınır. Sayfa değiştirdiğinizde seçim sıfırlanır.</p>
      {page.items.map(item => <label className="flex gap-2" key={item.index}>
        <input type="checkbox" disabled={!item.selectable || !item.digest}
          checked={!!item.digest && selected.includes(item.digest)} onChange={e => {
            const digest = item.digest;
            if (!digest) return;
            setConfirmed(false);
            setSelected(e.target.checked ? [...selected, digest] : selected.filter(d => d !== digest));
          }} />
        <span>{item.index}. görsel · <bdi>{item.type ?? 'Tür bilinmiyor'}</bdi> · {Math.ceil((item.bytes ?? 0) / 1024)} KB
          {' · '}Kaynak sırası {item.positions.join(', ') || 'belirsiz'}
          {item.caption && <> · Olası altyazı <bdi>{item.caption}</bdi></>}
          {!item.selectable && ' · Elle inceleyin'}</span>
      </label>)}
      {selected.length > 0 && <>
        <label className="flex gap-2"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
          Seçtiğim görselleri üst verileri ve olası altyazılarıyla yerel kopyaya alma hakkım var.</label>
        <button type="button" className="underline" disabled={!confirmed} onClick={() => void request()}>
          {selected.length} görseli indir</button>
      </>}
      <div className="flex gap-3">
        {(page.items[0]?.index ?? 0) > 12 && <button type="button" onClick={() => void request(page.items[0].index - 13)}>Önceki</button>}
        {page.next !== null && <button type="button" onClick={() => void request(page.next!)}>Sonraki</button>}
      </div>
    </>}
    <p role="status">{busy ? 'Hazırlanıyor…' : message}</p>
    {message.includes('eşleyin') && <a href="/local-pairing" target="_blank" rel="noreferrer">Tarayıcıyı eşleştir</a>}
  </fieldset>;
}
