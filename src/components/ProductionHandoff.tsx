import React, { useEffect, useState } from 'react';
import { isIssueCompositionRecordComplete, type IssueCompositionRecord } from '../../packages/contracts/src/r14/issue-composition.ts';
import type { VersionedIssuePlan } from '../../packages/contracts/src/r14/issue-plan.ts';

function selection() {
  return typeof window==='undefined'?'':window.location.hash;
}

// Navigation only. Neither an approval nor a credential is accepted through a URL.
export function ProductionHandoff({records,plans,blocked,open}:{
  records:IssueCompositionRecord[];plans:VersionedIssuePlan[];blocked:boolean;open:(planId:string)=>boolean;
}) {
  const [fragment,setFragment]=useState(selection);
  useEffect(()=>{
    const update=()=>setFragment(selection());
    window.addEventListener('hashchange',update);
    return ()=>window.removeEventListener('hashchange',update);
  },[]);
  const match=/^#fw-review=([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(fragment);
  if (!match) return null;
  const candidates=records.filter(isIssueCompositionRecordComplete).filter(r=>
    r.requestDigest===match[1] && r.derivativeSha256===match[2]);
  const target=candidates.length===1?candidates[0]:undefined;
  const plan=target && plans.find(p=>!p.isSampleData && p.planId===target.planId &&
    p.version===target.planVersion && p.projectId===target.projectId && p.articles.length===target.articles.length);
  function dismiss() {
    if (selection()===fragment) window.history.replaceState(window.history.state,'',window.location.pathname+window.location.search);
    setFragment('');
  }
  return <section aria-label="InDesign inceleme isteği" className="rounded border border-stone-300 bg-white p-4 text-sm space-y-2">
    {plan && target ? <>
      <p><bdi>{plan.issueTitle}</bdi> · Sürüm {plan.version} · {plan.articles.length} yazı</p>
      <p>Yapısal kopya hazır. InDesign işlemi ayrıca onayınızı gerektirir.</p>
      <button type="button" className="rounded bg-stone-900 text-white px-3 py-2" disabled={blocked} onClick={()=>{
        if (blocked || selection()!==fragment || !open(plan.planId)) return;
        dismiss();
        requestAnimationFrame(()=>{
          const card=document.getElementById('fw-output-'+match[1]+'-'+match[2]);
          card?.focus();
          card?.scrollIntoView({block:'center'});
        });
      }}>InDesign seçeneklerini incele</button>
      {blocked && <p>Devam etmeden önce değişiklikleri kaydedin ve süren işlemin bitmesini bekleyin.</p>}
    </>:<p>Bu kopya etkin yayının güncel sayılarında bulunamadı. İlgili yayını seçin veya güncel inceleme bağlantısı isteyin.</p>}
    <button type="button" className="ml-3 underline" onClick={dismiss}>Kapat</button>
  </section>;
}
