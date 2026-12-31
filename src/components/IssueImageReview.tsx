import React, { useState } from 'react';
import { SavedImagesPage } from '../../packages/contracts/src/agent-proposals.ts';
import type { VersionedIssuePlan } from '../../packages/contracts/src/r14/issue-plan.ts';
import { apiFetch } from '../lib/local-api-token.ts';
import { PlannedImagePreview } from './PlannedImagePreview.tsx';

const problems = {
  layout: 'Şablon bulunamadı veya sürümü değişti.',
  article: 'Yazı, kaynak dosyası veya onaylı metin alanı değişti.',
  frame: 'Çerçeve güvenilir biçimde belirlenemiyor.',
  image: 'Görsel kaynağı okunamadı veya kayıtla eşleşmiyor.',
};

export function IssueImageReview({ plan }: { plan: VersionedIssuePlan }) {
  const [page, setPage] = useState<SavedImagesPage | null>(null);
  const [start, setStart] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  if (plan.isSampleData || !plan.plannedImages?.length) return null;
  async function load(offset: number) {
    setBusy(true);
    setError(false);
    try {
      const result = await apiFetch('/api/issue-image-review', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
        body: JSON.stringify({ projectId: plan.projectId, planId: plan.planId, expectedVersion: plan.version, offset }),
      });
      if (!result.ok) throw new Error('PLAN_UNAVAILABLE');
      const data = SavedImagesPage.parse(await result.json());
      if (data.total !== plan.plannedImages?.length ||
          data.items.some((row, i) => plan.plannedImages?.[offset + i]?.frameRef !== row.frameRef)) throw new Error('STALE');
      setPage(data);
      setStart(offset);
    } catch { setError(true); setPage(null); }
    finally { setBusy(false); }
  }
  return <section className="rounded border bg-white p-4 space-y-3 text-sm">
    <h2 className="font-semibold text-lg">Planlanan görseller ({plan.plannedImages.length})</h2>
    <p>Kaydedilen planın kaynaklarını ve çerçevelerini inceleyin. Görsellerin InDesign’da yerleştirilmesi ve kontrolü gerekir.</p>
    <button type="button" className="underline" disabled={busy} onClick={() => void load(0)}>
      {busy ? 'Kaynaklar okunuyor…' : 'Görsel eşlemelerini kontrol et'}
    </button>
    {error && <p role="alert">Kayıtlar alınamadı. Planın son sürümünü açıp yeniden deneyin.</p>}
    {page && <>
      <p role="status">{start + 1}–{start + page.items.length} / {page.total} · Bu grupta yeniden eşlenecek görsel sayısı {page.items.filter(i => i.issue).length}</p>
      <div className="grid gap-3 lg:grid-cols-2">
        {page.items.map((row, index) => <article className="rounded border p-3 space-y-2" key={start + index}>
          {!('fileId' in row) ? <div className="text-amber-900">
            <strong>{start + index + 1}. eşleme yeniden incelenmeli</strong>
            <p>{problems[row.issue]}</p>
            <details><summary>Çerçeve referansı</summary><code className="break-all">{row.frameRef}</code></details>
          </div> : <>
            <strong>Yazı {row.position} · Sayfa <bdi>{row.page}</bdi></strong>
            <p className="break-words"><bdi>{row.name}</bdi></p>
            <p>{row.fit === 'cover' ? 'Doldur · Kırpmayı inceleyin' : 'Tamamını sığdır'}</p>
            <PlannedImagePreview fileId={row.fileId} name={row.name} preview={row.preview} fit={row.fit} />
          </>}
        </article>)}
      </div>
      <div className="flex gap-3">
        {start > 0 && <button type="button" disabled={busy} className="underline" onClick={() => void load(start - 6)}>Önceki grup</button>}
        {page.next !== null && <button type="button" disabled={busy} className="underline" onClick={() => void load(page.next!)}>Sonraki grup</button>}
      </div>
    </>}
  </section>;
}
