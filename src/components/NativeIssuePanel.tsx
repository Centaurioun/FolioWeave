import { AgentProofAccess } from './AgentProofAccess.tsx';
import { NativeProofPages } from './NativeProofPages.tsx';
import React, { useRef, useState } from 'react';
import { callExecutionAuthority as call } from '../lib/execution-authority-client.ts';
import { apiFetch } from '../lib/local-api-token.ts';
import {
  buildTrackedSelection,
  checkReadinessRequirements,
  computeSha256Hex,
  executeApprovalMutation,
  executeCancelMutation,
  formatActionError,
  hasStatusSnapshotChanged,
  isDownloadAction,
  isMatchingReceipt,
  isMatchingStatusScope,
  isMatchingTrackingConsent,
  isValidDownloadResponse,
  STATUS_LABELS,
  triggerBrowserDownload,
  type DeliveryKind,
  type NativeIssueAction,
  type NativeIssueReceipt,
  type NativeIssueSelection,
  type NativeIssueStatus,
} from './neon106/native-issue-panel-helpers.ts';

function TrackingControls({
  disabled,
  paragraphFlow,
  tracking,
  onParagraphFlowChange,
  onTrackingChange,
}: {
  disabled: boolean;
  paragraphFlow: boolean;
  tracking: 0 | 5 | 10;
  onParagraphFlowChange: (checked: boolean) => void;
  onTrackingChange: (next: 0 | 5 | 10) => void;
}) {
  return (
    <>
      <label className="block">
        <input
          type="checkbox"
          disabled={disabled}
          checked={paragraphFlow}
          onChange={(event) => onParagraphFlowChange(event.target.checked)}
        />{' '}
        Son çerçevede sütunları dengele, tanınan başlıkları sonraki satırla tut ve tek satırları
        önlemeyi dene.
      </label>
      <label className="block">
        Taşma halinde harf aralığı
        <select
          className="ml-2"
          disabled={disabled}
          value={tracking}
          onChange={(e) =>
            onTrackingChange(e.target.value === '10' ? 10 : e.target.value === '5' ? 5 : 0)
          }
        >
          <option value="0">Değiştirme</option>
          <option value="5">En fazla 5/1000 em daralt</option>
          <option value="10">En fazla 10/1000 em daralt</option>
        </select>
      </label>
      {tracking > 0 && (
        <p>
          Yalnızca taşan yazılarda ve harf aralığı baştan sona sıfırsa uygulanır. Metin, punto ve
          çerçeveler korunur. Kilitli planlarda kullanılamaz. Başarısız deneme kaydedilmez.
        </p>
      )}
    </>
  );
}

function StatusControls({
  status,
  selection,
  approved,
  launchAfterApproval,
  onApprovedChange,
  onLaunchAfterApprovalChange,
  onAct,
}: {
  status: NativeIssueStatus;
  selection: NativeIssueSelection;
  approved: boolean;
  launchAfterApproval: boolean;
  onApprovedChange: (checked: boolean) => void;
  onLaunchAfterApprovalChange: (checked: boolean) => void;
  onAct: (action: NativeIssueAction) => void;
}) {
  const canApproveOrExecute = ['created', 'retired', 'queued'].includes(status.state);
  const canCancel = ['approved', 'queued'].includes(status.state);
  const isWaiting = ['unknown', 'dispatching', 'reserved', 'retiring'].includes(status.state);
  const isQueued = status.state === 'queued';

  return (
    <>
      <p>
        {STATUS_LABELS[status.state] ?? 'Durum bilinmiyor'} · PDF ayarı{' '}
        <bdi>{status.scope.approvalScope.nativePdfExportPreset}</bdi>
      </p>
      {canApproveOrExecute && (
        <>
          <label className="flex gap-2">
            <input
              type="checkbox"
              checked={approved}
              onChange={(e) => onApprovedChange(e.target.checked)}
            />
            {isQueued
              ? 'InDesign hazır. Bu kopyada dizgiyi şimdi başlatmak istiyorum.'
              : 'Bu sürümden ayrı INDD ve PDF üretilmesi için 10 dakikalık işlem izni veriyorum.'}
          </label>
          {!isQueued && (
            <label className="flex gap-2">
              <input
                type="checkbox"
                checked={launchAfterApproval}
                onChange={(e) => onLaunchAfterApprovalChange(e.target.checked)}
              />
              InDesign hazır. Onaydan sonra bu kopyayı hemen diz ve prova oluştur.
            </label>
          )}
          <button
            type="button"
            className="underline"
            disabled={!approved}
            onClick={() => onAct(isQueued ? 'execute' : 'approve')}
          >
            {isQueued
              ? 'InDesign işlemini başlat'
              : launchAfterApproval
                ? 'Onayla ve şimdi başlat'
                : 'Onayla ve sıraya al'}
          </button>
        </>
      )}
      {canCancel && (
        <button type="button" className="ml-3 underline" onClick={() => onAct('cancel')}>
          İzni iptal et
        </button>
      )}
      {isWaiting && (
        <p>Yeni işlem başlatmayın. InDesign ve işlem kaydı kesinleşene kadar bekleyin.</p>
      )}
      <AgentProofAccess
        key={'monitor-' + status.runId}
        selection={selection}
        runId={status.runId}
        monitor
      />
      <details>
        <summary>İşlem ayrıntıları</summary>
        <code>{status.runId}</code>
      </details>
    </>
  );
}

