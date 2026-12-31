import React, { useEffect, useState } from 'react';
import type { IdmlInspectionReport } from '../../packages/contracts/src/r14/idml-inspection.ts';
import type { VersionedIssuePlan } from '../../packages/contracts/src/r14/issue-plan.ts';

type Props={
  report?:IdmlInspectionReport;
  sha256:string;
  articles:readonly {targetStoryId:string}[];
  images:VersionedIssuePlan['plannedImages'];
};
type Row={kind:string;page:string;description:string;priority:number};

async function inventory({report,sha256,articles,images}:Props,signal:AbortSignal) {
  if (!report || report.sha256!==sha256 || report.status!=='parsed') throw new Error();
  const assigned=new Set(articles.map(a=>a.targetStoryId));
  const planned=new Set(images?.map(i=>i.frameRef));
  const rows:Row[]=[];
  const locations=new Map<string,Set<string>>();
  for (const f of report.textFrames) {
    if (!f.parentStoryId || !f.parentStoryResolved || f.resolutionConfidence!=='exact') {
      rows.push({kind:'Eşlemesi belirsiz metin çerçevesi',page:(f.pageName||'—').slice(0,64),
        description:'InDesign’da içeriği ve görünürlüğü kontrol edin.',priority:0});
      continue;
    }
    if (!f.isVisible || f.spreadType!=='document-spread') continue;
    const pages=locations.get(f.parentStoryId)??new Set<string>();
    pages.add((f.pageName||'Etiketsiz').slice(0,64));
    locations.set(f.parentStoryId,pages);
  }
  for (const story of report.stories) {
    if (assigned.has(story.storyId) || !story.characterCount) continue;
    const pages=locations.get(story.storyId);
    rows.push({kind:pages?'Şablon metni':'Görünürlüğü belirsiz veya ana sayfada bulunan metin',
      page:pages?[...pages].slice(0,6).join(', '):'—',
      description:story.characterCount+' karakter · '+story.appliedParagraphStyles.slice(0,3).map(s=>s.slice(0,64)).join(', '),
      priority:pages?1:3});
  }
  const encoder=new TextEncoder();
  for (const [i,f] of report.imageFrames.entries()) {
    if (signal.aborted) return [];
    if (!f.linkedResourceUri) continue;
    if (planned.size) {
      const bytes=encoder.encode(JSON.stringify([sha256,'image-frame',i,f.frameId]));
      const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
      if (planned.delete(hash)) continue;
    }
    rows.push({kind:'Değiştirilmeyen görsel bağlantısı',page:(f.pageName||'—').slice(0,64),
      description:'Görselin bu sayıya ait olduğunu ve kullanım hakkını kontrol edin.',
      priority:f.isVisible && f.spreadType==='document-spread'?2:3});
  }
  if (planned.size) rows.push({kind:'Hedef bağlantı bulunamadı',page:'—',priority:0,
    description:planned.size+' görsel için yerleşim planını yeniden inceleyin.'});
  return rows.sort((a,b)=>a.priority-b.priority);
}

export function TemplateCarryover(props:Props) {
  const [rows,setRows]=useState<Row[]|null>();
  const [offset,setOffset]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    setRows(undefined);
    setOffset(0);
    void inventory(props,controller.signal).then(result=>{
      if (!controller.signal.aborted) setRows(result);
    }).catch(()=>{if (!controller.signal.aborted) setRows(null);});
    return ()=>controller.abort();
  },[props.report,props.articles,props.images,props.sha256]);
  if (rows===undefined) return <p role="status">Şablon içeriği listeleniyor…</p>;
  if (!rows) return <p role="alert">Şablondan kalan içerik listelenemedi. Önceki sayının metin ve görsellerini InDesign’da inceleyin.</p>;
  if (!rows.length) return null;
  return <details className="w-full rounded bg-amber-50 p-3 text-stone-900">
    <summary className="cursor-pointer font-semibold">Önceki sayıdan kalabilecek içerik · {rows.length} kayıt</summary>
    <p>Kaynak şablon ve yerleşim planı karşılaştırıldı. Başlıklar ve sayfa numaraları bilinçli olarak korunmuş olabilir.
      Kayıtlar silinmedi. Sayfa etiketleri şablona aittir.</p>
    <ul className="divide-y divide-amber-200">{rows.slice(offset,offset+8).map((row,i)=>
      <li className="py-1 break-words" key={offset+i}>{row.kind} · <bdi>{row.page}</bdi> · <bdi>{row.description}</bdi></li>)}</ul>
    {rows.length>8 && <div className="flex items-center gap-3">
      <button type="button" disabled={!offset} onClick={()=>setOffset(offset-8)}>Önceki kayıtlar</button>
      <span role="status">{offset+1}–{Math.min(offset+8,rows.length)} / {rows.length}</span>
      <button type="button" disabled={offset+8>=rows.length} onClick={()=>setOffset(offset+8)}>Sonraki kayıtlar</button>
    </div>}
  </details>;
}
