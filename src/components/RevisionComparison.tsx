import React, { useEffect, useRef, useState } from 'react';
import { RevisionPage } from '../../packages/contracts/src/agent-proposals.ts';
import { apiFetch } from '../lib/local-api-token.ts';

const labels = { inserted: 'Eklendi', removed: 'Çıkarıldı', changed_range: 'Metin değişti', formatting: 'Biçim değişti' };
const kinds = { paragraph: 'Paragraf', table: 'Tablo metni', unsupported: 'Desteklenmeyen nesne' };

function Passage({ title, value, part, spaces }: {
  title: string; value: RevisionPage['original']; part: number; spaces: boolean;
}) {
  return <section className="min-w-0 rounded border bg-white p-2">
    <h5 className="font-semibold">{title}</h5>
    {!value ? <p>Bu sırada blok yok.</p> : <>
      <p className="text-xs">{kinds[value.kind]} {value.number} · <bdi>{value.style || 'Stil belirtilmemiş'}</bdi></p>
      <p className="text-xs">{[value.bold && 'Kalın', value.italic && 'İtalik', value.underline && 'Altı çizili']
        .filter(Boolean).join(' · ')}</p>
      {part >= value.parts ? <p>Bu blok sona erdi.</p> :
        value.text.length === 0 ? <p>Metin boş.</p> :
        <p dir="auto" className="my-2 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
          {spaces ? value.text.replaceAll(' ', '·').replaceAll('\t', '⇥').replaceAll('\n', '↵\n').replaceAll('\u00a0', '⍽') : value.text}
        </p>}
    </>}
  </section>;
}

export function RevisionComparison({ requestId, position, expiresAt }: {
  requestId: string; position: number; expiresAt: number;
}) {
  const [data, setData] = useState<RevisionPage | null>(null);
  const [cursor, setCursor] = useState({ range: 0, block: 0, part: 0 });
  const [spaces, setSpaces] = useState(false);
  const [state, setState] = useState<'closed' | 'reading' | 'ready' | 'failed'>('closed');
  const pending = useRef<AbortController | null>(null);
  function close() {
    pending.current?.abort();
    setData(null);
    setState('closed');
  }
  useEffect(() => {
    const timer = window.setTimeout(close, Math.max(0, expiresAt - Date.now()));
    return () => { pending.current?.abort(); window.clearTimeout(timer); };
  }, [expiresAt]);
  async function open(range: number, block = 0, part = 0) {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setData(null);
    setState('reading');
    try {
      const response = await apiFetch('/api/editor-proposals/revision-page', {
        method: 'POST', cache: 'no-store', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId, position, range, block, part }),
      });
      if (!response.ok) throw new Error('PAGE_UNAVAILABLE');
      const page = RevisionPage.parse(await response.json());
      if (controller.signal.aborted || Date.now() >= expiresAt) return closeIfExpired();
      setCursor({ range, block, part });
      setData(page);
      setState('ready');
    } catch {
      if (!controller.signal.aborted) setState('failed');
    }
    function closeIfExpired() {
      if (!controller.signal.aborted) close();
    }
  }
  const { range, block, part } = cursor;
  return <div className="mt-2 space-y-2 rounded bg-stone-100 p-2">
    {state === 'closed' ? <button type="button" className="underline" onClick={() => void open(0)}>
      Değişiklikleri yan yana oku
    </button> : <button type="button" className="underline" onClick={close}>Metni gizle</button>}
    {state === 'reading' && <p role="status">Kaynaklar okunuyor…</p>}
    {state === 'failed' && <p role="alert">Metin alınamadı. Öneriyi yenileyin ve yerel eşleştirmeyi kontrol edin.</p>}
    {data && <>
      <p role="status">{labels[data.kind]} · Aralık {range + 1}/{data.ranges} · Blok {block + 1}/{data.blocks}
        {data.parts > 1 && <> · Parça {part + 1}/{data.parts}</>}</p>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={spaces} onChange={event => setSpaces(event.target.checked)} />
        Boşlukları ve sekmeleri göster
      </label>
      <div className="grid gap-2 lg:grid-cols-2">
        <Passage title="Önceki Word" value={data.original} part={part} spaces={spaces} />
        <Passage title="Yeni Word" value={data.revised} part={part} spaces={spaces} />
      </div>
      <p className="text-xs">Bloklar aralık içindeki sıraya göre gösterilir. Biçim etiketleri bloğun tamamını özetler.
        Görselleri ve sayfa düzenini kaynak belgede inceleyin.</p>
      <div className="flex flex-wrap gap-3 [&_button]:underline [&_button:disabled]:opacity-40">
        <button type="button" disabled={!range} onClick={() => void open(range - 1)}>Önceki aralık</button>
        <button type="button" disabled={range + 1 >= data.ranges} onClick={() => void open(range + 1)}>Sonraki aralık</button>
        {data.blocks > 1 && <>
          <button type="button" disabled={!block} onClick={() => void open(range, block - 1)}>Önceki blok</button>
          <button type="button" disabled={block + 1 >= data.blocks} onClick={() => void open(range, block + 1)}>Sonraki blok</button>
        </>}
        {data.parts > 1 && <>
          <button type="button" disabled={!part} onClick={() => void open(range, block, part - 1)}>Önceki parça</button>
          <button type="button" disabled={part + 1 >= data.parts} onClick={() => void open(range, block, part + 1)}>Sonraki parça</button>
        </>}
      </div>
    </>}
  </div>;
}