function ArticleFlowDetails({ receipt }: { receipt: NativeIssueReceipt }) {
  return (
    <details>
      <summary>Yazı akışı ve görsel çözünürlükleri</summary>
      {receipt.articles.map((a) => (
        <p key={a.position}>
          {a.position}. yazı · {a.frameCount} çerçeve ·
          {a.firstComposedPageIndex !== null && a.lastComposedPageIndex !== null
            ? ' Belge sayfaları ' +
              (a.firstComposedPageIndex + 1) +
              '–' +
              (a.lastComposedPageIndex + 1)
            : ' Sayfa aralığı ölçülemedi'}
          {a.emptyFrameCount > 0 && ' · Boş çerçeve ' + a.emptyFrameCount}
          {a.singleLineFramePageIndices.length > 0 &&
            ' · Tek satırlı çerçeveleri inceleyin ' +
              a.singleLineFramePageIndices.map((n) => n + 1).join(', ')}
        </p>
      ))}
      {receipt.graphicReview ? (
        <>
          <p>
            {receipt.graphicReview.total} grafikten {receipt.graphicReview.measured} tanesinde
            çözünürlük ölçüldü.
          </p>
          {receipt.graphicReview.lowestResolutions.map((g, i) => (
            <p key={i}>
              {g.pageIndex === null ? 'Sayfa bilinmiyor' : 'Sayfa ' + (g.pageIndex + 1)} ·{' '}
              {Math.floor(g.minimumPpi)} ppi
            </p>
          ))}
        </>
      ) : (
        <p>Görsel ölçümleri alınamadı.</p>
      )}
    </details>
  );
}

