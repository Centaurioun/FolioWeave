import React from 'react';
import type { DesignProfile } from '../../../packages/contracts/src/r14/archetype-design-profile.ts';
import type { ProvenanceRichLayoutArchetype, SynthesizedDesignRule } from '../../../packages/contracts/src/r14/design-dna.ts';
import type { ProjectDesignDnaSummaryDto } from '../../lib/api.ts';

export function formatReviewBadge(status: string): { label: string; className: string } {
  if (status === 'approved' || status === 'verified') {
    return {
      label: 'Onaylandı',
      className: 'bg-[#E6F4F1] text-[#004F51] border border-[#99D5CF]',
    };
  }
  if (status === 'rejected') {
    return {
      label: 'Reddedildi',
      className: 'bg-[#FEE2E2] text-[#991B1B] border border-[#FCA5A5]',
    };
  }
  if (status === 'sample-only' || status === 'sample') {
    return {
      label: 'Örnek Veri',
      className: 'bg-[#F5EFE6] text-[#57534E] border border-[#E7E2D8]',
    };
  }
  return {
    label: 'İnceleme Bekliyor',
    className: 'bg-[#FFEDD5] text-[#9A3412] border border-[#FDBA74]',
  };
}

export interface DesignReviewPayload {
  decision: 'approved' | 'rejected';
  actorId: string;
  reason: string;
  expectedEraId?: string;
  expectedStateVersion: number;
}

export interface DesignReviewListsProps {
  designProfile: DesignProfile;
  designDna?: ProjectDesignDnaSummaryDto;
  selectedEraId: string;
  canMutateSelectedEra: boolean;
  richRulesById: ReadonlyMap<string, SynthesizedDesignRule>;
  richArchetypesById: ReadonlyMap<string, ProvenanceRichLayoutArchetype>;
  onReviewRule?: (ruleId: string, payload: DesignReviewPayload) => Promise<void> | void;
  onReviewArchetype?: (archetypeId: string, payload: DesignReviewPayload) => Promise<void> | void;
}

