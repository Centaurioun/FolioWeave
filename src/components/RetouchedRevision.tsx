import React,{useState} from 'react';
import type { VersionedIssuePlan } from '../../packages/contracts/src/r14/issue-plan.ts';
import type { UploadedFileRecord } from '../../packages/contracts/src/r14/project-files-and-ai.ts';
import { apiFetch } from '../lib/local-api-token.ts';
import type { retouchedLayout } from '../server/production/retouched-layout.ts';

type Preview=Extract<Awaited<ReturnType<typeof retouchedLayout>>,{kind:'preview'}>;
export function RetouchedRevision({plan,files,disabled}:{plan:VersionedIssuePlan;files:UploadedFileRecord[];disabled:boolean}) {
  const [id,select]=useState('');
  const [preview,setPreview]=useState<Preview>();
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const candidates=files.filter(f=>f.kind==='idml' && !f.isSampleData && f.status==='parsed' &&
    f.projectId===plan.projectId && !plan.articles.some(a=>a.targetIssueFileId===f.fileId));
  const file=candidates.find(f=>f.fileId===id);
  async function run() {
    if (!file || busy || disabled) return;
    setBusy(true);
    setMessage('');
    try {
      const response=await apiFetch('/api/retouched-revision',{method:'POST',cache:'no-store',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({projectId:plan.projectId,planId:plan.planId,
          expectedVersion:plan.version,layoutFileId:file.fileId,layoutSha256:file.sha256,approvedDigest:preview?.digest})});
      if (!response.ok) {
        const {error}=await response.json();
        const match=/^MANUAL_REVISION_REQUIRED_(\d+)_(\d+)$/.exec(error);
        if (match) {
          setMessage(match[1]+'. yazı'+(match[2]!=='0'?', '+match[2]+'. paragraf':'')+' için elle karşılaştırma gerekiyor. Kopya üretilmedi.');
          setPreview(undefined);
          return;
        }
        throw new Error();
      }
      if (!preview) {setPreview(await response.json());return;}
      const bytes=await response.arrayBuffer();
      const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
      if (response.headers.get('X-Artifact-SHA256')!==digest || response.headers.get('X-Validation-Status')!=='structural') throw new Error();
      const link=document.createElement('a');
      link.href=URL.createObjectURL(new Blob([bytes],{type:'application/octet-stream'}));
      link.download='revision-'+digest.slice(0,16)+'.idml';
      link.click();
      window.setTimeout(()=>URL.revokeObjectURL(link.href),60000);
      setPreview(undefined);
      setMessage('İndirme başlatıldı. Kopyayı InDesign’da açın, taşmaları ve sayfa numaralarını inceleyin.');
    } catch {setMessage('Güncel kaynakları, Word değişikliklerini ve tarayıcı eşleştirmesini kontrol edin.');setPreview(undefined);}
    finally {setBusy(false);}
  }
  return <details className="w-full border-t py-2">
    <summary>Elle düzenlenen sayıya Word değişikliklerini uygula</summary>
    <p>InDesign’dan dışa aktardığınız IDML dosyasını bu yayına ekleyin. Tek biçimli paragraflardaki değişiklikleri, eklemeleri, silmeleri ve taşımaları inceleyin. Çakışmalarda işlem durur.</p>
    <fieldset disabled={busy||disabled}>
      <label>Düzenlenen IDML <select value={id} onChange={e=>{select(e.target.value);setPreview(undefined);setMessage('');}}>
        <option value="">Dosya seçin</option>
        {candidates.map(f=><option value={f.fileId} key={f.fileId}>{f.sanitizedName} · {f.sha256.slice(0,8)}</option>)}
      </select></label>
      {preview && <>
        <p>{preview.edits.length} değişiklik uygulanacak. Word’den farklı {preview.preserved.length} paragraf düzenlendiği gibi kalacak.</p>
        <ul className="max-h-48 overflow-auto">{preview.edits.map((row,index)=><li key={row.position+'-'+row.paragraph+'-'+index}>
          {row.fromParagraph ? row.fromParagraph+'. paragraftan taşındı' : !row.before ? 'Ekleme' : !row.after ? 'Silme' : 'Metin değişikliği'} · {row.position}. yazı · {row.paragraph}. paragraf · {row.before} → {row.after} karakter
          <div className="whitespace-pre-wrap break-words">Önce <del><bdi>{row.previousText}</bdi></del></div>
          <div className="whitespace-pre-wrap break-words">Sonra <ins><bdi>{row.revisedText}</bdi></ins></div>
        </li>)}</ul>
      </>}
      <button type="button" className="ml-2 underline" disabled={!file} onClick={()=>void run()}>
        {preview?'Değişiklikleri onayla ve ayrı IDML indir':'Değişiklikleri karşılaştır'}</button>
    </fieldset>
    <p role="status">{message}</p>
  </details>;
}
