import React, { useEffect, useRef, useState } from 'react';
import type { ArticleSummary, StructuredArticle } from '../../packages/contracts/src/index.ts';
import { ManuscriptReadinessSchema, type ManuscriptIssue, type ManuscriptReadiness } from '../../packages/contracts/src/manuscript-readiness.ts';
import { apiFetch } from '../lib/local-api-token.ts';

const guidance: Record<ManuscriptIssue, string> = {
  editorial_structure: 'Word yapıları ayrı inceleme gerektiriyor. Kaynak ayrıntılarında ilgili bölümleri kontrol edin.',
  source_unavailable: 'Özgün Word dosyasına erişilemedi. Dosyanın projeye aktarıldığını kontrol edin.',
  identity_mismatch: 'Dosya ile kayıtlı yazı eşleşmiyor. Kaynağı doğrulamadan ilerlemeyin.',
  compiler_error: 'Word yapısı okunamadı. Özgün belgeyi koruyun ve ayrı bir kopyayı inceleyin.',
  empty_manuscript: 'Yerleştirilebilecek içerik bulunamadı.',
  alternate_content: 'Word aynı öğe için alternatif gösterimler içeriyor. Kaynakta hangi metin veya görselin kullanılacağını doğrulayın.',
  paragraph_alignment: 'Kaynak ile içe aktarılan blokların sırası, sayısı veya metni farklı. İki sürümü karşılaştırın.',
  table: 'Tablolar otomatik yerleştirilemiyor. Hücreler için ayrı dizgi gerekiyor.',
  note: 'Dipnot veya sonnotların metne bağlanması gerekiyor.',
  media: 'Gömülü görseller ve metindeki konumları için ayrı yerleştirme gerekiyor.',
  hyperlink: 'Bağlantı hedefleri otomatik aktarılamıyor. Görünen metin tek başına yeterli olmayabilir.',
  revision: 'İzlenen değişiklikler için editör kararı gerekiyor.',
  field: 'Dinamik Word alanlarını ve başvuruları kontrol edin.',
  paragraph_property: 'Bazı paragraf özellikleri otomatik aktarılamıyor. Kaynak paragraf düzenini inceleyin.',
  run_property: 'Bazı karakter özellikleri otomatik aktarılamıyor. İlgili metnin biçimini inceleyin.',
  unsupported_content: 'Desteklenmeyen Word öğeleri var. İçeriği atlamadan manuel dizgi planlayın.',
  review_required: 'Otomatik aktarımı engelleyen Word öğeleri için kaynak incelemesi gerekiyor.',
  character_style: 'Word karakter stillerini şablondaki stillerle eşleştirin.',
  header_text: 'Üstbilgide metin bulundu. Sayfa başlığı ile yazı içeriğini ayrı inceleyin.',
  footer_text: 'Altbilgide metin bulundu. Folyo ve diğer metinlerin aktarımını kontrol edin.',
  other_part_text: 'Word belgesinin gövdesi dışında metin bulundu. Aktarımdan önce kaynağı inceleyin.',
  bookmark: 'Word yer imlerinin hedeflerini ve kapsamlarını doğrulayın.',
  blank_paragraph: 'Boş paragraflar yerleşimde atlanabilir. Özellikle şiirlerde kıta aralarını kontrol edin.',
};
const labels: Record<ManuscriptReadiness['status'], string> = {
  unavailable: 'Denetlenemedi',
  blocked: 'Otomatik dizgi engellendi',
  review: 'Editör incelemesi gerekiyor',
  awaiting_layout: 'Şablon ve stil kontrolüne geçilebilir',
};