function ReceiptSummarySection({
  receipt,
  selection,
  runId,
  proof,
  onToggleProof,
  onAct,
}: {
  receipt: NativeIssueReceipt;
  selection: NativeIssueSelection;
  runId: string;
  proof: boolean;
  onToggleProof: () => void;
  onAct: (action: NativeIssueAction) => void;
}) {
  return (
    <>
      <p>
        {receipt.pages} sayfa · INDD yeniden açıldı. Metin taşması saptanmadı. Baskı ve görsel
        kontrol gerekli.
      </p>
      {receipt.flowAdjustments && (
        <p>
          {receipt.flowAdjustments.rolledBack
            ? 'Dizgi ayarları geri alındı.'
            : receipt.flowAdjustments.balanced +
              ' çerçevede sütun dengesi, ' +
              receipt.flowAdjustments.keeps +
              ' paragrafta satır koruması uygulandı.'}
        </p>
      )}
      {receipt.fitChanges?.map((change) => (
        <p key={change.position}>
          {change.position}. yazı · Harf aralığı {change.tracking}/1000 em · {change.attempts}{' '}
          deneme · Görsel olarak inceleyin.
        </p>
      ))}
      {receipt.linkRepairs && (receipt.linkRepairs.restored > 0 || receipt.linkRepairs.datesReset > 0) && (
        <p>
          Yeniden açmadan önce onaylı görsellerden {receipt.linkRepairs.restored} eksik dosya geri getirildi.
          {' '}{receipt.linkRepairs.datesReset} dosyanın değiştirilme tarihi düzeltildi.
        </p>
      )}
      {!receipt.reopenedLinkRoots && <p>Bağlantıların hangi klasörde olduğu doğrulanamadı.</p>}
      {receipt.reopenedLinkRoots && (
        <p>
          Links klasöründe {receipt.reopenedLinkRoots.inside}, başka klasörlerde {receipt.reopenedLinkRoots.outside} bağlantı var.
          {' '}{receipt.reopenedLinkRoots.unresolved} bağlantının konumu belirlenemedi.
          {(receipt.reopenedLinkRoots.outside > 0 || receipt.reopenedLinkRoots.unresolved > 0) &&
            ' Taşımadan önce bu bağlantıları InDesign’da inceleyin.'}
        </p>
      )}
      {receipt.images.length > 0 && (
        <p>
          {receipt.images.length} görselin bağlantısı ve kadrajı yeniden açılan belgede denetlendi.
          Paketi açtıktan sonra Links klasörünü INDD ile birlikte tutun. Diğer şablon görselleri ve
          fontlar pakete dahil değildir.
        </p>
      )}
      <div className="flex gap-4 flex-wrap">
        <button type="button" className="underline" onClick={onToggleProof}>
          {proof ? 'Provayı kapat' : 'Sayfa ve formaları incele'}
        </button>
        <button type="button" className="underline" onClick={() => onAct('package')}>
          INDD, PDF ve onaylı görselleri indir
        </button>
        <button type="button" className="underline" onClick={() => onAct('indd')}>
          Düzenlenebilir INDD indir
        </button>
        {receipt.pageLabels && (
          <button type="button" className="underline" onClick={() => onAct('contents')}>
            İçindekiler taslağını indir (RTF)
          </button>
        )}
        <button type="button" className="underline" onClick={() => onAct('pdf')}>
          PDF prova indir
        </button>
      </div>
      {receipt.pageLabels && (
        <p>
          İçindekiler taslağı ilk dizilmiş metnin sayfa etiketini kullanır. Başlıkları ve basılı
          sayfa numaralarını kontrol edin. Mizanpaj değişirse taslağı yeniden oluşturun.
        </p>
      )}
      <AgentProofAccess key={runId} selection={selection} runId={runId} />
      {proof && <NativeProofPages receipt={receipt} request={{ ...selection, runId }} />}
      <ArticleFlowDetails receipt={receipt} />
    </>
  );
}

