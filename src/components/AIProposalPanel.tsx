import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Info,
  ShieldCheck,
  Sparkles,
  XCircle,
} from 'lucide-react';
import {
  PersistedAIProposalAuditRecord,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import type { AIPayloadPreviewResponse } from '../lib/api.ts';

export interface ActiveAIConsentState {
  articleId: string;
  articleTitle: string;
  preview: AIPayloadPreviewResponse;
}

interface AIProposalPanelProps {
  article: StructuredArticle;
  records: PersistedAIProposalAuditRecord[];
  activeConsent: ActiveAIConsentState | null;
  noMatchMessage?: string | null;
  aiAvailable: boolean;
  isBusy: boolean;
  compact?: boolean;
  onStartConsent: (articleId: string) => Promise<void>;
  onConfirmConsent: () => Promise<void>;
  onCancelConsent: () => void;
  onAcceptProposal: (proposalId: string, archetypeId: string) => Promise<void>;
  onDismissProposal: (proposalId: string) => Promise<void>;
}

function formatAuditTimestamp(iso: string): string {
  try {
    return new Date(iso).toLocaleString('tr-TR', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function getDecisionLabel(record: PersistedAIProposalAuditRecord, isStale: boolean): string {
  if (isStale) return 'Eski Sürüm';
  if (record.decisionStatus === 'accepted') return 'Kabul Edildi';
  if (record.decisionStatus === 'dismissed') return 'Reddedildi';
  return 'Onay Bekliyor';
}

export const AIProposalPanel: React.FC<AIProposalPanelProps> = ({
  article,
  records,
  activeConsent,
  noMatchMessage,
  aiAvailable,
  isBusy,
  compact = false,
  onStartConsent,
  onConfirmConsent,
  onCancelConsent,
  onAcceptProposal,
  onDismissProposal,
}) => {
  const articleRecords = useMemo(
    () => records.filter((r) => r.articleId === article.articleId),
    [records, article.articleId]
  );

  const latestRecord = articleRecords[0] ?? null;
  const latestIsStale = Boolean(latestRecord && latestRecord.sourceDigest !== article.sourceSha256);

  const [selectedArchetypeId, setSelectedArchetypeId] = useState<string>('');
  const [payloadExpanded, setPayloadExpanded] = useState<boolean>(true);

  useEffect(() => {
    if (!latestRecord) {
      setSelectedArchetypeId('');
      return;
    }
    setSelectedArchetypeId(
      latestRecord.appliedArchetypeId ?? latestRecord.proposal.recommendedArchetypeIds[0] ?? ''
    );
  }, [latestRecord]);

  const showConsentForArticle = activeConsent?.articleId === article.articleId;

  return (
    <div className="space-y-3" data-testid="ai-proposal-panel">
      {/* Inline Consent & Minimized Payload Preview Panel */}
      {showConsentForArticle && activeConsent && (
        <section
          aria-label="Açık Onay ve Gönderilecek Yapısal Özet"
          className="rounded-md border border-[#D6CEBE] bg-[#FBF9F5] p-4 space-y-3 text-xs"
          data-testid="ai-inline-consent-panel"
        >
          <button
            type="button"
            onClick={() => setPayloadExpanded((prev) => !prev)}
            aria-expanded={payloadExpanded}
            className="w-full flex items-center justify-between gap-2 text-left"
          >
            <span className="inline-flex items-center gap-1.5 font-semibold text-[#1C1917]">
              <ShieldCheck className="w-4 h-4 text-[#9A3412] shrink-0" />
              <span>Açık Onay ve Gönderilecek Yapısal Özet — Veri Minimizasyonu Aktif</span>
            </span>
            {payloadExpanded ? (
              <ChevronDown className="w-4 h-4 text-[#57534E] shrink-0" />
            ) : (
              <ChevronRight className="w-4 h-4 text-[#57534E] shrink-0" />
            )}
          </button>

          <div className="space-y-1.5 text-[#44403C] border-t border-[#E7E2D8] pt-2.5">
            <p>
              <strong className="text-[#1C1917]">Sağlayıcı:</strong> {activeConsent.preview.disclosure.provider}
            </p>
            <p>
              <strong className="text-[#1C1917]">Amaç:</strong> {activeConsent.preview.disclosure.purpose}
            </p>
            <p>
              <strong className="text-[#1C1917]">Gönderilecek veri:</strong> {activeConsent.preview.disclosure.scope}
            </p>
            <p className="text-[11px] text-[#57534E]">
              <strong className="text-[#1C1917]">Saklama ve kullanım:</strong> {activeConsent.preview.disclosure.retention}
            </p>
          </div>

          {payloadExpanded && (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px] text-[#57534E] font-mono">
                <span>Gönderilecek Birebir JSON Özeti (Metin / Ad / SHA-256 içermez)</span>
                <span>{activeConsent.preview.disclosure.disclosureVersion}</span>
              </div>
              <pre
                data-testid="ai-minimized-payload-json"
                className="max-h-56 overflow-auto rounded border border-[#E7E2D8] bg-white p-3 font-mono text-[11px] leading-relaxed text-[#1C1917] tabular-nums"
              >
                {JSON.stringify(activeConsent.preview.minimizedPayload, null, 2)}
              </pre>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-[#E7E2D8]">
            <button
              type="button"
              disabled={isBusy}
              onClick={onCancelConsent}
              className="px-3 py-1.5 rounded border border-[#D6CEBE] bg-white text-[#1C1917] hover:bg-[#F3EFE6] font-medium transition-colors"
            >
              İptal Et
            </button>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void onConfirmConsent()}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded bg-[#9A3412] hover:bg-[#7C2D12] text-white font-medium transition-colors disabled:opacity-50"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>Onayla ve Gemini Önerisi İste</span>
            </button>
          </div>
        </section>
      )}

      {/* Neutral Uncertainty Card on AI_NO_MATCH (DESIGN.md:L153) */}
      {noMatchMessage && (
        <div
          role="status"
          data-testid="ai-no-match-card"
          className="rounded-md border border-[#D6CEBE] bg-[#F3EFE6] p-3.5 space-y-1.5 text-xs"
        >
          <div className="flex items-center gap-1.5 font-semibold text-[#1C1917]">
            <Info className="w-4 h-4 text-[#57534E] shrink-0" />
            <span>Yapay Zekâ Eşleşmesi Belirsiz (AI_NO_MATCH)</span>
          </div>
          <p className="text-[#44403C]">{noMatchMessage}</p>
          <p className="text-[11px] text-[#57534E]">
            Hiçbir şablon otomatik seçilmedi. Sayı Planlayıcı üzerinden manuel arketip incelemesi yapabilir veya Tasarım DNA&apos;sı arketiplerini genişletebilirsiniz.
          </p>
        </div>
      )}

      {/* Latest Actionable Persisted Proposal Card */}
      {latestRecord && (
        <section
          aria-label="Gemini Yapısal Önerisi"
          data-testid="ai-proposal-card"
          className="rounded-md border border-[#D6CEBE] bg-[#F3EFE6] p-4 space-y-3 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E7E2D8] pb-2 font-mono tabular-nums text-[#1C1917]">
            <strong className="tracking-tight">
              GEMINI YAPISAL ÖNERİSİ ({getDecisionLabel(latestRecord, latestIsStale)})
            </strong>
            <span className="text-[#57534E]">
              Güven: {(latestRecord.proposal.confidence * 100).toFixed(0)}%
            </span>
          </div>

          <p className="text-[#292524] leading-relaxed">{latestRecord.proposal.rationale}</p>

          <div className="rounded border border-[#E7E2D8] bg-white p-3 space-y-1.5">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-[#57534E] font-medium">Önerilen Yayın Türü:</span>
              <span className="font-mono text-[#1C1917]">{latestRecord.proposal.suggestedEditorialType}</span>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-2 pt-1.5 border-t border-[#E7E2D8]">
              <span className="text-[#57534E] font-medium">Aday Arketip Kimlikleri:</span>
              {latestRecord.proposal.recommendedArchetypeIds.length > 1 ? (
                <select
                  aria-label="Uygulanacak aday arketip"
                  value={selectedArchetypeId}
                  onChange={(e) => setSelectedArchetypeId(e.target.value)}
                  disabled={isBusy || latestIsStale}
                  className="font-mono text-xs rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-1 text-[#1C1917]"
                >
                  {latestRecord.proposal.recommendedArchetypeIds.map((archId) => (
                    <option key={archId} value={archId}>
                      {archId}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="font-mono text-[#1C1917]">
                  {latestRecord.proposal.recommendedArchetypeIds.join(', ')}
                </span>
              )}
            </div>
          </div>

          {latestRecord.proposal.unknowns.length > 0 && (
            <div
              data-testid="ai-proposal-unknowns"
              className="rounded-r border-l-[3px] border-[#D97706] bg-[#FBF9F5] p-3 space-y-1"
            >
              <div className="font-semibold text-[#92400E] flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>Belirsizlikler</span>
              </div>
              <ul className="list-disc list-inside space-y-0.5 text-[#44403C]">
                {latestRecord.proposal.unknowns.map((item, idx) => (
                  <li key={`${latestRecord.proposalId}-unknown-${idx}`}>{item}</li>
                ))}
              </ul>
            </div>
          )}

          {latestIsStale && (
            <div
              data-testid="ai-proposal-stale-notice"
              className="rounded border border-[#D97706] bg-[#FEF3C7] p-2.5 text-[#92400E] flex items-start justify-between gap-2"
            >
              <span>
                <strong>Eski Sürüm:</strong> Makalenin kaynak özeti (SHA-256) bu öneriden sonra değişti. Doğrudan kabul devre dışıdır; yeni onay ile güncel öneri isteyin.
              </span>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void onStartConsent(article.articleId)}
                className="shrink-0 px-2.5 py-1 rounded bg-white border border-[#D97706] text-[#92400E] font-medium hover:bg-[#FFFBEB]"
              >
                Yeniden Öner
              </button>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="text-[11px] font-mono text-[#57534E]">
              Onay Ref: {latestRecord.consentGrantId.slice(0, 14)} ·{' '}
              {latestIsStale ? 'SHA-256 Değişti' : 'SHA-256 Eşleşti'}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void onDismissProposal(latestRecord.proposalId)}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded border border-[#D6CEBE] bg-white text-[#1C1917] hover:bg-[#EBE6DF] font-medium transition-colors disabled:opacity-50"
              >
                <XCircle className="w-3.5 h-3.5 text-[#57534E]" />
                <span>Reddet</span>
              </button>
              <button
                type="button"
                disabled={isBusy || latestIsStale || !selectedArchetypeId}
                onClick={() => void onAcceptProposal(latestRecord.proposalId, selectedArchetypeId)}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded bg-[#9A3412] hover:bg-[#7C2D12] text-white font-medium transition-colors disabled:opacity-50"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>Sayı Planlayıcı Taslağına Uygula</span>
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Compact Persisted Local AI Decision History Table (projects-v1) */}
      {articleRecords.length > 0 && (
        <section
          aria-label="Yerel AI Karar Geçmişi"
          data-testid="ai-decision-history"
          className="rounded-md border border-[#E7E2D8] bg-white p-3.5 space-y-2 text-xs"
        >
          <div className="flex items-center justify-between border-b border-[#E7E2D8] pb-1.5">
            <h3 className="font-semibold text-[#1C1917]">
              Yerel AI Karar Geçmişi (projects-v1)
            </h3>
            <span className="font-mono text-[11px] text-[#57534E] tabular-nums">
              {articleRecords.length} kayıt
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#E7E2D8] text-[11px] text-[#57534E]">
                  <th className="py-1.5 pr-2 font-semibold">Durum</th>
                  <th className="py-1.5 px-2 font-semibold">Arketip ID</th>
                  {!compact && <th className="py-1.5 px-2 font-semibold">Kaynak Özeti</th>}
                  <th className="py-1.5 pl-2 font-semibold text-right">Tarih / Saat</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E7E2D8] text-[11px]">
                {articleRecords.map((rec) => {
                  const stale = rec.sourceDigest !== article.sourceSha256;
                  const archetypeDisplay =
                    rec.appliedArchetypeId ?? rec.proposal.recommendedArchetypeIds[0] ?? '—';
                  return (
                    <tr key={rec.proposalId} className="hover:bg-[#FBF9F5]">
                      <td className="py-1.5 pr-2 font-medium text-[#1C1917]">
                        {getDecisionLabel(rec, stale)}
                      </td>
                      <td className="py-1.5 px-2 font-mono text-[#1C1917]">{archetypeDisplay}</td>
                      {!compact && (
                        <td className="py-1.5 px-2 text-[#57534E]">
                          {stale ? 'Değişti' : 'SHA-256 Eşleşti'}
                        </td>
                      )}
                      <td className="py-1.5 pl-2 text-right font-mono tabular-nums text-[#57534E]">
                        {formatAuditTimestamp(rec.decidedAt ?? rec.createdAt)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {!latestRecord && !showConsentForArticle && !noMatchMessage && !aiAvailable && (
        <p className="text-[11px] text-[#625C56]">
          GEMINI_API_KEY tanımlı değil — deterministik analiz tam kapasite aktiftir; yerel geçmiş yeni önerilerle dolar.
        </p>
      )}
    </div>
  );
};