type Props = {
  projectId: string;
  articles: Array<StructuredArticle | ArticleSummary>;
  current: StructuredArticle | ArticleSummary;
};
export function ManuscriptReadinessPanel({ projectId, articles, current }: Props) {
  const [results, setResults] = useState<Record<string, ManuscriptReadiness | null>>({});
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  function cancel() {
    active.current?.abort();
    active.current = null;
    setProgress(null);
  }
  async function inspect(queue: Array<StructuredArticle | ArticleSummary>) {
    if (active.current) return;
    const task = new AbortController();
    active.current = task;
    setProgress({ done: 0, total: queue.length });
    setResults(previous => {
      const next = { ...previous };
      for (const article of queue) delete next[article.sourceFileId];
      return next;
    });
    for (const [index, article] of queue.entries()) {
      if (task.signal.aborted) return;
      const file = article.sourceFileId;
      const url = '/api/projects/' + encodeURIComponent(projectId) + '/files/' +
        encodeURIComponent(file) + '/manuscript-readiness?sourceSha256=' + encodeURIComponent(article.sourceSha256);
      let result: ManuscriptReadiness | null = null;
      try {
        const response = await apiFetch(url, { signal: task.signal, cache: 'no-store' });
        if (response.ok) {
          const report = ManuscriptReadinessSchema.parse(await response.json());
          if (report.fileId === file && report.sourceSha256 === article.sourceSha256) result = report;
        }
      } catch {
        if (task.signal.aborted) return;
      }
      if (task.signal.aborted) return;
      setResults(previous => ({ ...previous, [file]: result }));
      setProgress({ done: index + 1, total: queue.length });
    }
    if (active.current === task) {
      active.current = null;
      setProgress(null);
    }
  }
  const checked = articles.filter(a => Object.hasOwn(results, a.sourceFileId));
  const attention = checked.filter(a => results[a.sourceFileId]?.status !== 'awaiting_layout');
  const report = results[current.sourceFileId];
  return (
    <section aria-label="Word dizgi ön kontrolü" className="rounded-md border border-[#D6CEBE] bg-[#FBF9F5] p-4 space-y-3 text-sm text-[#44403C]">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="font-semibold text-[#1C1917] mr-auto">Dizgi ön kontrolü</h2>
        {progress ? (
          <button type="button" onClick={cancel} className="underline">Denetimi durdur</button>
        ) : <>
          <button type="button" className="underline" onClick={() => void inspect([current])}>Seçili yazıyı denetle</button>
          {articles.length > 1 && <button type="button" className="rounded bg-[#292524] text-white px-3 py-2"
            onClick={() => void inspect(articles)}>Tüm yazıları denetle ({articles.length})</button>}
        </>}
      </div>
      <p className="text-xs">Özgün Word dosyaları bu bilgisayarda incelenir. Şablon uyumu ve InDesign taşmaları ayrıca kontrol edilir.</p>
      <div role="status" aria-live="polite">
        {progress ? <p>{progress.total} yazıdan {progress.done} tanesi denetlendi.</p> :
          checked.length > 0 && <p>{checked.length} yazı denetlendi. {attention.length} yazı için işlem gerekiyor.</p>}
        {report === null && <p>Seçili yazı denetlenemedi. Dosyayı ve proje bağlantısını kontrol edip tekrar deneyin.</p>}
        {report && <p className="font-semibold mt-2">{labels[report.status]}</p>}
      </div>
      {report && report.issues.length > 0 && <ul className="space-y-2 list-disc pl-5">
        {report.issues.map(issue => <li key={issue.code}>
          {guidance[issue.code]}
          {issue.firstSourcePositions.length > 0 && <span className="block text-xs mt-1">
            Kaynaktaki ilk konumlar · {issue.firstSourcePositions.join(', ')}
          </span>}
        </li>)}
      </ul>}
      {checked.length > 1 && <details>
        <summary className="cursor-pointer font-medium">Yazıların sonuçlarını göster</summary>
        <ul className="divide-y divide-[#E7E2D8]">
          {checked.map(a => <li key={a.articleId} className="py-2 break-words">
            <bdi>{a.title}</bdi> · {labels[results[a.sourceFileId]?.status ?? 'unavailable']}
          </li>)}
        </ul>
      </details>}
    </section>
  );
}
