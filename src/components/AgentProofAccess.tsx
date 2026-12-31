import { useState, useEffect } from 'react';
import { apiFetch } from '../lib/local-api-token.ts';

type Access = { grant:string; expiresAt:number; allowPages:boolean };
export function AgentProofAccess({ selection,runId,monitor=false }:{selection:object;runId:string;monitor?:boolean}) {
  const [access,setAccess] = useState<Access>();
  const [pages,setPages] = useState(false);
  const [busy,setBusy] = useState(false);
  const [notice,setNotice] = useState('');
  useEffect(()=>{
    if (!access) return;
    const timer=window.setTimeout(()=>{
      setAccess(undefined);
      setPages(false);
      setNotice('Geçici erişim süresi doldu.');
    },Math.max(0,access.expiresAt-Date.now()));
    return ()=>window.clearTimeout(timer);
  },[access]);
  async function change() {
    setBusy(true);
    try {
      const response = await apiFetch('/api/native-proof-access',{
        method:'POST',cache:'no-store',credentials:'same-origin',headers:{'Content-Type':'application/json'},
        body:JSON.stringify(access ? {action:'revoke',grant:access.grant} : {action:monitor?'monitor':'share',...selection,runId,allowPages:pages}),
      });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (access) setPages(false);
      setAccess(access ? undefined : result);
      setNotice(access ? 'Erişim kapatıldı.' : 'Kodu yalnızca seçtiğiniz ajana verin.');
    } catch { setNotice('Erişim değişikliği doğrulanamadı. İşlem durumunu yenileyin.'); }
    finally { setBusy(false); }
  }
  return <details className="mt-3">
    <summary>{monitor?'InDesign işlem durumunu ajanla paylaş':'Prova incelemesini AI ajanıyla paylaş'}</summary>
    {monitor?<p>On dakika boyunca yalnızca işlem durumu ve varsa hata türü paylaşılır. Ajan belgeyi açamaz veya işlemi başlatamaz.</p>:<>
    <p>Bu sayının ölçümleri 10 dakika boyunca salt okunur paylaşılır. Kod yeni işlem başlatamaz.
      Ajan verileri kendi model sağlayıcısına iletebilir. Erişim pencere kapanınca süre sonuna kadar devam edebilir.</p>
    {!access && <label><input type="checkbox" checked={pages} disabled={busy}
      onChange={event=>setPages(event.target.checked)} /> Sayfa görüntülerini ve içerdikleri metinleri de paylaşmaya izin veriyorum.</label>}</>}
    {access && <p>Kod <code className="select-all break-all">{access.grant}</code> ·
      Bitiş {new Date(access.expiresAt).toLocaleTimeString('tr-TR')} · {monitor?'Yalnızca durum':access.allowPages?'Ölçümler ve görüntüler':'Yalnızca ölçümler'}</p>}
    <button type="button" className="underline block" disabled={busy} onClick={()=>void change()}>
      {access?'Erişimi kapat':'Geçici inceleme kodu oluştur'}</button>
    <p role="status">{notice}</p>
  </details>;
}
