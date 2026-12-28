import React, { useEffect, useRef, useState } from 'react';
import type { IdmlInspectionReport, StructuredArticle, UploadedFileRecord, VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import { api, StoryFlowAnalysisResponse, StoryFlowContinuationResponse } from '../lib/api.ts';
import type { WorkspaceArticleBindingStatus } from './layout-workspace-binding.ts';

export interface StoryFlowCandidateArticle {
  articleId: string;
  title?: string;
}

interface StoryFlowReviewPanelProps {
  projectId: string;
  plan?: VersionedIssuePlan;
  article?: StructuredArticle;
  sourceFile?: UploadedFileRecord;
  report?: IdmlInspectionReport;
  storyId?: string;
  bindingStatus?: WorkspaceArticleBindingStatus;
  candidateArticles?: StoryFlowCandidateArticle[];
  onSelectCandidateArticle?: (articleId: string) => void;
}

type PanelStatus = 'idle' | 'loading' | 'ready' | 'error';

const statusLabels: Record<string, string> = {
  'verified-structural-chain': 'Yapısal olarak doğrulandı',
  'ambiguous-chain': 'Belirsiz zincir',
  'disconnected-chain': 'Kopuk zincir',
  'cyclic-chain': 'Döngüsel zincir',
  'unsupported-chain': 'Desteklenmeyen zincir',
};

const geometryLabels: Record<string, string> = {
  available: 'Koordinat kanıtı mevcut',
  approximate: 'Yaklaşık geometri',
  ambiguous: 'Geometri belirsiz',
  unsupported: 'Geometri desteklenmiyor',
  unavailable: 'Geometri bilinmiyor',
};

const unknownMeasurementLabels: Record<string, string> = {
  'Font and glyph metrics': 'Font ve glif ölçüleri bilinmiyor.',
  'InDesign composition/reflow': 'InDesign dizgisi ve yeniden akışı doğrulanmadı.',
  'Actual overset': 'Gerçek metin taşması ölçülmedi.',
  'Native frame capacity': 'Native çerçeve kapasitesi ölçülmedi.',
};

const flowDiagnosticLabels: Record<StoryFlowAnalysisResponse['analysis']['diagnostics'][number]['code'], string> = {
  'ineligible-story': 'Bu Story etkin, görünür belge akışına uygun değil.',
  'missing-story-frame': 'Story’nin başvurduğu TextFrame kaynak incelemesinde bulunamadı.',
  'duplicate-frame-id': 'Kaynak incelemesinde aynı TextFrame kimliği birden fazla kez bulunuyor.',
  'cross-story-link': 'TextFrame bağlantısı farklı bir Story’ye ait.',
  'missing-previous-frame': 'Önceki TextFrame bağlantısı çözümlenemedi.',
  'missing-next-frame': 'Sonraki TextFrame bağlantısı çözümlenemedi.',
  'non-reciprocal-previous-link': 'Önceki TextFrame’in geri bağlantısı tutarlı değil.',
  'non-reciprocal-next-link': 'Sonraki TextFrame’in geri bağlantısı tutarlı değil.',
  'multiple-heads': 'Zincir için birden fazla başlangıç çerçevesi var.',
  'disconnected-components': 'Kaynak bağlantıları tek ve eksiksiz bir zincir oluşturmuyor.',
  'cycle-detected': 'TextFrame bağlantılarında döngü tespit edildi.',
  'ambiguous-page-assignment': 'TextFrame’in sayfa ataması belirsiz.',
  'unsupported-page-assignment': 'TextFrame’in sayfa ataması desteklenmiyor.',
  'page-assignment-unavailable': 'TextFrame için kaynak sayfa kimliği bulunmuyor.',
  'ambiguous-geometry': 'TextFrame geometrisi belirsiz.',
  'unsupported-geometry': 'TextFrame geometrisi desteklenmiyor.',
};

const continuationDiagnosticLabels: Record<StoryFlowContinuationResponse['result']['diagnostics'][number]['code'], string> = {
  'stale-plan-version': 'Sayı planının sürümü değişti; güncel planı yeniden yükleyin.',
  'source-hash-mismatch': 'IDML kaynak özeti beklenen değerle eşleşmiyor.',
  'article-not-in-plan': 'Makale güncel sayı planında bulunmuyor.',
  'unconfirmed-story-binding': 'Devam önerisi için makale–Story bağlantısı editör tarafından doğrulanmalı.',
  'article-hash-mismatch': 'Makale kaynağının özeti beklenen değerle eşleşmiyor.',
  'story-binding-mismatch': 'Seçili Story, sayı planındaki makale bağlantısıyla eşleşmiyor.',
  'plan-digest-mismatch': 'Sayı planının içeriği değişti; akışı yeniden denetleyin.',
  'unsupported-docx-content': 'Desteklenmeyen DOCX içeriği güvenli bir devam önerisini engelliyor.',
  'story-flow-not-verified': 'Tek, etkin ve kaynak bağlantılarıyla kanıtlanmış bir Story zinciri kurulamıyor.',
  'locked-article': 'Makale konumu kilitli; yeni devam kapasitesi bu konumu değiştirebilir.',
  'locked-section': 'Bölüm kilidi veya sabit sayfa sayısı devam eklenmesini engelliyor.',
  'page-budget-exhausted': 'Sezgisel üst sınır sayı sayfa bütçesini aşıyor.',
  'section-budget-exceeded': 'Devam sayfası bölümün üst sayfa bütçesini aşar.',
  'whole-issue-schedule-required': 'Güncel sayı akışı doğrulanamadı; devam önerisi üretilemez.',
  'whole-issue-schedule-mismatch': 'Sayı planı ile yeniden hesaplanan yerleşim tutarsız.',
  'section-constraint-conflict': 'Bölümün editoryal kısıtları tutarlı biçimde yeniden oluşturulamıyor.',
  'optimizer-infeasible': 'Mevcut sert bütçe kısıtları önerilen akışla karşılanamıyor.',
};

function flowDiagnosticLabel(diagnostic: StoryFlowAnalysisResponse['analysis']['diagnostics'][number]): string {
  const frames = [diagnostic.frameId, diagnostic.relatedFrameId].filter(Boolean).join(' → ');
  return `${flowDiagnosticLabels[diagnostic.code]}${frames ? ` (TextFrame ${frames})` : ''}`;
}

function continuationDiagnosticLabel(diagnostic: StoryFlowContinuationResponse['result']['diagnostics'][number]): string {
  return continuationDiagnosticLabels[diagnostic.code];
}

function alternativeRationale(alternative: StoryFlowContinuationResponse['result']['alternatives'][number]): string {
  return alternative.kind === 'preserve-existing-threading'
    ? 'Kaynak IDML’de gözlenen Story zinciri korunur. Sayfa aralığı sezgiseldir; gerçek dizgi ve taşma ölçülmemiştir.'
    : 'Editör incelemesi için varsayımsal bir devam sayfası değerlendirilir. Arketip seçimi ve gerçek metin akışı InDesign’da doğrulanmalıdır.';
}

function constraintLabel(constraint: string): string {
  if (constraint === 'Article placement lock') return 'Makale konumu kilitli.';
  if (constraint === 'Section lock') return 'Bölüm kilitli.';
  const parity = constraint.match(/^Section start parity: (.+)$/);
  if (parity) return `Bölüm başlangıç tek/çift sayfa kısıtı: ${parity[1]}.`;
  const page = constraint.match(/^Section start page: (.+)$/);
  if (page) return `Bölüm başlangıç sayfası: ${page[1]}.`;
  return 'Editoryal kısıt mevcut; ayrıntı inceleme gerektiriyor.';
}

function resultErrorMessage(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  if (code.includes('STALE') || code.includes('DIGEST')) return 'Kaynak veya sayı planı değişti. Güncel veriyi yeniden yükleyip akışı tekrar denetleyin.';
  if (code.includes('NOT_FOUND')) return 'Seçili proje, makale, IDML veya Story artık bulunamıyor.';
  if (code.includes('ORIGIN')) return 'Bu yerel işlem yalnızca FolioWeave Studio içinden çağrılabilir.';
  return 'Story Flow bilgisi sunucudan alınamadı. Akışı yeniden denetleyin.';
}

export const StoryFlowReviewPanel: React.FC<StoryFlowReviewPanelProps> = ({
  projectId,
  plan,
  article,
  sourceFile,
  report,
  storyId,
  bindingStatus,
  candidateArticles = [],
  onSelectCandidateArticle,
}) => {
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [analysisStatus, setAnalysisStatus] = useState<PanelStatus>('idle');
  const [analysis, setAnalysis] = useState<StoryFlowAnalysisResponse | null>(null);
  const [analysisIdentity, setAnalysisIdentity] = useState<string | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [planningStatus, setPlanningStatus] = useState<PanelStatus>('idle');
  const [continuation, setContinuation] = useState<StoryFlowContinuationResponse | null>(null);
  const [continuationIdentity, setContinuationIdentity] = useState<string | null>(null);
  const [planningError, setPlanningError] = useState<string | null>(null);
  const epoch = useRef(0);
  const analysisController = useRef<AbortController | null>(null);
  const planningController = useRef<AbortController | null>(null);
  const planArticle = plan?.articles.find((item) => item.articleId === article?.articleId);
  const identity = JSON.stringify([
    projectId,
    plan?.planId,
    plan?.version,
    plan?.updatedAt,
    plan?.targetPageBudget,
    plan?.articles,
    article?.articleId,
    article?.sourceSha256,
    sourceFile?.fileId,
    sourceFile?.sha256,
    report?.sha256,
    storyId,
    refreshNonce,
  ]);
  const currentIdentity = useRef(identity);
  currentIdentity.current = identity;
  const currentAnalysis = analysisIdentity === identity ? analysis : null;
  const currentContinuation = continuationIdentity === identity ? continuation : null;

  useEffect(() => {
    const requestEpoch = ++epoch.current;
    analysisController.current?.abort();
    planningController.current?.abort();
    const controller = new AbortController();
    analysisController.current = controller;
    setAnalysis(null);
    setAnalysisIdentity(null);
    setContinuation(null);
    setContinuationIdentity(null);
    setAnalysisError(null);
    setPlanningError(null);
    setPlanningStatus('idle');

    const bindingBlocked = bindingStatus !== undefined && bindingStatus !== 'bound';
    if (bindingBlocked || !plan || !article || !sourceFile || !report || !storyId || sourceFile.kind !== 'idml') {
      setAnalysisStatus('idle');
      return () => controller.abort();
    }

    setAnalysisStatus('loading');
    void api.analyzeStoryFlow(projectId, {
      planId: plan.planId,
      articleId: article.articleId,
      idmlFileId: sourceFile.fileId,
      storyId,
      expectedPlanVersion: plan.version,
      expectedIdmlSha256: sourceFile.sha256,
      expectedArticleSha256: article.sourceSha256,
    }, controller.signal).then((result) => {
      if (epoch.current !== requestEpoch || currentIdentity.current !== identity) return;
      setAnalysis(result);
      setAnalysisIdentity(identity);
      setAnalysisStatus('ready');
    }).catch((error: unknown) => {
      if (controller.signal.aborted || epoch.current !== requestEpoch || currentIdentity.current !== identity) return;
      setAnalysisError(resultErrorMessage(error));
      setAnalysisStatus('error');
    });

    return () => {
      controller.abort();
      planningController.current?.abort();
      if (epoch.current === requestEpoch) epoch.current += 1;
    };
  }, [identity, projectId, plan, article, sourceFile, report, storyId, bindingStatus]);

  const bindingMatches = Boolean(
    currentAnalysis && planArticle && planArticle.bindingStatus === 'confirmed' &&
    currentAnalysis.bindingStatus === 'confirmed' && currentAnalysis.bindingMatchesSelection &&
    currentAnalysis.planId === plan?.planId && currentAnalysis.planVersion === plan?.version &&
    currentAnalysis.sourceFileId === sourceFile?.fileId && currentAnalysis.targetStoryId === storyId &&
    currentAnalysis.articleId === article?.articleId && currentAnalysis.articleSha256 === article?.sourceSha256
  );
  const graphVerified = currentAnalysis?.analysis.status === 'verified-structural-chain';

  const handlePlanContinuation = () => {
    if (!currentAnalysis || !plan || !article || !sourceFile || !storyId || !bindingMatches || !graphVerified) return;
    planningController.current?.abort();
    const controller = new AbortController();
    planningController.current = controller;
    const requestEpoch = epoch.current;
    const requestIdentity = currentIdentity.current;
    setContinuation(null);
    setPlanningError(null);
    setPlanningStatus('loading');
    void api.planStoryContinuation(projectId, {
      planId: plan.planId,
      articleId: article.articleId,
      idmlFileId: sourceFile.fileId,
      storyId,
      expectedPlanVersion: plan.version,
      expectedPlanDigest: currentAnalysis.planDigest,
      expectedIdmlSha256: sourceFile.sha256,
      expectedArticleSha256: article.sourceSha256,
    }, controller.signal).then((result) => {
      if (controller.signal.aborted || epoch.current !== requestEpoch || currentIdentity.current !== requestIdentity) return;
      setContinuation(result);
      setContinuationIdentity(requestIdentity);
      setPlanningStatus('ready');
    }).catch((error: unknown) => {
      if (controller.signal.aborted || epoch.current !== requestEpoch || currentIdentity.current !== requestIdentity) return;
      setPlanningError(resultErrorMessage(error));
      setPlanningStatus('error');
    });
  };

  const bindingBlocked = bindingStatus !== undefined && bindingStatus !== 'bound';
  const showCandidateSwitcher =
    bindingStatus === 'bound' &&
    Boolean(article) &&
    candidateArticles.length > 1 &&
    Boolean(onSelectCandidateArticle);

  const renderMissingContextDiagnostic = () => {
    if (bindingStatus === 'unsafe-story') {
      return (
        <p className="text-xs text-[#92400E]" role="status">
          Seçili Story etkin ve güvenli bir belge akışı hedefi değil (yetim, gizli çerçeve veya MasterSpread); Öykü Akışı incelemesi salt okunur bu bağlamda çalıştırılamaz.
        </p>
      );
    }

    if (bindingStatus === 'ambiguous') {
      return (
        <div className="space-y-2">
          <p className="text-xs text-[#92400E]" role="status">
            Bu Story güncel sayı planında birden fazla makaleyle eşleşiyor. İncelemek istediğiniz makaleyi seçin; bu seçim yalnızca çalışma alanı görünümünü günceller, sayı planını değiştirmez.
          </p>
          {candidateArticles.length > 0 && onSelectCandidateArticle && (
            <div className="flex flex-col gap-1">
              <label htmlFor="story-flow-candidate-article" className="text-xs font-medium text-[#1C1917]">
                İncelenecek aday makale
              </label>
              <select
                id="story-flow-candidate-article"
                value=""
                onChange={(event) => {
                  if (event.target.value) onSelectCandidateArticle(event.target.value);
                }}
                className="w-full rounded border border-[#D6CEBE] bg-white px-2.5 py-1.5 text-xs text-[#1C1917]"
              >
                <option value="">Bir makale seçin…</option>
                {candidateArticles.map((candidate) => (
                  <option key={candidate.articleId} value={candidate.articleId}>
                    {candidate.title ? `${candidate.title} (${candidate.articleId})` : candidate.articleId}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      );
    }

    if (bindingStatus === 'unbound') {
      return (
        <p className="text-xs text-[#57534E]" role="status">
          Seçili Story güncel sayı planında herhangi bir makaleyle eşleştirilmemiş; Öykü Akışı analizi için önce bir makale bağlantısı tanımlanmalıdır.
        </p>
      );
    }

    if (bindingStatus === 'no-story' || !storyId) {
      return (
        <p className="text-xs text-[#57534E]" role="status">
          Öykü Akışı’nı incelemek için şemadan veya listeden etkin bir Story seçin.
        </p>
      );
    }

    if (!plan) {
      return (
        <p className="text-xs text-[#57534E]" role="status">
          Öykü Akışı incelemesi için güncel bir sayı planı ve bağlı makale bağlamı gereklidir.
        </p>
      );
    }

    if (!article) {
      return (
        <p className="text-xs text-[#57534E]" role="status">
          Seçili Story için eşleşen kaynak makale kaydı bulunamadı; Öykü Akışı incelemesi başlatılamadı.
        </p>
      );
    }

    return (
      <p className="text-xs text-[#57534E]" role="status">
        Öykü Akışı’nı incelemek için geçerli bir IDML kaynağı ve etkin Story seçin.
      </p>
    );
  };

  return (
    <section aria-labelledby="story-flow-review-title" className="p-4 bg-white border border-[#D6CEBE] rounded-md space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 id="story-flow-review-title" className="text-sm font-semibold text-[#1C1917]">Öykü Akışı</h3>
          <p className="text-[11px] text-[#57534E] mt-1">Yalnızca kaynak IDML yapısı incelenir; metin veya InDesign belgesi değiştirilmez.</p>
        </div>
        <button type="button" onClick={() => setRefreshNonce((value) => value + 1)} disabled={bindingBlocked || !plan || !article || !sourceFile || !storyId || analysisStatus === 'loading'} className="rounded border border-[#D6CEBE] px-2.5 py-1.5 text-xs text-[#9A3412] disabled:opacity-50">Akışı yeniden denetle</button>
      </div>

      {showCandidateSwitcher && article && onSelectCandidateArticle && (
        <div className="flex flex-col gap-1 rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2.5">
          <label htmlFor="story-flow-candidate-article" className="text-xs font-medium text-[#1C1917]">
            Bu Story ile eşleşen aday makaleler (yalnızca inceleme bağlamı)
          </label>
          <select
            id="story-flow-candidate-article"
            value={article.articleId}
            onChange={(event) => {
              if (event.target.value) onSelectCandidateArticle(event.target.value);
            }}
            className="w-full rounded border border-[#D6CEBE] bg-white px-2.5 py-1.5 text-xs text-[#1C1917]"
          >
            {candidateArticles.map((candidate) => (
              <option key={candidate.articleId} value={candidate.articleId}>
                {candidate.title ? `${candidate.title} (${candidate.articleId})` : candidate.articleId}
              </option>
            ))}
          </select>
        </div>
      )}

      {bindingBlocked || !storyId || !article || !plan || !sourceFile || !report ? (
        renderMissingContextDiagnostic()
      ) : analysisStatus === 'loading' || (analysisStatus === 'ready' && !currentAnalysis) ? (
        <p className="text-xs text-[#57534E]" role="status">Güncel Story zinciri sunucuda denetleniyor…</p>
      ) : analysisStatus === 'error' ? (
        <p className="text-xs text-[#991B1B]" role="alert">{analysisError}</p>
      ) : currentAnalysis ? (
        <div className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
            <div className="p-2.5 bg-[#F7F4EE] rounded">
              <div className="font-mono">Story <strong>{currentAnalysis.targetStoryId}</strong></div>
              <div className="mt-1 text-[#57534E]">IDML SHA-256 <code>{currentAnalysis.sourceIdmlSha256.slice(0, 12)}…</code></div>
            </div>
            <div className="p-2.5 bg-[#F7F4EE] rounded">
              <div><strong>{statusLabels[currentAnalysis.analysis.status] ?? 'İnceleme gerekiyor'}</strong></div>
              <div className="mt-1 text-[#57534E]">{geometryLabels[currentAnalysis.analysis.geometryEvidenceStatus] ?? 'Geometri bilinmiyor'}</div>
              <div className="mt-1 text-[#57534E]">Sayfa ataması: {currentAnalysis.analysis.pageAssignmentStatus === 'resolved' ? 'çözüldü' : 'belirsiz veya kullanılamıyor'}</div>
            </div>
          </div>

          <div className="text-xs">
            <strong>Metin Çerçevesi Zinciri:</strong>{' '}
            {currentAnalysis.analysis.orderedFrameIds.length > 0
              ? currentAnalysis.analysis.orderedFrameIds.join(' → ')
              : `${currentAnalysis.analysis.observedFrameIds.join(', ') || 'Çerçeve bulunamadı'} (sıra kanıtlanmadı)`}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
            <div><strong>Gözlenen sayfalar:</strong> {currentAnalysis.analysis.pageIds.length > 0 ? currentAnalysis.analysis.pageIds.join(', ') : 'Kaynak sayfa kimliği yok'}</div>
            <div><strong>Gözlenen formalıklar:</strong> {currentAnalysis.analysis.spreadIds.length > 0 ? currentAnalysis.analysis.spreadIds.join(', ') : 'Kaynak forma kimliği yok'}</div>
          </div>
          <div className="text-[11px] text-[#92400E]">Gerçek taşma ölçülmedi · Sayfa tahminleri sezgiseldir · Native InDesign düzeni doğrulanmadı</div>

          {!bindingMatches && <p role="status" className="text-xs text-[#92400E]">Makale–Story bağlantısı seçili proje, dosya ve Story ile doğrulanmış değil; devam önerisi oluşturulamaz.</p>}
          {currentAnalysis.analysis.diagnostics.length > 0 && (
            <ul aria-label="Story Flow yapısal tanıları" className="list-disc pl-5 space-y-1 text-xs text-[#7C2D12]">
              {currentAnalysis.analysis.diagnostics.map((diagnostic, index) => <li key={`${diagnostic.code}-${diagnostic.frameId ?? ''}-${index}`}>{flowDiagnosticLabel(diagnostic)}</li>)}
            </ul>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={handlePlanContinuation} disabled={!bindingMatches || !graphVerified || planningStatus === 'loading'} className="rounded bg-[#9A3412] px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50">Devam önerilerini hesapla</button>
            {planningStatus === 'loading' && <span role="status" className="text-xs text-[#57534E]">Güncel plan ve bütçe yeniden denetleniyor…</span>}
            <span className="text-[11px] text-[#57534E]">Bu işlem onay vermez ve InDesign’da değişiklik yapmaz.</span>
          </div>

          {planningError && <p role="alert" className="text-xs text-[#991B1B]">{planningError}</p>}
          {currentContinuation && (
            <div aria-live="polite" className="space-y-2 border-t border-[#E7E2D8] pt-3">
              <h4 className="text-xs font-semibold text-[#1C1917]">Devam Sayfası Önerisi — çevrimdışı değerlendirme</h4>
              {currentContinuation.result.status === 'refused' ? (
                <div className="p-2.5 bg-[#FEF3C7] border border-[#F59E0B] rounded text-xs text-[#7C2D12">
                  <strong>İnceleme gerekiyor.</strong>
                  <ul className="list-disc pl-5 mt-1 space-y-1">{currentContinuation.result.diagnostics.map((item, index) => <li key={`${item.code}-${index}`}>{continuationDiagnosticLabel(item)}</li>)}</ul>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  {currentContinuation.result.alternatives.map((alternative) => (
                    <article key={alternative.proposalId} className="p-3 border border-[#E7E2D8] rounded bg-[#FBF9F5] space-y-1.5 text-xs">
                      <div className="font-semibold">{alternative.kind === 'preserve-existing-threading' ? 'Mevcut zinciri koru' : 'İnceleme gerektiren devam sayfası'}</div>
                      <p className="text-[#57534E]">{alternativeRationale(alternative)}</p>
                      <div>Sayfa etkisi: {alternative.budgetImpact.pageDelta > 0 ? '+' : ''}{alternative.budgetImpact.pageDelta} · Sezgisel üst sınır: {alternative.budgetImpact.projectedTotalMaxPages}/{alternative.budgetImpact.targetPageBudget}</div>
                      <div className="text-[#92400E]">{alternative.humanReviewRequired ? 'Editör incelemesi gerekli' : 'Gözlenen yapı'} · Gerçek taşma ölçülmedi</div>
                      {alternative.nativeVerificationRequired && <div className="font-semibold text-[#7C2D12]">InDesign doğrulaması gerekiyor</div>}
                      {alternative.proposedStructure.kind === 'hypothetical-continuation' && <div className="font-mono text-[10px] text-[#625C56]">Yeni çerçeve/sayfa yuvaları varsayımsaldır; kaynak kimliği değildir.</div>}
                      {alternative.constraints.length > 0 && <ul aria-label="Uygulanan editoryal kısıtlar" className="list-disc pl-5">{alternative.constraints.map((constraint) => <li key={constraint}>{constraintLabel(constraint)}</li>)}</ul>}
                      {alternative.unknownMeasurements.length > 0 && <ul aria-label="Ölçülmemiş girdiler" className="list-disc pl-5">{alternative.unknownMeasurements.map((measurement) => <li key={measurement}>{unknownMeasurementLabels[measurement] ?? 'Bir veya daha fazla ölçüm mevcut değil.'}</li>)}</ul>}
                    </article>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
};
