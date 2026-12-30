import { AgentProofAccess } from './AgentProofAccess.tsx';
import { NativeProofPages } from './NativeProofPages.tsx';
import React, { useRef, useState } from 'react';
import { callExecutionAuthority as call, ExecutionAuthorityClientError } from '../lib/execution-authority-client.ts';
import { apiFetch } from '../lib/local-api-token.ts';
import type { readNativeDelivery } from '../server/native-issue-delivery.ts';

type Receipt = Awaited<ReturnType<typeof readNativeDelivery>>['receipt'];
type Selection = {
  trackingConsent?: { mode: 'uniform-zero-tracking-v1'; maximum: 0 | 5 | 10; paragraphFlow?:true };
  imageConsent?: { localUseConfirmed: true; items: Array<{ frameRef: string; sourceSha256: string; fit: 'cover' | 'contain' }> };
  planId: string; expectedVersion: number; compositionId: string; derivativeSha256: string };
type Status = {
  runId: string; state: string; scopeDigest: string; admissionId: string | null; pendingApprovalId?: string;
  retirementDigest: string | null; approvalExpiresAt?: number;
  scope: { descriptor?: { trackingConsent?: Selection['trackingConsent'] }; approvalScope: { nativeCompositionId: string; nativeComposedIdmlSha256: string;
    planId: string; planVersion: number; nativePdfExportPreset: string } };
};
const labels: Record<string, string> = {
  created: 'Onay bekliyor', retired: 'Önceki izin kapatıldı', approved: 'Onay alındı',
  queued: 'Başlatılmaya hazır', reserved: 'İşlem ayrıldı', dispatching: 'InDesign işlemi sürüyor',
  succeeded: 'İşlem tamamlandı', failed: 'İşlem başarısız', unknown: 'Sonuç belirsiz', retiring: 'İzin kapatılıyor',
};
const requirements = {
  mac: 'macOS gerekli.', runtime: 'InDesign betiğini kurun.', key: 'Yerel yayın anahtarını hazırlayın.',
  pdfinfo: 'Poppler pdfinfo bulunamadı.', pdftotext: 'Poppler pdftotext bulunamadı.',
  sources: 'Yazı eşlemelerini, görselleri ve kaynak sürümlerini kontrol edin.',
  pageMinimum: 'Bu yayın akışı en az iki sayfa gerektiriyor.',
};
const problems: Record<string, string> = {
  NATIVE_OVERSET_DETECTED: 'Metin taştı. Yazıyı kısaltmadan devam sayfası veya başka çerçeve planlayın.',
  NATIVE_OVERSET_MEASUREMENT_UNAVAILABLE: 'Metin taşması ölçülemedi.',
  NATIVE_MISSING_FONTS: 'Eksik fontları InDesign’da kontrol edin.',
  NATIVE_TYPOGRAPHY_MISMATCH: 'Yazı stili veya font ölçüleri değişti.',
  NATIVE_LINKS: 'Bağlantısı eksik veya değişmiş dosyalar var.',
  NATIVE_STORY_IDENTITY_MISMATCH: 'InDesign metin zinciri IDML ile eşleşmedi.',
  NATIVE_COMPOSED_INSPECTION_FAILED: 'InDesign belge denetimi tamamlanamadı.',
  NATIVE_PDF_FAILED: 'PDF dışa aktarımı veya prova doğrulaması başarısız.',
  PDF_TEXT_COVERAGE_FAILED: 'Prova metnini ve yazı sırasını kaynaklarla karşılaştırın.',
  NATIVE_HOST_UNAVAILABLE: 'InDesign kurulumunu ve otomasyon izinlerini kontrol edin.',
  NATIVE_ISSUE_CHANGED: 'Yazı veya kaynak sürümü değişti.',
};
export function NativeIssuePanel({ selection: original, title, articles }: {
  selection: Selection; title: string; articles: number;
}) {
  const [tracking,setTracking] = useState<0 | 5 | 10>(0);
  const [paragraphFlow,setParagraphFlow]=useState(false);
  const selection: Selection = tracking || paragraphFlow ? { ...original, trackingConsent: { mode: 'uniform-zero-tracking-v1', maximum: tracking,...(paragraphFlow?{paragraphFlow:true as const}:{}) } } : original;
  const [status, setStatus] = useState<Status>();
  const [receipt, setReceipt] = useState<Receipt>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [launchAfterApproval,setLaunchAfterApproval]=useState(false);
  const [approved, setApproved] = useState(false);
  const [proof, setProof] = useState(false);
  const lock = useRef(false);
  async function delivery(runId: string, kind: 'summary' | 'pdf' | 'indd' | 'package' | 'contents') {
    const response = await apiFetch('/api/native-issue-delivery', {
      method: 'POST', cache: 'no-store', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...selection, kind, runId }),
    });
    if (!response.ok) throw new Error('DELIVERY_UNAVAILABLE');
    if (kind === 'summary') {
      const data: Receipt = await response.json();
      if (data.composed !== selection.derivativeSha256 || data.articles.length !== articles ||
          data.images.length !== (selection.imageConsent?.items.length ?? 0) ||
          data.images.some((row, i) => {
            const expected = selection.imageConsent?.items[i];
            return !expected || row.sha256 !== expected.sourceSha256 || row.fit !== expected.fit || row.frameRef !== expected.frameRef;
          })) throw new Error();
      setReceipt(data);
      return;
    }
    const bytes = await response.arrayBuffer();
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
      n => n.toString(16).padStart(2, '0')).join('');
    if (response.headers.get('X-Validation-Status') !== (kind==='contents'?'editor-review-required':'native-app-verified') ||
        (kind==='contents' && response.headers.get('X-Proof-SHA256')!==receipt?.pdf.sha256) ||
        digest !== response.headers.get('X-Artifact-SHA256') || (kind !== 'package' && kind!=='contents' && digest !== receipt?.[kind].sha256)) throw new Error();
    const href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
    const a = document.createElement('a');
    a.download = 'folioweave-v' + selection.expectedVersion + '-' + digest.slice(0, 16) + '.' + (kind === 'package' ? 'zip' : kind==='contents'?'rtf':kind);
    a.href = href;
    document.body.appendChild(a);
    try { a.click(); } finally { a.remove(); window.setTimeout(() => URL.revokeObjectURL(href), 60000); }
    setNotice('Dosya bütünlüğü doğrulandı. İndirme başlatıldı.');
  }
  async function load(runId: string, scopeDigest: string) {
    const current = await call<'status', Status>('status', { runId });
    const scope = current.scope.approvalScope;
    if (Boolean(current.scope.descriptor?.trackingConsent?.paragraphFlow)!==paragraphFlow || (current.scope.descriptor?.trackingConsent?.maximum ?? 0) !== tracking ||
        current.runId !== runId || current.scopeDigest !== scopeDigest ||
        scope.nativeCompositionId !== selection.compositionId || scope.planId !== selection.planId ||
        scope.planVersion !== selection.expectedVersion || scope.nativeComposedIdmlSha256 !== selection.derivativeSha256) {
      throw new Error('SCOPE_CHANGED');
    }
    setStatus(current);
    return current;
  }
  async function act(action: 'prepare' | 'refresh' | 'approve' | 'cancel' | 'execute' | 'pdf' | 'indd' | 'package' | 'contents') {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice('');
    setApproved(false);
    try {
      if (action === 'prepare') {
        const created = await call<'create-run', { runId: string; scopeDigest: string }>('create-run', { scopeRequest: selection });
        const state = await load(created.runId, created.scopeDigest);
        if (state.state === 'succeeded') await delivery(state.runId, 'summary');
        return;
      }
      if (!status) return;
      const { runId, scopeDigest } = status;
      const current = await load(runId, scopeDigest);
      if (action === 'refresh') {
        if (current.state === 'succeeded') await delivery(runId, 'summary');
        return;
      }
      if (current.state !== status.state || current.admissionId !== status.admissionId ||
          current.pendingApprovalId !== status.pendingApprovalId || current.retirementDigest !== status.retirementDigest) {
        setNotice('İşlem durumu değişti. Güncel bilgileri inceleyin.');
        return;
      }
      if (action === 'pdf' || action === 'indd' || action === 'package' || action==='contents') {
        if (current.state === 'succeeded') await delivery(runId, action);
        return;
      }
      if (action === 'approve' || action === 'execute') {
        const response = await apiFetch('/api/native-issue-readiness', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(selection),
        });
        if (!response.ok) throw new Error('READINESS_UNAVAILABLE');
        const facts = await response.json();
        const missing = Object.entries(requirements).filter(([key]) => facts[key] !== true);
        if (missing.length) {
          setNotice(missing.map(([, explanation]) => explanation).join(' '));
          return;
        }
      }
      if (action === 'approve' && approved && ['created', 'retired'].includes(current.state)) {
        const { approvalId } = await call<'issue-approval', { approvalId: string }>('issue-approval', {
          runId, expiresInSeconds: 600, ...(current.retirementDigest ? { retirementDigest: current.retirementDigest } : {}),
        });
        await call('admit', { runId, approvalId, idempotencyKey: approvalId });
        if (launchAfterApproval) {
          setLaunchAfterApproval(false);
          const queued=await load(runId,scopeDigest);
          if (queued.state!=='queued' || !queued.admissionId) throw new Error('QUEUE_CHANGED');
          await call('execute',{runId,admissionId:queued.admissionId});
        }
      } else if (action === 'cancel' && current.state === 'approved' && current.pendingApprovalId) {
        const approvalId = current.pendingApprovalId;
        if (current.approvalExpiresAt && current.approvalExpiresAt <= Date.now()) {
          await call('expire-approval', { runId, approvalId });
        } else await call('revoke-approval', { runId, approvalId });
      } else if (action === 'cancel' && current.state === 'queued' && current.admissionId) {
        await call('retire', { runId, admissionId: current.admissionId });
      } else if (action === 'execute' && current.state === 'queued' && current.admissionId && approved) {
        await call('execute', { runId, admissionId: current.admissionId });
      }
      const updated = await load(runId, scopeDigest);
      if (updated.state === 'succeeded') await delivery(runId, 'summary');
    } catch (error) {
      setReceipt(undefined);
      const problem = error instanceof ExecutionAuthorityClientError ? problems[error.code] : undefined;
      setNotice(problem ? problem + ' Yeniden başlatmadan önce işlem durumunu kontrol edin.'
        : error instanceof ExecutionAuthorityClientError && error.status === 401
        ? 'Bu tarayıcıyı yerel uygulamayla eşleyin.'
        : error instanceof ExecutionAuthorityClientError && error.code === 'execution_authority_not_provisioned'
          ? 'Yerel InDesign çalıştırma yetkisi kurulmamış.'
          : action === 'prepare' ? 'İşlem kaydı açılamadı. Yerel yetkiyi, şablonu ve plan sürümünü kontrol edin.'
          : 'Sonuç doğrulanamadı. İşlemi tekrarlamadan önce durumu yenileyin.');
      if (status && (action === 'execute' || action === 'approve' || action === 'cancel')) {
        setStatus(undefined);
        try { await load(status.runId, status.scopeDigest); } catch { /* Never retry a mutation. */ }
      }
    } finally { lock.current = false; setBusy(false); }
  }
  return <details className="w-full border-t pt-2">
    <summary className="cursor-pointer font-semibold">InDesign’da diz ve PDF prova al</summary>
    <fieldset className="space-y-3 py-3" disabled={busy}>
      <p><bdi>{title}</bdi> · Sürüm {selection.expectedVersion} · {articles} yazı · IDML {selection.derivativeSha256.slice(0, 12)}</p>
      <p>Önce açık InDesign belgelerini kaydedip kapatın. Uygulama ayrı bir kopyayı dizip taşmaları kontrol eder,
        INDD dosyasını yeniden açar ve PDF prova oluşturur. Yayın onayı editöre aittir.</p>
      <label className="block"><input type="checkbox" disabled={busy || !!status} checked={paragraphFlow}
        onChange={event=>setParagraphFlow(event.target.checked)} /> Son çerçevede sütunları dengele, tanınan başlıkları sonraki satırla tut ve tek satırları önlemeyi dene.</label>
      <label className="block">Taşma halinde harf aralığı
        <select className="ml-2" disabled={busy || !!status} value={tracking}
          onChange={e=>setTracking(e.target.value==='10'?10:e.target.value==='5'?5:0)}>
          <option value="0">Değiştirme</option>
          <option value="5">En fazla 5/1000 em daralt</option>
          <option value="10">En fazla 10/1000 em daralt</option>
        </select>
      </label>
      {tracking>0 && <p>Yalnızca taşan yazılarda ve harf aralığı baştan sona sıfırsa uygulanır.
        Metin, punto ve çerçeveler korunur. Kilitli planlarda kullanılamaz. Başarısız deneme kaydedilmez.</p>}
      <button type="button" className="underline" onClick={() => void act(status ? 'refresh' : 'prepare')}>
        {status ? 'Durumu yenile' : 'İşlem kaydını hazırla veya bul'}</button>
      {status && <>
        <p>{labels[status.state] ?? 'Durum bilinmiyor'} · PDF ayarı <bdi>{status.scope.approvalScope.nativePdfExportPreset}</bdi></p>
        {['created', 'retired', 'queued'].includes(status.state) && <>
          <label className="flex gap-2"><input type="checkbox" checked={approved} onChange={e => setApproved(e.target.checked)} />
            {status.state === 'queued' ? 'InDesign hazır. Bu kopyada dizgiyi şimdi başlatmak istiyorum.' :
              'Bu sürümden ayrı INDD ve PDF üretilmesi için 10 dakikalık işlem izni veriyorum.'}</label>
          {status.state!=='queued' && <label className="flex gap-2"><input type="checkbox" checked={launchAfterApproval}
            onChange={e=>setLaunchAfterApproval(e.target.checked)} />InDesign hazır. Onaydan sonra bu kopyayı hemen diz ve prova oluştur.</label>}
          <button type="button" className="underline" disabled={!approved}
            onClick={() => void act(status.state === 'queued' ? 'execute' : 'approve')}>
            {status.state === 'queued' ? 'InDesign işlemini başlat' : launchAfterApproval?'Onayla ve şimdi başlat':'Onayla ve sıraya al'}</button>
        </>}
        {['approved', 'queued'].includes(status.state) && <button type="button" className="ml-3 underline"
          onClick={() => void act('cancel')}>İzni iptal et</button>}
        {['unknown', 'dispatching', 'reserved', 'retiring'].includes(status.state) &&
          <p>Yeni işlem başlatmayın. InDesign ve işlem kaydı kesinleşene kadar bekleyin.</p>}
        <AgentProofAccess key={'monitor-'+status.runId} selection={selection} runId={status.runId} monitor />
        <details><summary>İşlem ayrıntıları</summary><code>{status.runId}</code></details>
      </>}
      {receipt && status?.state === 'succeeded' && <>
        <p>{receipt.pages} sayfa · INDD yeniden açıldı. Metin taşması saptanmadı. Baskı ve görsel kontrol gerekli.</p>
        {receipt.flowAdjustments && <p>{receipt.flowAdjustments.rolledBack?'Dizgi ayarları geri alındı.':
          receipt.flowAdjustments.balanced+' çerçevede sütun dengesi, '+receipt.flowAdjustments.keeps+' paragrafta satır koruması uygulandı.'}</p>}
        {receipt.fitChanges?.map(change => <p key={change.position}>{change.position}. yazı · Harf aralığı
          {change.tracking}/1000 em · {change.attempts} deneme · Görsel olarak inceleyin.</p>)}
        {receipt.images.length > 0 && <p>{receipt.images.length} görselin bağlantısı ve kadrajı yeniden açılan belgede denetlendi.
          Paketi açtıktan sonra Links klasörünü INDD ile birlikte tutun. Diğer şablon görselleri ve fontlar pakete dahil değildir.</p>}
        <div className="flex gap-4 flex-wrap">
          <button type="button" className="underline" onClick={() => setProof(!proof)}>{proof ? 'Provayı kapat' : 'Sayfa ve formaları incele'}</button>
          <button type="button" className="underline" onClick={() => void act('package')}>INDD, PDF ve onaylı görselleri indir</button>
          <button type="button" className="underline" onClick={() => void act('indd')}>Düzenlenebilir INDD indir</button>
          {receipt.pageLabels && <button type="button" className="underline" onClick={()=>void act('contents')}>İçindekiler taslağını indir (RTF)</button>}
          <button type="button" className="underline" onClick={() => void act('pdf')}>PDF prova indir</button>
        </div>
        {receipt.pageLabels && <p>İçindekiler taslağı ilk dizilmiş metnin sayfa etiketini kullanır. Başlıkları ve basılı sayfa numaralarını kontrol edin. Mizanpaj değişirse taslağı yeniden oluşturun.</p>}
        <AgentProofAccess key={status.runId} selection={selection} runId={status.runId} />
        {proof && <NativeProofPages receipt={receipt} request={{ ...selection, runId: status.runId }} />}
        <details><summary>Yazı akışı ve görsel çözünürlükleri</summary>
          {receipt.articles.map(a => <p key={a.position}>{a.position}. yazı · {a.frameCount} çerçeve ·
            {a.firstComposedPageIndex !== null && a.lastComposedPageIndex !== null
              ? ' Belge sayfaları ' + (a.firstComposedPageIndex + 1) + '–' + (a.lastComposedPageIndex + 1) : ' Sayfa aralığı ölçülemedi'}
            {a.emptyFrameCount > 0 && ' · Boş çerçeve ' + a.emptyFrameCount}
            {a.singleLineFramePageIndices.length > 0 && ' · Tek satırlı çerçeveleri inceleyin ' + a.singleLineFramePageIndices.map(n => n + 1).join(', ')}</p>)}
          {receipt.graphicReview ? <>
            <p>{receipt.graphicReview.total} grafikten {receipt.graphicReview.measured} tanesinde çözünürlük ölçüldü.</p>
            {receipt.graphicReview.lowestResolutions.map((g, i) => <p key={i}>
              {g.pageIndex === null ? 'Sayfa bilinmiyor' : 'Sayfa ' + (g.pageIndex + 1)} · {Math.floor(g.minimumPpi)} ppi</p>)}
          </> : <p>Görsel ölçümleri alınamadı.</p>}
        </details>
      </>}
      <p role="status">{busy ? 'İşlem sürüyor…' : notice}</p>
      {notice.includes('eşleyin') && <a href="/local-pairing" target="_blank" rel="noreferrer">Tarayıcıyı eşleştir</a>}
    </fieldset>
  </details>;
}
