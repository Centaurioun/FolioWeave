import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Info,
  Play,
  ShieldAlert,
} from 'lucide-react';
import { api, type ArtifactAuditResponse } from '../lib/api.ts';

export const SettingsArtifactAuditPanel: React.FC = () => {
  const [auditResult, setAuditResult] = useState<ArtifactAuditResponse | null>(null);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);

  const handleRunArtifactAudit = async () => {
    setAuditLoading(true);
    setAuditError(null);
    try {
      const result = await api.auditArtifacts();
      setAuditResult(result);
    } catch (error) {
      setAuditResult(null);
      setAuditError(error instanceof Error ? error.message : 'Artifact denetimi tamamlanamadı.');
    } finally {
      setAuditLoading(false);
    }
  };

  const hasArtifactIssues = (auditResult?.counts.totalIssues ?? 0) > 0;

  return (
    <section
      aria-labelledby="artifact-audit-heading"
      className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-4 text-xs"
    >
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2 font-semibold text-sm text-[#1C1917]">
            <ShieldAlert className="w-4 h-4 text-[#9A3412]" />
            <h2 id="artifact-audit-heading">Artifact Bütünlük Denetimi (Salt Okunur)</h2>
          </div>
          <p className="text-[#57534E] leading-relaxed">
            Disk üzerinde tam SHA-256 taramasını yalnızca operatör isteğiyle çalıştırır; dosya silmez veya değiştirmez. Tüm karantina ve temizleme işlemleri yalnızca sunucu durdurulmuşken çevrimdışı CLI ile yapılır.
          </p>
        </div>
        <button
          type="button"
          onClick={handleRunArtifactAudit}
          disabled={auditLoading}
          className="shrink-0 inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-md bg-[#1C1917] text-[#FAF8F4] font-medium hover:bg-[#292524] disabled:opacity-60 cursor-pointer"
        >
          <Play className="w-3.5 h-3.5" />
          <span>{auditLoading ? 'Denetleniyor…' : 'Denetimi Çalıştır'}</span>
        </button>
      </div>

      {auditError && (
        <div
          role="alert"
          className="p-3 rounded-md bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] space-y-1"
        >
          <div className="font-semibold flex items-center gap-1.5">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>Denetim Çalıştırılamadı</span>
          </div>
          <p>
            {auditError === 'LOCAL_PAIRING_REQUIRED'
              ? 'Yerel eşleştirme (LOCAL_PAIRING_REQUIRED) etkin olduğu için bu denetim geçerli bir eşleştirilmiş yerel oturum çerezi gerektirir.'
              : auditError}
          </p>
        </div>
      )}

      {auditResult && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#E7E2D8]">
            <div className="flex items-center gap-2 font-semibold">
              {hasArtifactIssues ? (
                <>
                  <AlertTriangle className="w-4 h-4 text-[#B45309]" />
                  <span className="text-[#92400E]">
                    Sorun Tespit Edildi ({auditResult.counts.totalIssues} kayıt)
                  </span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="w-4 h-4 text-[#137A3B]" />
                  <span className="text-[#137A3B]">Temiz — Bütünlük Sorunu Yok</span>
                </>
              )}
            </div>
            <span className="font-mono text-[11px] text-[#57534E]">
              Denetim zamanı: {auditResult.auditedAt} · Salt okunur
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 font-mono tabular-nums">
            <div className="p-3 bg-white border border-[#E7E2D8] rounded">
              <div className="text-[#57534E]">Yetim Dosyalar (orphan)</div>
              <div className="text-base font-semibold text-[#1C1917] mt-0.5">
                {auditResult.counts.orphanFiles}
              </div>
            </div>
            <div className="p-3 bg-white border border-[#E7E2D8] rounded">
              <div className="text-[#57534E]">Eksik Artifactler (missing)</div>
              <div className="text-base font-semibold text-[#1C1917] mt-0.5">
                {auditResult.counts.missingArtifacts}
              </div>
            </div>
            <div className="p-3 bg-white border border-[#E7E2D8] rounded">
              <div className="text-[#57534E]">Bozuk Artifactler (corrupt)</div>
              <div className="text-base font-semibold text-[#1C1917] mt-0.5">
                {auditResult.counts.corruptArtifacts}
              </div>
            </div>
          </div>

          <div className="p-3 rounded bg-[#F5F1E8] border border-[#E7E2D8] text-[#44403C] flex items-start gap-2">
            <Info className="w-4 h-4 text-[#9A3412] shrink-0 mt-0.5" />
            <p className="leading-relaxed">{auditResult.notice}</p>
          </div>

          {hasArtifactIssues && (
            <div className="space-y-3">
              {auditResult.orphanFileIds.length > 0 && (
                <div className="space-y-1">
                  <div className="font-semibold text-[#1C1917]">
                    Yetim Dosya Kimlikleri ({auditResult.orphanFileIds.length})
                  </div>
                  <ul className="p-2.5 bg-white border border-[#E7E2D8] rounded font-mono text-[11px] text-[#44403C] space-y-1">
                    {auditResult.orphanFileIds.map((id) => (
                      <li key={id}>{id}</li>
                    ))}
                  </ul>
                </div>
              )}

              {auditResult.missingArtifactIds.length > 0 && (
                <div className="space-y-1">
                  <div className="font-semibold text-[#1C1917]">
                    Eksik Artifact Kimlikleri ({auditResult.missingArtifactIds.length})
                  </div>
                  <ul className="p-2.5 bg-white border border-[#E7E2D8] rounded font-mono text-[11px] text-[#44403C] space-y-1">
                    {auditResult.missingArtifactIds.map((id) => (
                      <li key={id}>{id}</li>
                    ))}
                  </ul>
                </div>
              )}

              {auditResult.corruptArtifactIds.length > 0 && (
                <div className="space-y-1">
                  <div className="font-semibold text-[#1C1917]">
                    Bozuk Artifact Kimlikleri ({auditResult.corruptArtifactIds.length})
                  </div>
                  <ul className="p-2.5 bg-white border border-[#E7E2D8] rounded font-mono text-[11px] text-[#44403C] space-y-1">
                    {auditResult.corruptArtifactIds.map((id) => (
                      <li key={id}>{id}</li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="p-3.5 rounded bg-[#FFFBEB] border border-[#FDE68A] text-[#78350F] space-y-2">
                <div className="font-semibold">
                  Çevrimdışı CLI Düzeltme Komutları (Sunucuyu Durdurduktan Sonra Çalıştırın)
                </div>
                <p className="leading-relaxed">
                  Arayüz salt okunurdur. Yedekleme öncesinde sunucuyu durdurup aşağıdaki çevrimdışı komutlarla doğrulama ve karantina uygulayın:
                </p>
                <pre className="p-3 rounded bg-[#1C1917] text-[#FAF8F4] font-mono text-[11px] overflow-x-auto leading-relaxed">
{`./node_modules/.bin/tsx tools/local-backup.ts audit-artifacts "$FOLIOWEAVE_DATA_DIR"
./node_modules/.bin/tsx tools/local-backup.ts cleanup-artifacts "$FOLIOWEAVE_DATA_DIR" --dry-run
./node_modules/.bin/tsx tools/local-backup.ts cleanup-artifacts "$FOLIOWEAVE_DATA_DIR" --confirm-quarantine-orphans`}
                </pre>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
