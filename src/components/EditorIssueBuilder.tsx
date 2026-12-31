import React, { useRef, useState } from 'react';
import { IssueDraft } from '../../packages/contracts/src/agent-proposals.ts';
import { apiFetch } from '../lib/local-api-token.ts';
import type { WorkspaceSummary } from '../../packages/contracts/src/index.ts';
import type { WorkspaceSnapshot } from '../lib/api.ts';

type Selection = { fileId: string; sourceSha256: string; section: string };

export function EditorIssueBuilder({ snapshot, disabled, review, automatic }: {
  automatic?: boolean;
  snapshot: WorkspaceSnapshot | WorkspaceSummary; disabled: boolean; review: () => Promise<void>;
}) {
  const [rows, setRows] = useState<Selection[]>([]);
  const [status, setStatus] = useState('');
  const [sending, setSending] = useState(false);
  const pending = useRef<{ body: string; key: string } | null>(null);
  const lock = useRef(false);
  const files = snapshot.files.filter(f => f.kind === 'docx' && !f.isSampleData &&
    (f.status === 'parsed' || f.status === 'partially-parsed') &&
    snapshot.articles.some(a => a.sourceFileId === f.fileId && !a.isSampleData && a.sourceSha256 === f.sha256));
  const remaining = files.filter(f => !rows.some(row => row.sourceSha256 === f.sha256));
  const source = (row: Selection) => files.find(f => f.fileId === row.fileId && f.sha256 === row.sourceSha256);
  function move(index: number, offset: number) {
    const next = rows.slice();
    const [item] = next.splice(index, 1);
    next.splice(index + offset, 0, item);
    setStatus('');
    setRows(next);
  }
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (lock.current || disabled) return;
    const form = new FormData(event.currentTarget);
    const parsed = IssueDraft.safeParse({
      projectId: snapshot.project.projectId, issueTitle: form.get('title'), issueNumber: form.get('number'),
      targetPageBudget: Number(form.get('pages')), manuscripts: rows,
    });
    if (!parsed.success || rows.some(row => !source(row))) {
      setStatus('Sayı bilgilerini, bölüm adlarını ve seçilen dosyaları kontrol edin.');
      return;
    }
    if (snapshot.issuePlans.some(plan => plan.issueNumber === parsed.data.issueNumber)) {
      setStatus('Bu sayı zaten var. Mevcut plandan devam edin veya farklı bir sayı numarası girin.');
      return;
    }
    lock.current = true;
    setSending(true);
    setStatus('');
    try {
      const body = JSON.stringify(parsed.data);
      if (pending.current?.body !== body) pending.current = { body, key: crypto.randomUUID() };
      const response = await apiFetch('/api/editor-proposals/issue-intent', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...parsed.data, requestKey: pending.current.key }),
      });
      if (response.status === 401) return setStatus('Önce bu tarayıcıyı yerel uygulamayla eşleyin.');
      if (!response.ok) {
        const { error } = await response.json();
        if (error === 'REVIEW_CLOSED') {
          pending.current = null;
          return setStatus('Önceki öneri kapandı. Bilgileri kontrol ederek yeniden öneri oluşturabilirsiniz.');
        }
        if (error === 'ISSUE_EXISTS') return setStatus('Bu sayı kayıtlı. Projeyi yenileyin.');
        throw new Error('REVIEW_UNAVAILABLE');
      }
      if (automatic) {
        const {requestId} = await response.json();
        setStatus('Sayı planı hazırlanıyor…');
        for (let i=0; i<20; i++) {
          await new Promise(resolve=>setTimeout(resolve,300));
          const result = await apiFetch('/api/editor-proposals/'+requestId+'/status');
          if (!result.ok) break;
          const {state} = await result.json();
          if (state==='pending' || state==='claimed_or_uncertain') continue;
          if (state!=='applied') break;
          pending.current=null;
          setStatus('Sayı planı kaydedildi.');
          return await review();
        }
        return setStatus('Sonuç kesinleşmedi. Tekrar denemeden önce kayıtlı sayıları kontrol edin.');
      }
      setStatus('Öneri alındı. Aşağıdaki listeden sayı adını, yazı sırasını ve sayfa tahminini inceleyip onaylayın.');
      await review();
    } catch {
      setStatus('İstek doğrulanamadı. Önce bekleyen önerilere ve kayıtlı sayılara bakın.');
    } finally { lock.current = false; setSending(false); }
  }
  return <details>
    <summary className="cursor-pointer font-semibold">Word dosyalarından yeni sayı planla</summary>
    {!files.length && !rows.length ? <p>Önce bu projeye Word dosyalarını aktarın.</p> :
      <form onSubmit={submit} onChange={() => setStatus('')}>
        <fieldset disabled={disabled || sending} className="space-y-3 py-3">
          <div className="flex flex-wrap gap-3">
            <label>Sayı adı <input className="border p-1" name="title" required maxLength={120} /></label>
            <label>Sayı no <input className="border p-1 w-24" name="number" required maxLength={32} /></label>
            <label>Hedef sayfa <input className="border p-1 w-20" type="number" name="pages" min={1} max={2000} required /></label>
          </div>
          <select aria-label="Sıraya yazı ekle" value="" className="max-w-full border p-2"
            disabled={!remaining.length || rows.length >= 100} onChange={event => {
              const f = remaining.find(item => item.fileId === event.target.value);
              if (f) setRows([...rows, { fileId: f.fileId, sourceSha256: f.sha256, section: '' }]);
            }}>
            <option value="">Sıraya yazı ekle ({remaining.length} dosya)</option>
            {remaining.map(f => <option key={f.fileId} value={f.fileId}>{f.sanitizedName}
              {f.status === 'partially-parsed' ? ' · Kısmen okundu' : ''}</option>)}
          </select>
          <ol className="space-y-2">{rows.map((row, i) => {
            const file = source(row);
            return <li key={row.fileId} className="flex flex-wrap items-center gap-3 border-b pb-2">
              <span>{i + 1}. <bdi>{file?.sanitizedName ?? 'Kaynak değişti. Kaldırıp yeniden seçin.'}</bdi></span>
              {file?.status === 'partially-parsed' && <strong>Kısmen okundu. Dizgi öncesi içeriği inceleyin.</strong>}
              <input aria-label={(i + 1) + '. yazının bölümü'} placeholder="Bölüm adı" required maxLength={80}
                className="border p-1" value={row.section} onChange={event => setRows(rows.map((r, j) =>
                  i === j ? { ...r, section: event.target.value } : r))} />
              <button type="button" disabled={!i} onClick={() => move(i, -1)}>Yukarı</button>
              <button type="button" disabled={i === rows.length - 1} onClick={() => move(i, 1)}>Aşağı</button>
              <button type="button" onClick={() => { setRows(rows.filter(r => r !== row)); setStatus(''); }}>Listeden çıkar</button>
            </li>;
          })}</ol>
          <button type="submit" disabled={!rows.length || rows.some(row => !source(row))} className="font-semibold underline">
            {sending ? 'Hazırlanıyor…' : automatic ? 'Sayı planını oluştur' : 'Onay öncesi planı göster'}
          </button>
        </fieldset>
        <p role="status">{status}</p>
      </form>}
  </details>;
}