export const DesignReviewLists: React.FC<DesignReviewListsProps> = ({
  designProfile,
  designDna,
  selectedEraId,
  canMutateSelectedEra,
  richRulesById,
  richArchetypesById,
  onReviewRule,
  onReviewArchetype,
}) => (
  <>
    {/* Tasarım Kuralları Section */}
    <section aria-labelledby="tasarim-kurallari-baslik" className="space-y-3">
      <div className="flex items-center justify-between">
        <h2
          id="tasarim-kurallari-baslik"
          className="text-lg font-serif-editorial font-semibold text-[#1C1917]"
        >
          Tasarım Kuralları
        </h2>
        <span className="font-mono text-xs text-[#57534E] tabular-nums">
          {designProfile.rules.length} kural listeleniyor
        </span>
      </div>
      {designProfile.rules.length === 0 ? (
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-lg text-xs text-[#57534E]">
          Bu projede henüz kaynakla desteklenen veya onaylanmış tasarım kuralı yok. İçe aktarılan IDML
          kaynağı hazır olduğunda üstteki <strong>Tasarım DNA&apos;sını Çıkar</strong> eylemiyle aday
          kuralları üretebilirsiniz.
        </div>
      ) : (
        <div className="space-y-3">
          {designProfile.rules.map((rule) => {
            const richRule = richRulesById.get(rule.ruleId);
            const badge = formatReviewBadge(richRule?.provenance.reviewLifecycleStatus ?? rule.status);
            const canReviewThisRule =
              canMutateSelectedEra &&
              Boolean(onReviewRule) &&
              Boolean(richRule) &&
              Boolean(designDna) &&
              richRule?.designEraId === selectedEraId;
            return (
              <div
                key={rule.ruleId}
                className="bg-white border border-[#E7E2D8] rounded-lg px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
              >
                <div className="space-y-1 min-w-0">
                  <h3 className="text-base font-serif-editorial font-semibold text-[#1C1917]">
                    {rule.title}
                  </h3>
                  <p className="text-xs text-[#57534E]">{rule.rationale}</p>
                  <div className="font-mono text-[11px] text-[#625C56] tabular-nums">
                    {rule.sourceReferences.join(' · ')} · Destek: {rule.supportCount} ·{' '}
                    {rule.enforcement === 'hard' ? 'Katı' : 'Esnek'} · kalibre edilmemiş
                  </div>
                  {richRule?.provenance.reviewedBy && (
                    <div className="font-mono text-[11px] text-[#57534E]">
                      İnceleyen: {richRule.provenance.reviewedBy}
                      {richRule.provenance.reviewNote ? ` · ${richRule.provenance.reviewNote}` : ''}
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-2.5 shrink-0">
                  <span className={`font-medium text-[11px] px-2.5 py-1 rounded ${badge.className}`}>
                    {badge.label}
                  </span>
                  {!designProfile.isSampleData && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={!canReviewThisRule}
                        onClick={() =>
                          designDna &&
                          richRule &&
                          onReviewRule?.(rule.ruleId, {
                            decision: 'approved',
                            actorId: 'editor-workbench',
                            reason: 'Editör tarafından yerel inceleme ile onaylandı.',
                            expectedEraId: richRule.designEraId,
                            expectedStateVersion: designDna.stateVersion,
                          })
                        }
                        className="border border-[#E7E2D8] bg-white hover:bg-[#FBF9F5] disabled:opacity-50 text-[#1C1917] text-xs font-medium px-3 py-1.5 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                      >
                        Onayla
                      </button>
                      <button
                        type="button"
                        disabled={!canReviewThisRule}
                        onClick={() =>
                          designDna &&
                          richRule &&
                          onReviewRule?.(rule.ruleId, {
                            decision: 'rejected',
                            actorId: 'editor-workbench',
                            reason: 'Editör tarafından yerel inceleme ile reddedildi.',
                            expectedEraId: richRule.designEraId,
                            expectedStateVersion: designDna.stateVersion,
                          })
                        }
                        className="border border-[#E7E2D8] bg-white hover:bg-[#FBF9F5] disabled:opacity-50 text-[#57534E] text-xs font-medium px-3 py-1.5 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                      >
                        Reddet
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>

    {/* Kayıtlı Mizanpaj Arketipleri Section */}
    <section aria-labelledby="arketip-listesi-baslik" className="space-y-3">
      <div className="flex items-center justify-between">
        <h2
          id="arketip-listesi-baslik"
          className="text-lg font-serif-editorial font-semibold text-[#1C1917]"
        >
          Kayıtlı Mizanpaj Arketipleri
        </h2>
        <span className="font-mono text-xs text-[#57534E] tabular-nums">
          {designProfile.archetypes.length} arketip tanımlı
        </span>
      </div>
      {designProfile.archetypes.length === 0 ? (
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-lg text-xs text-[#57534E]">
          Bu projede henüz kaynakla desteklenen mizanpaj arketipi yok. Geçerli bir{' '}
          <code className="font-mono">.idml</code> arşivi içe aktarıp çıkarım çalıştırdığınızda
          adaylar burada listelenir.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {designProfile.archetypes.map((arch) => {
            const richArch = richArchetypesById.get(arch.archetypeId);
            const lifecycle = richArch?.provenance.reviewLifecycleStatus ?? arch.status;
            const badge = formatReviewBadge(lifecycle);
            const isApproved = lifecycle === 'approved';
            const canReviewThisArch =
              canMutateSelectedEra &&
              Boolean(onReviewArchetype) &&
              Boolean(richArch) &&
              Boolean(designDna) &&
              richArch?.designEraId === selectedEraId;
            const primaryEv = arch.sourceEvidence[0];
            return (
              <div
                key={arch.archetypeId}
                className="bg-white border border-[#E7E2D8] rounded-lg p-5 flex flex-col justify-between gap-4"
              >
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <h3 className="text-base font-serif-editorial font-semibold text-[#1C1917]">
                      {arch.label}
                    </h3>
                    <span
                      className={`font-medium text-[11px] px-2.5 py-0.5 rounded shrink-0 ${badge.className}`}
                    >
                      {badge.label}
                    </span>
                  </div>
                  <p className="text-xs text-[#57534E]">
                    {arch.description || `Rol: ${arch.contentRole} · Yuvalar: ${arch.expectedSlots.join(', ')}`}
                  </p>
                  <div className="font-mono text-[11px] text-[#625C56]">
                    Yuvalar: {arch.expectedSlots.join(' · ')}
                  </div>
                  {!isApproved && !designProfile.isSampleData && (
                    <p className="text-[11px] text-[#9A3412]">
                      Onaylanmamış adaylar katı kısıt eşleşmesine (<code className="font-mono">evaluateHardConstraints</code>) dahil edilmez.
                    </p>
                  )}
                  {richArch?.provenance.reviewedBy && (
                    <div className="font-mono text-[11px] text-[#57534E]">
                      İnceleyen: {richArch.provenance.reviewedBy}
                      {richArch.provenance.reviewNote ? ` · ${richArch.provenance.reviewNote}` : ''}
                    </div>
                  )}
                </div>
                <div className="pt-3 border-t border-[#E7E2D8] flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-[11px] text-[#625C56] tabular-nums">
                    {primaryEv
                      ? `${primaryEv.issueId}, s.${primaryEv.pageIndex} · #${primaryEv.sourceFileHash.slice(0, 8)}`
                      : arch.archetypeId}
                  </span>
                  {!designProfile.isSampleData && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={!canReviewThisArch}
                        onClick={() =>
                          designDna &&
                          richArch &&
                          onReviewArchetype?.(arch.archetypeId, {
                            decision: 'approved',
                            actorId: 'editor-workbench',
                            reason: 'Editör tarafından yerel inceleme ile onaylandı.',
                            expectedEraId: richArch.designEraId,
                            expectedStateVersion: designDna.stateVersion,
                          })
                        }
                        className="border border-[#E7E2D8] bg-white hover:bg-[#FBF9F5] disabled:opacity-50 text-[#1C1917] text-[11px] font-medium px-2.5 py-1 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                      >
                        Onayla
                      </button>
                      <button
                        type="button"
                        disabled={!canReviewThisArch}
                        onClick={() =>
                          designDna &&
                          richArch &&
                          onReviewArchetype?.(arch.archetypeId, {
                            decision: 'rejected',
                            actorId: 'editor-workbench',
                            reason: 'Editör tarafından yerel inceleme ile reddedildi.',
                            expectedEraId: richArch.designEraId,
                            expectedStateVersion: designDna.stateVersion,
                          })
                        }
                        className="border border-[#E7E2D8] bg-white hover:bg-[#FBF9F5] disabled:opacity-50 text-[#57534E] text-[11px] font-medium px-2.5 py-1 rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
                      >
                        Reddet
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  </>
);