export function NativeIssuePanel({
  selection: original,
  title,
  articles,
}: {
  selection: NativeIssueSelection;
  title: string;
  articles: number;
}) {
  const [tracking, setTracking] = useState<0 | 5 | 10>(0);
  const [paragraphFlow, setParagraphFlow] = useState(false);
  const selection = buildTrackedSelection(original, tracking, paragraphFlow);
  const [status, setStatus] = useState<NativeIssueStatus>();
  const [receipt, setReceipt] = useState<NativeIssueReceipt>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [launchAfterApproval, setLaunchAfterApproval] = useState(false);
  const [approved, setApproved] = useState(false);
  const [proof, setProof] = useState(false);
  const lock = useRef(false);

  async function delivery(runId: string, kind: DeliveryKind) {
    const response = await apiFetch('/api/native-issue-delivery', {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...selection, kind, runId }),
    });
    if (!response.ok) throw new Error('DELIVERY_UNAVAILABLE');
    if (kind === 'summary') {
      const data: NativeIssueReceipt = await response.json();
      if (!isMatchingReceipt(data, selection, articles)) throw new Error();
      setReceipt(data);
      return;
    }
    const bytes = await response.arrayBuffer();
    const digest = await computeSha256Hex(bytes);
    if (!isValidDownloadResponse(response, kind, digest, receipt)) throw new Error();
    triggerBrowserDownload(bytes, selection.expectedVersion, digest, kind);
    setNotice('Dosya bütünlüğü doğrulandı. İndirme başlatıldı.');
  }

  async function load(runId: string, scopeDigest: string) {
    const current = await call<'status', NativeIssueStatus>('status', { runId });
    if (
      !isMatchingTrackingConsent(current, tracking, paragraphFlow) ||
      !isMatchingStatusScope(current, runId, scopeDigest, selection)
    ) {
      throw new Error('SCOPE_CHANGED');
    }
    setStatus(current);
    return current;
  }

  async function runStateMutation(
    action: 'approve' | 'cancel' | 'execute',
    current: NativeIssueStatus,
    wasApproved: boolean
  ) {
    const { runId, scopeDigest } = current;
    if (action === 'approve' && wasApproved && ['created', 'retired'].includes(current.state)) {
      await executeApprovalMutation({
        runId,
        scopeDigest,
        current,
        launchAfterApproval,
        onClearLaunch: () => setLaunchAfterApproval(false),
        loadStatus: load,
      });
      return;
    }
    if (action === 'cancel') {
      await executeCancelMutation(runId, current);
      return;
    }
    if (action === 'execute' && current.state === 'queued' && current.admissionId && wasApproved) {
      await call('execute', { runId, admissionId: current.admissionId });
    }
  }

  async function executeAction(action: NativeIssueAction, wasApproved: boolean) {
    if (action === 'prepare') {
      const created = await call<'create-run', { runId: string; scopeDigest: string }>(
        'create-run',
        { scopeRequest: selection }
      );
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
    if (hasStatusSnapshotChanged(current, status)) {
      setNotice('İşlem durumu değişti. Güncel bilgileri inceleyin.');
      return;
    }
    if (isDownloadAction(action)) {
      if (current.state === 'succeeded') await delivery(runId, action);
      return;
    }
    if (action === 'approve' || action === 'execute') {
      const missingMessage = await checkReadinessRequirements(selection);
      if (missingMessage) {
        setNotice(missingMessage);
        return;
      }
    }
    await runStateMutation(action, current, wasApproved);
    const updated = await load(runId, scopeDigest);
    if (updated.state === 'succeeded') await delivery(runId, 'summary');
  }

  async function act(action: NativeIssueAction) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice('');
    const wasApproved = approved;
    setApproved(false);
    try {
      await executeAction(action, wasApproved);
    } catch (error) {
      setReceipt(undefined);
      setNotice(formatActionError(error, action));
      if (status && (action === 'execute' || action === 'approve' || action === 'cancel')) {
        setStatus(undefined);
        try {
          await load(status.runId, status.scopeDigest);
        } catch {
          /* Never retry a mutation. */
        }
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return (
    <details className="w-full border-t pt-2">
      <summary className="cursor-pointer font-semibold">InDesign’da diz ve PDF prova al</summary>
      <fieldset className="space-y-3 py-3" disabled={busy}>
        <p>
          <bdi>{title}</bdi> · Sürüm {selection.expectedVersion} · {articles} yazı · IDML{' '}
          {selection.derivativeSha256.slice(0, 12)}
        </p>
        <p>
          Önce açık InDesign belgelerini kaydedip kapatın. Uygulama ayrı bir kopyayı dizip taşmaları
          kontrol eder, INDD dosyasını yeniden açar ve PDF prova oluşturur. Yayın onayı editöre
          aittir.
        </p>
        <TrackingControls
          disabled={busy || Boolean(status)}
          paragraphFlow={paragraphFlow}
          tracking={tracking}
          onParagraphFlowChange={setParagraphFlow}
          onTrackingChange={setTracking}
        />
        <button
          type="button"
          className="underline"
          onClick={() => void act(status ? 'refresh' : 'prepare')}
        >
          {status ? 'Durumu yenile' : 'İşlem kaydını hazırla veya bul'}
        </button>
        {status && (
          <StatusControls
            status={status}
            selection={selection}
            approved={approved}
            launchAfterApproval={launchAfterApproval}
            onApprovedChange={setApproved}
            onLaunchAfterApprovalChange={setLaunchAfterApproval}
            onAct={(action) => void act(action)}
          />
        )}
        {receipt && status?.state === 'succeeded' && (
          <ReceiptSummarySection
            receipt={receipt}
            selection={selection}
            runId={status.runId}
            proof={proof}
            onToggleProof={() => setProof(!proof)}
            onAct={(action) => void act(action)}
          />
        )}
        <p role="status">{busy ? 'İşlem sürüyor…' : notice}</p>
        {notice.includes('eşleyin') && (
          <a href="/local-pairing" target="_blank" rel="noreferrer">
            Tarayıcıyı eşleştir
          </a>
        )}
      </fieldset>
    </details>
  );
}
