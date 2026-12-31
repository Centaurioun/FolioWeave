import { TemplateCarryover } from './TemplateCarryover.tsx';
import { NativeIssuePanel } from './NativeIssuePanel.tsx';
import React, { useState } from 'react';
import { isIssueCompositionRecordComplete, type IssueCompositionRecord } from '../../packages/contracts/src/r14/issue-composition.ts';
import type { IdmlInspectionReport } from '../../packages/contracts/src/r14/idml-inspection.ts';
import type { VersionedIssuePlan } from '../../packages/contracts/src/r14/issue-plan.ts';
import type { UploadedFileRecord } from '../../packages/contracts/src/r14/project-files-and-ai.ts';
import { apiFetch } from '../lib/local-api-token.ts';

export function StructuralDeliveries({ plan, records, files = [], reports }: { reports?:Record<string,IdmlInspectionReport>; plan: VersionedIssuePlan; records: IssueCompositionRecord[]; files?: UploadedFileRecord[] }) {
  const [nativeApproval, setNativeApproval] = useState<string | null>(null);
  const [approved, setApproved] = useState<string | null>(null);
  const images = [...new Map((plan.plannedImages ?? []).map(row => [row.sourceSha256,
    files.find(f => f.fileId === row.fileId && f.kind === 'image' && f.projectId === plan.projectId && f.sha256 === row.sourceSha256)] as const))];
  const [active, setActive] = useState('');
  const [message, setMessage] = useState('');
  const completed = records.filter(isIssueCompositionRecordComplete).filter(record =>
    record.planId === plan.planId && record.projectId === plan.projectId && record.planVersion === plan.version &&
    record.articles.length === plan.articles.length && record.derivativeSha256);
  if (!completed.length || plan.isSampleData) return null;
  async function download(compositionId: string, derivativeSha256: string, linked = false) {
    if (linked && (approved !== compositionId || !images.length || images.some(([, file]) => !file))) return;
    setApproved(null);
    setActive(compositionId);
    setMessage('Yazılar, şablon, türev ve denetim kaydı karşılaştırılıyor…');
    try {
      const response = await apiFetch(linked ? '/api/linked-image-delivery' : '/api/structural-delivery', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: plan.projectId, planId: plan.planId,
          expectedVersion: plan.version, compositionId, derivativeSha256,
          ...(linked ? { approvedImageHashes: images.map(([hash]) => hash), rightsConfirmed: true,
            createSeparateLinkedCopy: true } : {}) }),
      });
      if (!response.ok || response.headers.get('X-Validation-Status') !== 'structural') throw new Error();
      const bytes = await response.arrayBuffer();
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
        value => value.toString(16).padStart(2, '0')).join('');
      if (digest !== response.headers.get('X-Artifact-SHA256')) throw new Error();
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = 'folioweave-v' + plan.version + '-' + derivativeSha256.slice(0, 16) + (linked ? '-linked-' + digest.slice(0, 10) + '.zip' : '-structural.zip');
      document.body.appendChild(a);
      try { a.click(); } finally { a.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 60000); }
      if (linked) {
        setMessage('Bağlantılı kopya indiriliyor. Paketi açın ve Links klasörünü IDML ile birlikte tutun. InDesign’da bağlantıları, önizlemeleri ve kadrajları doğrulayın.');
        return;
      }
      const paragraphs = response.headers.get('X-Editorial-Paragraphs');
      const runs = response.headers.get('X-Editorial-Runs');
      const remaining = response.headers.get('X-Remaining-Text-Stories');
      const frames = response.headers.get('X-Image-Frames');
      const fonts = response.headers.get('X-Font-Names');
      setMessage('Paket bütünlüğü doğrulandı. İndirme başlatıldı. ' +
        (paragraphs && runs ? paragraphs + ' paragraf ve ' + runs + ' kaynak biçim aralığı karşılaştırıldı. ' : '') +
        (remaining && frames && fonts ? 'IDML arşivinde yazı hedefleri dışında ' + remaining +
          ' metinli öykü var. ' + frames + ' görsel çerçevesini ve ' + fonts +
          ' font adını InDesign’da kontrol edin. Ayrıntılar paketteki output-review.json kaydında.' : ''));
    } catch {
      setMessage(linked ? 'Bağlantılı kopya oluşturulamadı. Tarayıcı eşleştirmesini, mevcut görsel bağlantılarını, dosya türlerini ve plan sürümünü kontrol edin. Standart paketi ayrıca indirebilirsiniz.' :
        'Paket doğrulanamadı. Güncel planı ve kaynak bağlantılarını kontrol edin.');
    } finally { setActive(''); }
  }
  return <section className="rounded-md border border-stone-300 bg-white p-5 space-y-3 text-sm">
    <h2 className="font-serif-editorial text-xl font-semibold">Dizilmiş IDML kopyaları</h2>
    <p>Planın {plan.version}. sürümü · {plan.articles.length} yazı. Paket, türev IDML dosyasını ve yapısal denetim kayıtlarını içerir. Kaynak belgeler, fontlar ve bağlantılı görseller pakete eklenmez.</p>
    {Boolean(plan.plannedImages?.length) && <p className="rounded bg-amber-50 p-3">
      {plan.plannedImages?.length} görsel eşlemesi için pakette yerleşim talimatları bulunur.
      Standart IDML paketinde görseller yerleştirilmez. Otomatik yerleşim için InDesign seçeneğini açın.
    </p>}
    <p>InDesign’da sayfaları, metin taşmalarını, fontları ve bağlantıları ayrıca kontrol edin.</p>
    {completed.map(record => <div tabIndex={-1} id={'fw-output-'+record.requestDigest+'-'+record.derivativeSha256} key={record.compositionId} className="flex flex-wrap items-center justify-between gap-2">
      <span>{new Date(record.updatedAt).toLocaleString('tr-TR')} · {record.warnings.length} uyarı</span>
      <button type="button" className="underline" disabled={Boolean(active)}
        onClick={() => void download(record.compositionId, record.derivativeSha256!)}>
        {active === record.compositionId ? 'Hazırlanıyor…' : 'Doğrula ve IDML paketini indir'}
      </button>
      {!images.length && !plan.sectionConstraints?.length && <TailPageCopy key={record.derivativeSha256+'-'+plan.version}
        plan={plan} compositionId={record.compositionId} derivativeSha256={record.derivativeSha256!} />}
      <TemplateCarryover report={reports?.[record.idmlSourceFileId]} sha256={record.idmlSourceSha256}
        articles={record.articles} images={plan.plannedImages} />
      {images.length > 0 && <details className="w-full border-t pt-2">
        <summary className="cursor-pointer font-semibold">InDesign’da görselleri yerleştir</summary>
        <p>Ayrı çalışma kopyasında seçilen boş çerçevelere görsel eklenecek, dolu çerçevelerde bağlantı değiştirilecek.</p>
        <ul className="max-h-72 overflow-auto">
          {plan.plannedImages?.map(row => {
            const file = images.find(([hash]) => hash === row.sourceSha256)?.[1];
            const article = plan.articles.find(a => a.articleId === row.articleId);
            return <li className="flex gap-2 items-center py-2" key={row.frameRef}>
              {file && <img loading="lazy" className="object-contain w-24 h-20" alt=""
                src={'/api/files/' + encodeURIComponent(file.fileId) + '/download?inline=1'} />}
              <span>{article?.position}. yazı · <bdi>{file?.sanitizedName ?? 'Görsel bulunamadı'}</bdi>
                {' · '}{row.fit === 'cover' ? 'Merkezden kırp ve doldur' : 'Tamamını ortalayarak sığdır'}</span>
            </li>;
          })}
        </ul>
        <label className="flex gap-2">
          <input type="checkbox" disabled={images.some(([, f]) => !f)}
            checked={nativeApproval === record.compositionId}
            onChange={e => setNativeApproval(e.target.checked ? record.compositionId : null)} />
          Görselleri üst verileriyle yerel pakete alma hakkım var. Gösterilen kadrajların çalışma kopyasında uygulanmasını onaylıyorum.
        </label>
      </details>}
      {(!images.length || (nativeApproval === record.compositionId && !images.some(([, f]) => !f))) &&
        <NativeIssuePanel key={record.compositionId + record.derivativeSha256}
          selection={{ planId: plan.planId, expectedVersion: plan.version, compositionId: record.compositionId,
            derivativeSha256: record.derivativeSha256!, ...(plan.plannedImages?.length ? {
              imageConsent: { localUseConfirmed: true as const, items: plan.plannedImages.map(
                ({ frameRef, sourceSha256, fit }) => ({ frameRef, sourceSha256, fit })) },
            } : {}) }} title={plan.issueTitle} articles={plan.articles.length} />}
      {images.length > 0 && <details className="w-full border-t pt-2">
        <summary className="cursor-pointer">Ek seçenek · Görsellerle birlikte ayrı IDML kopyası</summary>
        <p>Yalnızca tekil, aynı türdeki mevcut JPEG ve PNG bağlantıları değiştirilebilir. Paket özgün görsel dosyalarını tüm üst verileriyle içerir.
          Bağlantıların InDesign’da açıldığı doğrulanmadı. Eski gömülü önizlemeler kalabilir. Kadraj uygulanmaz.</p>
        <ul className="max-h-56 overflow-auto">{images.map(([hash, file]) =>
          <li key={hash} className="flex gap-2 items-center py-1">
            {file && <img className="w-16 h-12 object-contain" loading="lazy" alt=""
              src={'/api/files/' + encodeURIComponent(file.fileId) + '/download?inline=1'} />}
            <bdi>{file?.sanitizedName ?? 'Kaynak bulunamadı'}</bdi>
          </li>)}</ul>
        <label className="flex gap-2 my-2">
          <input type="checkbox" checked={approved === record.compositionId} disabled={Boolean(active)}
            onChange={e => setApproved(e.target.checked ? record.compositionId : null)} />
          Listelenen görselleri bu pakete ekleme hakkım var. Ayrı IDML kopyasındaki bağlantıların değiştirilmesini onaylıyorum.
        </label>
        <button type="button" className="underline disabled:opacity-50"
          disabled={Boolean(active) || approved !== record.compositionId || images.some(([, f]) => !f)}
          onClick={() => void download(record.compositionId, record.derivativeSha256!, true)}>Görselleri ve bağlantılı kopyayı indir</button>
      </details>}
    </div>)}
    <p role="status">{message}</p>
  </section>;
}

