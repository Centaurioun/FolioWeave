import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, Info, Sparkles, X } from 'lucide-react';
import {
  AIArticleProposal,
  buildMinimizedAISuggestionPayload,
  LayoutArchetype,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import type { AIDisclosureResponse } from '../lib/api.ts';

export interface AIConsentDraftState {
  articleId: string;
  disclosure: AIDisclosureResponse | null;
  isLoadingDisclosure: boolean;
  disclosureError: string | null;
}

export interface AINoMatchState {
  articleId: string;
  code: 'AI_NO_MATCH';
  message: string;
}

export interface AIErrorState {
  code: string;
  message: string;
}

export interface AISuggestionPanelProps {
  article: StructuredArticle;
  archetypes: LayoutArchetype[];
  consentDraft: AIConsentDraftState | null;
  proposal?: AIArticleProposal;
  noMatch?: AINoMatchState;
  errorState?: AIErrorState;
  isBusy: boolean;
  onCancelConsent: () => void;
  onConfirmConsent: (articleId: string) => Promise<void>;
  onAcceptProposal: (articleId: string, archetypeId: string) => void;
  onDismissProposal: (articleId: string) => void;
  onOpenManualReview: () => void;
  compact?: boolean;
}

const FALLBACK_DISCLOSURE: AIDisclosureResponse = {
  provider: 'Google Gemini API',
  purpose: 'En aza indirilmiş yapısal makale üst verilerinden uygun dergi mizanpaj arketipini önermek.',
  scope: 'Yalnızca anonimleştirilmiş sayısal metrikler, blok rolleri ve izin verilen yuva (slot) belirteçleri gönderilir; tam metin, başlık, dosya adı, kimlik veya SHA-256 özeti paylaşılmaz.',
  retention: 'Google Gemini API koşulları faturalandırma durumuna ve bölgeye göre değişir. Güncel koşullar sunucu bildiriminden yüklenir.',
  disclosureVersion: 'gemini-minimized-v1',
};

export const AISuggestionPanel: React.FC<AISuggestionPanelProps> = ({
  article,
  archetypes,
  consentDraft,
  proposal,
  noMatch,
  errorState,
  isBusy,
  onCancelConsent,
  onConfirmConsent,
  onAcceptProposal,
  onDismissProposal,
  onOpenManualReview,
  compact = false,
}) => {
  const isConsentOpen = consentDraft?.articleId === article.articleId;
  const consentSectionRef = useRef<HTMLElement | null>(null);
  const [selectedArchetypeId, setSelectedArchetypeId] = useState<string>(
    proposal?.recommendedArchetypeIds[0] ?? ''
  );

  useEffect(() => {
    setSelectedArchetypeId(proposal?.recommendedArchetypeIds[0] ?? '');
  }, [proposal]);

  useEffect(() => {
    if (!isConsentOpen) return;
    consentSectionRef.current?.focus();
  }, [isConsentOpen]);

  useEffect(() => {
    if (!isConsentOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancelConsent();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isConsentOpen, onCancelConsent]);

  const minimizedPayload = useMemo(
    () => buildMinimizedAISuggestionPayload(article, archetypes),
    [article, archetypes]
  );

  const minimizedPayloadJson = useMemo(
    () => JSON.stringify(minimizedPayload, null, 2),
    [minimizedPayload]
  );

  const archetypeLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const arch of archetypes) {
      map.set(arch.archetypeId, arch.label);
    }
    return map;
  }, [archetypes]);

  const disclosure = consentDraft?.disclosure ?? FALLBACK_DISCLOSURE;
  const effectiveArchetypeId = selectedArchetypeId || proposal?.recommendedArchetypeIds[0] || '';

  if (!isConsentOpen && !proposal && !noMatch && !errorState) {
    return null;
  }

  return (
    <div className="space-y-4">
      {/* 1. Inline Turkish Disclosure & Consent Panel */}
      {isConsentOpen && (
        <section
          ref={consentSectionRef}
          tabIndex={-1}
          role="region"
          aria-labelledby={`ai-consent-title-${article.articleId}`}
          className={`bg-white border border-[#D6CEBE] rounded-lg ${compact ? 'p-3.5' : 'p-5'} space-y-4 focus:outline-none focus:ring-2 focus:ring-[#9A3412]`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E7E2D8] pb-3">
            <h3
              id={`ai-consent-title-${article.articleId}`}
              className={`${compact ? 'text-sm' : 'text-base'} font-serif-editorial font-semibold text-[#1C1917]`}
            >
              Açık Onay ve Gönderilecek Yapısal Özet
            </h3>
            <span className="font-mono text-[11px] text-[#57534E] bg-[#F7F4EE] border border-[#E7E2D8] px-2 py-0.5 rounded">
              Veri Minimizasyonu Aktif
            </span>
          </div>

          {consentDraft?.isLoadingDisclosure ? (
            <p role="status" className="text-xs text-[#57534E]">
              Sunucu gizlilik bildirimi yükleniyor…
            </p>
          ) : (
            <dl className="grid grid-cols-1 gap-2.5 text-xs">
              <div className="flex flex-col sm:flex-row sm:gap-3">
                <dt className="sm:w-20 shrink-0 font-semibold text-[#1C1917]">Amaç:</dt>
                <dd className="text-[#57534E] leading-relaxed">{disclosure.purpose}</dd>
              </div>
              <div className="flex flex-col sm:flex-row sm:gap-3">
                <dt className="sm:w-20 shrink-0 font-semibold text-[#1C1917]">Kapsam:</dt>
                <dd className="text-[#57534E] leading-relaxed">{disclosure.scope}</dd>
              </div>
              <div className="flex flex-col sm:flex-row sm:gap-3">
                <dt className="sm:w-20 shrink-0 font-semibold text-[#1C1917]">Saklama:</dt>
                <dd className="text-[#57534E] leading-relaxed break-words">{disclosure.retention}</dd>
              </div>
            </dl>
          )}

          {consentDraft?.disclosureError && (
            <div role="alert" className="p-2.5 bg-[#FEF3C7] border border-[#F59E0B] rounded text-xs text-[#92400E]">
              {consentDraft.disclosureError}
            </div>
          )}

          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-[#57534E]">
              Gönderilecek Veri Önizlemesi (JSON)
            </span>
            <pre
              aria-label="Gönderilecek en aza indirilmiş yapısal JSON önizlemesi"
              className="bg-[#FBF9F5] border border-[#E7E2D8] rounded-md p-3 font-mono text-[11px] leading-relaxed text-[#1C1917] overflow-x-auto max-h-56"
            >
              <code>{minimizedPayloadJson}</code>
            </pre>
            <p className="text-[11px] text-[#625C56]">
              Onay verildiğinde bu makale için 2 dakika geçerli tek kullanımlık izin üretilir. İptal için Esc tuşunu kullanabilirsiniz.
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={isBusy}
              onClick={onCancelConsent}
              className="px-3.5 py-2 text-xs font-medium text-[#1C1917] bg-white border border-[#D6CEBE] hover:bg-[#F3EFE6] rounded-md transition-colors"
            >
              İptal
            </button>
            <button
              type="button"
              disabled={isBusy || consentDraft?.isLoadingDisclosure || Boolean(consentDraft?.disclosureError)}
              onClick={() => void onConfirmConsent(article.articleId)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] disabled:opacity-50 rounded-md transition-colors"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>{isBusy ? 'Öneri Alınıyor…' : 'Onayla ve Öneri Al'}</span>
            </button>
          </div>
        </section>
      )}

      {/* 2. Typed Inline Error Notice */}
      {errorState && (
        <div
          role="alert"
          className="p-3.5 bg-white border border-[#D6CEBE] border-l-[3px] border-l-[#9A3412] rounded-md space-y-1.5 text-xs"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-[#1C1917] inline-flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 text-[#9A3412] shrink-0" />
              <span>Yapay Zekâ Önerisi Tamamlanamadı</span>
            </span>
            <span className="font-mono text-[11px] text-[#57534E]">{errorState.code}</span>
          </div>
          <p className="text-[#44403C] leading-relaxed">{errorState.message}</p>
        </div>
      )}

      {/* 3. Neutral AI_NO_MATCH Uncertainty Card */}
      {noMatch && (
        <section
          role="status"
          aria-live="polite"
          aria-labelledby={`ai-nomatch-title-${article.articleId}`}
          className="bg-[#FBF9F5] border border-[#D6CEBE] rounded-lg p-4 space-y-3 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E7E2D8] pb-2.5">
            <h3
              id={`ai-nomatch-title-${article.articleId}`}
              className="font-semibold text-[#1C1917] inline-flex items-center gap-1.5"
            >
              <Info className="w-4 h-4 text-[#57534E] shrink-0" />
              <span>Eşleşen Arketip Bulunamadı (Manuel İnceleme Gerekli)</span>
            </h3>
            <span className="font-mono text-[11px] text-[#57534E] bg-white border border-[#E7E2D8] px-2 py-0.5 rounded">
              AI_NO_MATCH
            </span>
          </div>
          <p className="text-[#44403C] leading-relaxed">{noMatch.message}</p>
          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => onDismissProposal(article.articleId)}
              className="px-3 py-1.5 text-xs font-medium text-[#1C1917] bg-white border border-[#D6CEBE] hover:bg-[#F3EFE6] rounded-md transition-colors"
            >
              Kapat
            </button>
            <button
              type="button"
              onClick={onOpenManualReview}
              className="px-3 py-1.5 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded-md transition-colors"
            >
              Sayı Planlayıcıda Manuel İncele
            </button>
          </div>
        </section>
      )}

      {/* 4. Actionable Returned Proposal Card */}
      {proposal && (
        <section
          role="region"
          aria-labelledby={`ai-proposal-title-${article.articleId}`}
          className={`bg-[#F3EFE6] border border-[#D6CEBE] rounded-lg ${compact ? 'p-3.5' : 'p-5'} space-y-3.5 text-xs`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#D6CEBE] pb-2.5">
            <h3
              id={`ai-proposal-title-${article.articleId}`}
              className="font-semibold tracking-wide text-[#1C1917]"
            >
              GEMINI YAPISAL ÖNERİSİ (Onay Bekliyor)
            </h3>
            <span className="font-mono tabular-nums text-[#1C1917] bg-white border border-[#D6CEBE] px-2 py-0.5 rounded">
              Güven: {(proposal.confidence * 100).toFixed(0)}%
            </span>
          </div>

          <p className="text-[#292524] leading-relaxed">{proposal.rationale}</p>

          <div className={`grid grid-cols-1 ${compact ? '' : 'sm:grid-cols-2'} gap-3 bg-white border border-[#E7E2D8] rounded-md p-3`}>
            <div className="space-y-1">
              <span className="block text-[11px] font-medium text-[#57534E]">Önerilen Yayın Türü</span>
              <span className="font-mono text-[#1C1917] font-medium">
                {proposal.suggestedEditorialType}
              </span>
            </div>
            <div className="space-y-1">
              <span className="block text-[11px] font-medium text-[#57534E]">
                Aday Arketip Kimlikleri
              </span>
              {proposal.recommendedArchetypeIds.length > 1 ? (
                <div className="space-y-1.5">
                  <div className="font-mono text-[#1C1917] break-all">
                    {proposal.recommendedArchetypeIds.join(', ')}
                  </div>
                  <label className="block text-[11px] text-[#57534E]">
                    Taslağa aktarılacak arketip:
                    <select
                      aria-label="Taslağa aktarılacak arketip"
                      value={effectiveArchetypeId}
                      onChange={(e) => setSelectedArchetypeId(e.target.value)}
                      className="mt-1 w-full rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-1 font-mono text-xs text-[#1C1917]"
                    >
                      {proposal.recommendedArchetypeIds.map((id) => (
                        <option key={id} value={id}>
                          {id}
                          {archetypeLabelById.get(id) ? ` — ${archetypeLabelById.get(id)}` : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              ) : (
                <span className="font-mono text-[#1C1917] font-medium break-all">
                  {proposal.recommendedArchetypeIds[0]}
                  {archetypeLabelById.get(proposal.recommendedArchetypeIds[0])
                    ? ` (${archetypeLabelById.get(proposal.recommendedArchetypeIds[0])})`
                    : ''}
                </span>
              )}
            </div>
          </div>

          {proposal.unknowns.length > 0 && (
            <div className="bg-[#FBF9F5] border border-[#E7E2D8] border-l-[3px] border-l-[#F59E0B] rounded-md p-3 space-y-1.5">
              <h4 className="font-semibold text-[#1C1917]">Belirsizlikler</h4>
              <ul className="list-disc list-inside space-y-1 text-[#44403C] leading-relaxed">
                {proposal.unknowns.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => onDismissProposal(article.articleId)}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-[#1C1917] bg-white border border-[#D6CEBE] hover:bg-[#FBF9F5] rounded-md transition-colors"
            >
              <X className="w-3.5 h-3.5" />
              <span>Reddet</span>
            </button>
            <button
              type="button"
              disabled={!effectiveArchetypeId}
              onClick={() => onAcceptProposal(article.articleId, effectiveArchetypeId)}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-[#9A3412] hover:bg-[#7C2D12] disabled:opacity-50 rounded-md transition-colors"
            >
              <Check className="w-3.5 h-3.5" />
              <span>Sayı Planlayıcı Taslağına Uygula</span>
            </button>
          </div>
        </section>
      )}
    </div>
  );
};
