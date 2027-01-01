import React, { useRef, useState } from 'react';
import type { VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import type { WorkspaceSnapshot } from '../lib/api.ts';
import { useAutomaticDraft } from '../hooks/useAutomaticDraft.tsx';
import { apiFetch } from '../lib/local-api-token.ts';
import { analyzeStoryFlows } from '../../packages/story-flow/src/graph.ts';

export function ContinuationRequest({ plan, snapshot, disabled, automatic, onChanged }: {
  automatic?: boolean; onChanged: () => Promise<unknown>;
  plan: VersionedIssuePlan; snapshot: WorkspaceSnapshot; disabled: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const key = useRef('');
  const lock = useRef(false);
  const draft = useAutomaticDraft(onChanged, setMessage, () => { key.current = ''; });
  if (plan.isSampleData || plan.status !== 'proposed' || plan.compositionProfileRef || plan.articles.length !== 1 ||
      plan.sectionConstraints?.length) return null;
  const article = plan.articles[0];
  if (!article.targetIssueFileId || !article.targetStoryId || article.bindingStatus !== 'confirmed' || article.locked) return null;
  const report = snapshot.idmlReports[article.targetIssueFileId];
  if (!report || report.status !== 'parsed') return null;
  const flow = analyzeStoryFlows(report).find(f => f.storyId === article.targetStoryId);
  if (!flow || flow.status !== 'verified-structural-chain') return null;
  const prior = snapshot.issuePlans.find(p => p.derivedFrom?.planId === plan.planId &&
    p.derivedFrom.version === plan.version && p.derivedFrom.purpose === 'continuation');
  const selection = { projectId: plan.projectId, planId: plan.planId, expectedVersion: plan.version,
    layoutFileId: report.fileId, layoutSha256: report.sha256 };
  async function queue() {
    if (lock.current || disabled || draft.locked) return;
    lock.current = true;
    setPending(true);
    try {
      key.current ||= crypto.randomUUID();
      const response = await apiFetch('/api/editor-proposals/continuation', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...selection, requestKey: key.current }),
      });
      if (response.status === 401) {
        setMessage(automatic ? 'Yerel uygulama bağlantısını kontrol edin.' : 'Önce tarayıcıyı yerel uygulamayla eşleyin.');
        return;
      }
      if (!response.ok) {
        if ((await response.json()).error === 'REVIEW_NOT_PENDING') key.current = '';
        throw new Error();
      }
      if (automatic) return await draft.watch(response);
      setMessage('Sayfanın üstündeki Bekleyen önerileri getir seçeneğinden devam taslağını inceleyin.');
    } catch { setMessage(automatic ? 'Yeniden denemeden önce kayıtlı taslakları ve sayfa hedefini kontrol edin.' :
      'Önce bekleyen önerileri kontrol edin. Çerçeve zincirini ve sayfa hedefini gözden geçirin.'); }
    finally { setPending(false); lock.current = false; }
  }
  return <section className="rounded border bg-white p-4 space-y-2 text-sm">
    <h2 className="font-semibold">Devam sayfaları</h2>
    <p>{flow.orderedFrameIds.length} bağlı metin çerçevesi · {flow.pageIds.length} yazı sayfası · Şablon {report.counts.pages} sayfa</p>
    {prior ? <p>Sayı listesinden <bdi>{prior.issueTitle}</bdi> taslağını seçin.</p> : <>
      <p>Mevcut çerçeveler sırayla kullanılır. Bu profil en fazla beş yeni sayfa ve toplam altı sayfa destekler.
        Kaynak ve mevcut plan korunur. {!automatic && 'Yeni kopyanın dizgisi ayrıca onaylanır.'}</p>
      {report.counts.pages >= Math.min(plan.targetPageBudget, 6)
        ? <p>Devam sayfası için bu profil veya sayı hedefinde yer kalmadı.</p>
        : <button type="button" disabled={disabled || pending || draft.locked} className="underline" onClick={() => void queue()}>
          {automatic ? 'Ayrı devam taslağı oluştur' : 'Ayrı devam taslağını onaya gönder'}</button>}
    </>}
    <p role="status">{message}</p>
    {draft.retry}
  </section>;
}
