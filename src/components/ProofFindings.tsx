import React, { useMemo, useState } from 'react';
import { proofReview } from '../server/production/proof-review.ts';

const labels:Record<string,string>={
  ARTICLE_RANGE_UNKNOWN:'Yazının sayfa aralığını kontrol edin.',
  UNMEASURED_FRAMES:'Ölçülemeyen metin çerçevelerini inceleyin.',
  EMPTY_FRAMES:'Boş çerçevelerin tasarıma uygunluğunu inceleyin.',
  SINGLE_LINE_FRAME:'Tek satır kalan çerçeveyi inceleyin.',
  TRACKING_ADJUSTED:'Daraltılmış harf aralığını gözden geçirin.',
  GRAPHICS_NOT_MEASURED:'Görsellerin çözünürlüğünü InDesign’da inceleyin.',
  UNKNOWN_RESOLUTION:'Bazı görsellerde çözünürlük ölçülemedi.',
  BELOW_REVIEW_PPI:'Görsel çözünürlüğü seçilen eşiğin altında.',
  FULL_RESOLUTION_LIST_UNAVAILABLE:'Diğer görsellerin çözünürlüğü için InDesign bağlantılarını inceleyin.',
};

export function ProofFindings({receipt,go,page}:{
  receipt:Parameters<typeof proofReview>[0];go:(page:number)=>void;page:number;
}) {
  const [threshold,setThreshold]=useState(300);
  const [offset,setOffset]=useState(0);
  const [seen,setSeen]=useState<Set<number>>(new Set());
  const queue=useMemo(()=>{
    try {return proofReview(receipt,offset,threshold);}
    catch {return null;}
  },[receipt,offset,threshold]);
  if (!queue) return <p role="alert">İnceleme listesi oluşturulamadı. PDF’yi ve InDesign belgesini doğrudan kontrol edin.</p>;
  return <details className="rounded border border-stone-300 bg-white p-3" open={queue.total>0}>
    <summary className="font-semibold cursor-pointer">Prova incelemesi · {queue.total} bulgu · {seen.size} incelendi</summary>
    <div className="flex flex-wrap gap-3 items-center mt-2">
      <label>Görsel uyarı eşiği <select value={threshold} onChange={event=>{
        setThreshold(Number(event.target.value));setOffset(0);setSeen(new Set());
      }}>
        {[150,200,240,300,350].map(n=><option key={n} value={n}>{n} ppi</option>)}
      </select></label>
      {queue.total>12 && <>
        <button type="button" disabled={!offset} onClick={()=>setOffset(Math.max(0,offset-12))}>Önceki bulgular</button>
        <span>{offset+1}–{offset+queue.items.length} / {queue.total}</span>
        <button type="button" disabled={queue.nextOffset===null}
          onClick={()=>setOffset(queue.nextOffset??offset)}>Sonraki bulgular</button>
      </>}
    </div>
    <p className="text-xs my-2">İşaretler yalnızca bu görünümde tutulur. Bir bulguyu incelemek yayın onayı vermez.</p>
    {!queue.total && <p>Bu ölçümlerde uyarı yok. Görsel kontrol yine de gerekli.</p>}
    <ol className="max-h-56 overflow-auto divide-y">
      {queue.items.map((item,i)=>{
        const id=offset+i;
        return <li key={id} className="flex flex-wrap items-center gap-2 py-2">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={seen.has(id)} onChange={event=>{
              const updated=new Set(seen);
              if (event.target.checked) updated.add(id); else updated.delete(id);
              setSeen(updated);
            }}/>
            <span>{item.priority==='inspect' && <strong>Öncelikli · </strong>}
              {item.position && item.position+'. yazı · '}{labels[item.code]??'Kontrol gerekli.'}
              {item.count && ' ('+item.count+')'}{item.ppi!==undefined && ' '+Math.floor(item.ppi)+' ppi'}
              {item.tracking!==undefined && ' '+item.tracking+'/1000 em'}
            </span>
          </label>
          {item.page && <button type="button" className="underline" aria-current={page===item.page?'page':undefined}
            onClick={()=>go(item.page!)}>Sayfa {item.page}</button>}
          {item.through && item.through!==item.page && <button type="button" className="underline"
            onClick={()=>go(item.through!)}>Son sayfa {item.through}</button>}
        </li>;
      })}
    </ol>
  </details>;
}
