import { editorialFindingLabel } from '../../packages/contracts/src/editorial-findings.ts';
import { WordImageSelection } from './WordImageSelection.tsx';
import React, { useState } from 'react';
import type { ArticleSummary, StructuredArticle } from '../../packages/contracts/src/index.ts';
import type { wordReviewMaterial } from '../server/word-review-material.ts';
import { apiFetch } from '../lib/local-api-token.ts';

type Summary = Awaited<ReturnType<typeof wordReviewMaterial>>['summary'];
export function WordObjectReview({ projectId, article }: { projectId: string; article: StructuredArticle | ArticleSummary }) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const url = '/api/projects/' + encodeURIComponent(projectId) + '/files/' + encodeURIComponent(article.sourceFileId) +
    '/word-review?sourceSha256=' + encodeURIComponent(article.sourceSha256);
  async function read(mode: 'summary' | 'bundle') {
    setBusy(true);
    setMessage('');
    try {
      const response = await apiFetch(url + '&mode=' + mode, { cache: 'no-store' });
      if (!response.ok) throw new Error('UNAVAILABLE');
      if (mode === 'summary') {
        const data: Summary = await response.json();
        if (data.sourceSha256 !== article.sourceSha256 || data.placementVerified !== false) throw new Error('SOURCE_CHANGED');
        setSummary(data);
        return;
      }
      const bytes = await response.arrayBuffer();
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
        b => b.toString(16).padStart(2, '0')).join('');
      if (digest !== response.headers.get('X-Artifact-SHA256') ||
          response.headers.get('X-Validation-Status') !== 'editor-review-required') throw new Error('BUNDLE_CHANGED');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }));
      link.download = 'word-review-' + article.sourceSha256.slice(0, 16) + '-' + digest.slice(0, 10) + '.zip';
      document.body.appendChild(link);
      try { link.click(); } finally { link.remove(); window.setTimeout(() => URL.revokeObjectURL(link.href), 60000); }
      setMessage('İndirme başlatıldı. Paket yalnızca editör incelemesi içindir.');
    } catch { setMessage('Kaynak veya paket doğrulanamadı. Yazının güncel sürümünü kontrol edin.'); }
    finally { setBusy(false); }
  }
  if (article.isSampleData) return null;
  return <section className="space-y-2 rounded border bg-white p-4 text-sm">
    <button type="button" className="underline" disabled={busy} onClick={() => void read('summary')}>
      Word içindeki notları, tabloları ve görselleri incele
    </button>
    {summary && summary.sourceSha256 === article.sourceSha256 && <>
      <p>{summary.sourceBlocks} blok · {summary.tables} tablo · {summary.assets} medya kaydı · {summary.links} bağlantı · {summary.revisions} değişiklik kaydı</p>
      <p>{summary.noteDefinitions} not · {summary.references} not işareti · {summary.unlinkedNotes} bağlantısız not · {summary.noteIssues} not sorunu</p>
      <p>Desteklenmeyen blok sayısı {summary.unsupportedBlocks}. Sayımlar kaynakla ilgilidir. Dizgiye aktarımı ayrıca kontrol edin.</p>
      {summary.editorialFindings.length > 0 && <div className="space-y-2 rounded bg-amber-50 p-3">
        <h3 className="font-semibold">Dizgi öncesi inceleme gerekiyor</h3>
        <p>Bu öğeler otomatik yerleştirilemedi. Konumlar özgün Word belgesindeki blok sırasına göre verilir.
          Aynı öğeye ait işaret ve içerik ayrı sayılabilir.</p>
        <ul className="max-h-64 overflow-auto list-disc pl-5">
          {summary.editorialFindings.map(row => <li key={row.part + row.kind}>{editorialFindingLabel(row)}</li>)}
        </ul>
        {summary.fragmentCount > 0 && <p>İnceleme paketinde {summary.fragmentCount} ayrı metin parçası bulunur.
          Denklem düzenini ve metin kutularının konumlarını Word’de kontrol edin.</p>}
        {summary.omittedFragments > 0 && <p role="alert">Boyut sınırını aşan {summary.omittedFragments} öğeyi doğrudan Word’de inceleyin.</p>}
        <p>Özgün dosyayı saklayın. Gerekirse düzenlenmiş bir kopyayı yeni sürüm olarak içe aktarın.</p>
      </div>}
      {summary.assets > 0 && <WordImageSelection key={url} url={url} projectId={projectId}
        fileId={article.sourceFileId} sourceSha256={article.sourceSha256} />}
      <p className="text-amber-900">Paket özel metinler, silinmiş bölümler, bağlantılar ve yazar bilgileri içerebilir. Kaynak Word belgesinin yerini tutmaz.</p>
      <button type="button" disabled={busy} className="underline" onClick={() => void read('bundle')}>Yerel inceleme paketini indir</button>
    </>}
    <p role="status">{busy ? 'Hazırlanıyor…' : message}</p>
  </section>;
}
