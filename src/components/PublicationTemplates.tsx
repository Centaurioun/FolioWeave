import React, { useRef, useState } from 'react';
import type { WorkspaceSnapshot } from '../lib/api.ts';
import type { profileSummary } from '../server/publication-template.ts';
import { useAutomaticDraft } from '../hooks/useAutomaticDraft.tsx';
import { apiFetch } from '../lib/local-api-token.ts';

type Comparison = ReturnType<typeof profileSummary>;
type Props = {
  snapshot: WorkspaceSnapshot;
  plan?: WorkspaceSnapshot['issuePlans'][number] | null;
  disabled: boolean;
  automatic?: boolean;
  onChanged: () => Promise<unknown>;
};

const metrics: Record<string, string> = {
  defaultColumns: 'Sütun sayısı', primaryBodyPointSizePt: 'Gövde puntosu', headingPointSizePt: 'Başlık puntosu',
};

export function PublicationTemplates({ snapshot, plan, disabled, automatic, onChanged }: Props) {
  const dna = snapshot.designDna;
  const projectId = snapshot.project.projectId;
  const files = snapshot.files.filter(f => f.kind === 'idml' && !f.isSampleData && f.projectId === projectId && f.status === 'parsed');
  const unique = Array.from(new Map(files.map(f => [f.sha256, f])).values());
  const sets = [...(dna?.referenceSets ?? [])];
  for (const era of dna?.eras ?? []) {
    const hashes = [...new Set(era.contributingIssueHashes)];
    if (hashes.length >= 2 && hashes.length <= 6 && !sets.some(s => s.eraId === era.eraId)) {
      sets.push({ eraId: era.eraId, label: era.label, hashes });
    }
  }
  const [selected, setSelected] = useState<string[]>([]);
  const [label, setLabel] = useState('');
  const [eraId, setEra] = useState(sets.find(s => s.eraId === dna?.activeEraId)?.eraId ?? sets[0]?.eraId ?? '');
  const [comparison, setComparison] = useState<Comparison>();
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<{ payload: string; key: string } | null>(null);
  const pending = useRef(false);
  const draft = useAutomaticDraft(onChanged, setStatus, () => { request.current = null; });
  const selection = { projectId, planId: plan?.planId, expectedVersion: plan?.version,
    eraId, designVersion: dna?.stateVersion ?? 0 };
  const duplicate = sets.find(s => s.hashes.length === selected.length && s.hashes.every(h => selected.includes(h)));
  const active = sets.find(s => s.eraId === eraId);
  async function send(intent?: object) {
    if (pending.current || disabled || draft.locked) return;
    pending.current = true;
    setBusy(true);
    setStatus('');
    if (!intent) setComparison(undefined);
    try {
      const payload = JSON.stringify(intent ?? selection);
      if (intent && request.current?.payload !== payload) request.current = { payload, key: crypto.randomUUID() };
      const response = await apiFetch('/api/editor-proposals/' + (intent ? 'design-intent' : 'profile-comparison'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: intent ? JSON.stringify({ ...intent, requestKey: request.current?.key }) : payload,
      });
      if (response.status === 401) return setStatus(automatic ? 'Yerel oturumu ve uygulama bağlantısını kontrol edin.' :
        'Önce bu tarayıcıyı yerel uygulamayla eşleyin.');
      if (!response.ok) {
        setComparison(undefined);
        return setStatus('İşlem yapılamadı. Planı ve referans dosyalarını güncelleyip yeniden deneyin.');
      }
      if (!intent) setComparison(await response.json());
      else if (automatic) await draft.watch(response);
      else setStatus('Öneri hazır. Üst bölümden bekleyen önerileri getirip inceleyin.');
    } catch {
      setStatus(automatic ? 'Bağlantı kesildi. Yeniden denemeden önce kayıtlı dönem ve taslakları kontrol edin.' :
        'Bağlantı kesildi. Tekrar denemeden önce bekleyen önerilere bakın.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return <section className="mb-5 rounded-xl border bg-white p-5 space-y-3" aria-busy={busy}>
    <h2 className="font-semibold">Önceki sayılardan şablon seç</h2>
    {unique.length < 2 && <p>Karşılaştırma için arşive en az iki farklı IDML sayısı ekleyin.</p>}
    <fieldset disabled={busy || disabled || draft.locked} className="space-y-3 disabled:opacity-70">
      {unique.length >= 2 && <details open={!sets.length}>
        <summary className="cursor-pointer">Yeni tasarım dönemi oluştur · {selected.length}/6 sayı seçildi</summary>
        <p>İki ile altı sayı seçin. Aynı dosyanın kopyaları bir kez gösterilir.</p>
        <div className="max-h-48 overflow-auto my-2">
          {unique.map(f => <label key={f.fileId} className="block py-1">
            <input type="checkbox" checked={selected.includes(f.sha256)}
              disabled={selected.length >= 6 && !selected.includes(f.sha256)}
              onChange={e => {
                setSelected(e.target.checked ? [...selected, f.sha256] : selected.filter(h => h !== f.sha256));
                setStatus('');
              }} /> <bdi>{f.sanitizedName}</bdi>
          </label>)}
        </div>
        {duplicate ? <button className="underline" type="button" onClick={() => {
          setEra(duplicate.eraId); setComparison(undefined); setStatus('');
        }}>Kayıtlı dönemi seç · <bdi>{duplicate.label}</bdi></button> : <>
          <label>Dönem adı <input className="border rounded p-2" maxLength={120} value={label}
            onChange={e => setLabel(e.target.value)} placeholder="Örn. Bahar sayıları" /></label>
          <button type="button" className="ml-3 underline disabled:opacity-50" disabled={!label.trim() || selected.length < 2}
            onClick={() => send({ kind: 'reference_era', projectId, label: label.trim(),
              expectedStateVersion: dna?.stateVersion ?? 0,
              references: unique.filter(f => selected.includes(f.sha256)).map(f => ({ fileId: f.fileId, sourceSha256: f.sha256 })) })}>
            {automatic ? 'Tasarım dönemini kaydet' : 'Dönemi onaya gönder'}
          </button>
        </>}
      </details>}
      {sets.length > 0 && <>
        <label>Tasarım dönemi <select className="rounded border p-2" value={eraId}
          onChange={e => { setEra(e.target.value); setComparison(undefined); setStatus(''); }}>
          {sets.map(s => <option key={s.eraId} value={s.eraId}>{s.label} · {s.hashes.length} sayı</option>)}
        </select></label>
        <ul>{active?.hashes.map(h => <li key={h}><bdi>{unique.find(f => f.sha256 === h)?.sanitizedName ?? 'Kaynak bulunamadı'}</bdi></li>)}</ul>
        {plan ? <button type="button" className="underline" onClick={() => send()}>
          <bdi>{plan.issueTitle}</bdi> için karşılaştır
        </button> : <p>Önce bir sayı planı oluşturun veya seçin.</p>}
      </>}
      {comparison && <>
        <p>{comparison.approvedRules} onaylı kural · {comparison.approvedLayouts} onaylı yerleşim.
          Karşılaştırma yapısaldır. InDesign’da metin taşması ölçülmedi.</p>
        {!comparison.approvedLayouts && <p>Yazı eşleşmeleri için önce bu dönemin yerleşimlerini inceleyip onaylayın.</p>}
        {comparison.items.map((item, index) => <article key={item.layoutSha256} className="rounded border p-3">
          <h3 className="font-medium">{index + 1}. <bdi>{item.untrustedName}</bdi> · {item.pages} sayfa</h3>
          <p>{item.sharedSignals} ortak tasarım özelliği · {item.matched} yeni yazı önerisi · {item.unpaired} yazı için benzer uzunluk bulunamadı</p>
          <p>{item.hard} karşılanamayan zorunlu kural · {item.soft} tercih uyuşmazlığı · {item.unknown} ölçülemeyen kural</p>
          {item.ruleCount > 0 && <details>
            <summary className="cursor-pointer">Kural karşılaştırması · {item.rules.length}/{item.ruleCount}</summary>
            <ul>{item.rules.map(rule => <li key={rule.reference}>
              {metrics[rule.metric ?? ''] ?? 'Diğer kural'} · {rule.enforcement === 'hard' ? 'Zorunlu' : 'Tercih'}
              {rule.expected !== null && <> · Beklenen {rule.expected}</>}
              {rule.measured !== null && <> · Bulunan {rule.measured}</>}
              {' · '}{rule.matches === null ? 'Ölçülemedi' : rule.matches ? 'Uyumlu' : 'Uyuşmuyor'}
            </li>)}</ul>
          </details>}
          {item.suggestions.length > 0 && <details>
            <summary className="cursor-pointer">Önerilen sayfalar · {item.suggestions.length}/{item.matched}</summary>
            {item.suggestions.map(suggestion => {
              const id = plan?.articles.find(a => a.position === suggestion.position)?.articleId;
              const file = snapshot.articles.find(a => a.articleId === id)?.sourceFileId;
              return <p key={suggestion.position}>{suggestion.position}. yazı · <bdi>{snapshot.files.find(f => f.fileId === file)?.sanitizedName}</bdi>
                {' · '}Sayfalar <bdi>{suggestion.pages.join(', ') || 'belirsiz'}</bdi>
                {suggestion.roleReview && ' · Yazı türünü inceleyin'}</p>;
            })}
            {!automatic && <p>Onay ekranında tüm önerileri inceleyebilirsiniz.</p>}
          </details>}
          {item.exceedsBudget && <p>Hedef sayfa sayısı aşılıyor.</p>}
          {item.conflicts > 0 && <p>{item.conflicts} mevcut eşleşme bu şablonla çakışıyor.</p>}
          {item.existingPlanId ? <p>Bu seçim için taslak zaten var.</p> : item.selectable ?
            <button type="button" className="underline" onClick={() => send({ ...selection, kind: 'profile_template',
              layoutSha256: item.layoutSha256, expectedDigest: item.draftDigest })}>{automatic ? 'Ayrı taslak oluştur' : 'Ayrı taslak için onay iste'}</button> :
            <p>Bu plan ve şablonla yeni taslak oluşturulamıyor.</p>}
        </article>)}
      </>}
    </fieldset>
    <p role="status">{busy ? 'İşleniyor…' : status}</p>
    {draft.retry}
  </section>;
}