function TailPageCopy({plan,compositionId,derivativeSha256}:{plan:VersionedIssuePlan;compositionId:string;derivativeSha256:string}) {
  const [count,setCount]=useState(1);
  const [preview,setPreview]=useState<{digest:string;currentPages:number;newPages:number;position:number;columns:number}>();
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  async function prepare() {
    if (busy) return;
    setBusy(true);
    setNotice('');
    try {
      const result=await apiFetch('/api/tail-pages',{method:'POST',cache:'no-store',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({projectId:plan.projectId,planId:plan.planId,expectedVersion:plan.version,
          compositionId,derivativeSha256,count,approvedDigest:preview?.digest})});
      if (!result.ok) throw new Error();
      if (!preview) {setPreview(await result.json());return;}
      const buffer=await result.arrayBuffer();
      const sha=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',buffer)),v=>v.toString(16).padStart(2,'0')).join('');
      if (sha!==result.headers.get('X-Artifact-SHA256') || result.headers.get('X-Validation-Status')!=='structural') throw new Error();
      const link=document.createElement('a');
      link.href=URL.createObjectURL(new Blob([buffer],{type:'application/octet-stream'}));
      link.download='continuation-'+sha.slice(0,16)+'.idml';
      link.click();
      window.setTimeout(()=>URL.revokeObjectURL(link.href),60000);
      setPreview(undefined);
      setNotice('İndirme başlatıldı. InDesign’da metin akışını, taşmaları ve sayfa numaralarını kontrol edin.');
    } catch {
      setPreview(undefined);
      setNotice('Kopya indirilemedi. Sayfa bütçesini, son yazının çerçevelerini ve yerel bağlantıyı kontrol edin.');
    } finally {setBusy(false);}
  }
  return <details className="w-full border-t pt-2">
    <summary>Son yazıya devam sayfası ekle</summary>
    <fieldset disabled={busy}>
      <label>Ek sayfa sayısı <select value={count} onChange={e=>{setCount(Number(e.target.value));setPreview(undefined);setNotice('');}}>
        {[1,2,3,4].map(n=><option key={n}>{n}</option>)}
      </select></label>
      {preview && <p>{preview.position}. yazı · {preview.currentPages} → {preview.newPages} sayfa · {preview.columns} sütun.
        Yeni sayfalara üst sayfa tasarımı aktarılmaz. Reklam ve sabit sayfa yerlerini onaydan önce kontrol edin.
        Taşma ölçülmedi. Mevcut teslim değişmez.</p>}
      <button type="button" className="underline ml-3" onClick={()=>void prepare()}>
        {preview?'Onayla ve ayrı IDML kopyasını indir':'Devam sayfalarını planla'}</button>
    </fieldset>
    <p role="status">{notice}</p>
  </details>;
}
