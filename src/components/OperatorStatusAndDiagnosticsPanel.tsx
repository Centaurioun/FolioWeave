import React from 'react';
import { AlertTriangle, ExternalLink, Info, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { HealthResponse } from '../lib/api.ts';
import {
  OPERATOR_CONSOLE_ROUTES,
  normalizeHealthDiagnostics,
  type CapabilityFlagState,
} from '../lib/health-diagnostics.ts';

function flagToneClass(state: CapabilityFlagState, enabledIsPositive: boolean): string {
  if (state === 'unknown') return 'text-[#625C56]';
  if (state === 'enabled') return enabledIsPositive ? 'text-[#137A3B]' : 'text-[var(--color-warning-text)]';
  return 'text-[#625C56]';
}

export interface OperatorStatusAndDiagnosticsPanelProps {
  health: HealthResponse | null;
  mode?: 'full' | 'compact';
}

export const OperatorStatusAndDiagnosticsPanel: React.FC<OperatorStatusAndDiagnosticsPanelProps> = ({
  health,
  mode = 'full',
}) => {
  const vm = normalizeHealthDiagnostics(health);

  if (mode === 'compact') {
    return (
      <div
        data-testid="operator-status-panel-compact"
        className="mt-3 p-3 bg-[#FBF9F5] border border-[#E7E2D8] rounded space-y-2.5 text-[11px] text-[#44403C]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-semibold text-[#1C1917] inline-flex items-center gap-1.5">
            {vm.hasRecoveryWarnings ? (
              <AlertTriangle className="w-3.5 h-3.5 text-[var(--color-warning-accent)] shrink-0" />
            ) : (
              <Info className="w-3.5 h-3.5 text-[#625C56] shrink-0" />
            )}
            <span>Operatör Durumu ve Kurtarma Tanıları</span>
          </span>
          {vm.hasRecoveryWarnings ? (
            <span className="font-mono font-semibold text-[var(--color-warning-text)]">
              {vm.totalRecoveryWarnings} kurtarma uyarısı
            </span>
          ) : (
            <span className="font-mono text-[#625C56]">
              {vm.isLoaded ? '0 kurtarma uyarısı' : 'Sunucu bekleniyor'}
            </span>
          )}
        </div>

        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 font-mono tabular-nums">
          <div>
            <dt className="inline font-normal text-[#625C56]">Yerel Eşleştirme: </dt>
            <dd className={`inline font-semibold ${flagToneClass(vm.localPairing.state, true)}`}>
              {vm.localPairing.compactLabel}
            </dd>
          </div>
          <div>
            <dt className="inline font-normal text-[#625C56]">Yerel Değişiklik: </dt>
            <dd className={`inline font-semibold ${flagToneClass(vm.nativeMutation.state, false)}`}>
              {vm.nativeMutation.compactLabel}
            </dd>
          </div>
          <div className="sm:col-span-2">
            <dt className="inline font-normal text-[#625C56]">Kapsam: </dt>
            <dd className="inline break-words [overflow-wrap:anywhere] text-[#44403C]">
              {vm.deploymentScopeRaw ?? vm.deploymentScopeLabel}
            </dd>
          </div>
        </dl>

        {vm.hasRecoveryWarnings && (
          <div
            role="status"
            className="p-2 bg-[#FFFBEB] border border-[#F59E0B] rounded text-[var(--color-warning-text)] space-y-1"
          >
            <div className="font-semibold">
              Kurtarma Tanıları ({vm.jobRecoveryDiagnostics.length} iş deposu ·{' '}
              {vm.approvalClaimDiagnostics.length} onay günlüğü)
            </div>
            <ul className="list-disc pl-4 space-y-0.5 font-mono break-words [overflow-wrap:anywhere]">
              {[...vm.jobRecoveryDiagnostics, ...vm.approvalClaimDiagnostics]
                .slice(0, 3)
                .map((item, idx) => (
                  <li key={idx} className="break-words [overflow-wrap:anywhere]">
                    {item}
                  </li>
                ))}
            </ul>
          </div>
        )}

        {vm.securityNotice && (
          <p className="text-[#57534E] leading-relaxed break-words [overflow-wrap:anywhere]">{vm.securityNotice}</p>
        )}

        <div className="flex flex-wrap gap-2 pt-1">
          {OPERATOR_CONSOLE_ROUTES.map((route) => (
            <a
              key={route.href}
              href={route.href}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[#D6CEBE] bg-white hover:bg-[#F3EFE6] text-[#1C1917] font-medium transition-colors"
            >
              <span>{route.shortLabel}</span>
              <ExternalLink className="w-3 h-3 text-[#625C56] shrink-0" />
            </a>
          ))}
        </div>
      </div>
    );
  }

  return (
    <section
      aria-labelledby="operator-status-diagnostics-heading"
      data-testid="operator-status-panel-full"
      className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-5 text-xs"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-[#E7E2D8]">
        <div className="space-y-1">
          <h2
            id="operator-status-diagnostics-heading"
            className="text-base font-serif-editorial font-semibold text-[#1C1917] flex items-center gap-2"
          >
            {vm.hasRecoveryWarnings ? (
              <ShieldAlert className="w-4 h-4 text-[var(--color-warning-accent)] shrink-0" />
            ) : (
              <ShieldCheck className="w-4 h-4 text-[#625C56] shrink-0" />
            )}
            <span>Operatör Durumu, Kurtarma Tanıları ve Yerel Konsollar</span>
          </h2>
          <p className="text-[#57534E]">
            Sunucu <code className="font-mono">GET /api/health</code> tanıları, yerel eşleştirme sınırları ve operatör rotaları doğrudan canlı durumdan okunur.
          </p>
        </div>
        <span
          className={`font-mono font-semibold whitespace-nowrap ${
            vm.hasRecoveryWarnings
              ? 'text-[var(--color-warning-text)]'
              : 'text-[#625C56]'
          }`}
        >
          {vm.hasRecoveryWarnings
            ? `${vm.totalRecoveryWarnings} Kurtarma Uyarısı`
            : vm.isLoaded
            ? 'Kurtarma Uyarısı Yok'
            : 'Sunucu Yanıtı Bekleniyor'}
        </span>
      </div>

      {/* Live Capability & Boundary Readouts */}
      <dl className="grid grid-cols-1 md:grid-cols-2 gap-4 bg-white border border-[#E7E2D8] rounded p-4">
        <div className="space-y-1">
          <dt className="text-[11px] tracking-wide text-[#625C56] font-semibold">
            Aktif Sunucu Fazı
          </dt>
          <dd className="font-mono text-[#1C1917] break-words [overflow-wrap:anywhere]">{vm.phaseLabel}</dd>
        </div>

        <div className="space-y-1">
          <dt className="text-[11px] tracking-wide text-[#625C56] font-semibold">
            Dağıtım Kapsamı (<code className="font-mono font-normal">deploymentScope</code>)
          </dt>
          <dd className="text-[#1C1917] space-y-0.5">
            <div>{vm.deploymentScopeLabel}</div>
            {vm.deploymentScopeRaw && (
              <code className="font-mono text-[11px] text-[#57534E]">{vm.deploymentScopeRaw}</code>
            )}
          </dd>
        </div>

        <div className="space-y-1">
          <dt className="text-[11px] tracking-wide text-[#625C56] font-semibold">
            Yerel Eşleştirme (<code className="font-mono font-normal">localPairingEnabled</code>)
          </dt>
          <dd className={`font-mono font-semibold ${flagToneClass(vm.localPairing.state, true)}`}>
            {vm.localPairing.label}
          </dd>
        </div>

        <div className="space-y-1">
          <dt className="text-[11px] tracking-wide text-[#625C56] font-semibold">
            Yerel Belge Değişikliği (<code className="font-mono font-normal">nativeMutationEnabled</code>)
          </dt>
          <dd className={`font-mono font-semibold ${flagToneClass(vm.nativeMutation.state, false)}`}>
            {vm.nativeMutation.label}
          </dd>
        </div>

        <div className="space-y-1 md:col-span-2">
          <dt className="text-[11px] tracking-wide text-[#625C56] font-semibold">
            Yerel Adobe InDesign UXP Köprüsü
          </dt>
          <dd className="text-[#44403C] space-y-0.5">
            <span
              className={`font-mono font-semibold ${
                vm.indesignRenderer.isNeutral
                  ? 'text-[#625C56]'
                  : vm.indesignRenderer.connected
                  ? 'text-[#137A3B]'
                  : 'text-[var(--color-warning-text)]'
              }`}
            >
              {vm.indesignRenderer.label}
            </span>
            <p className="text-[#57534E]">{vm.indesignRenderer.reason}</p>
          </dd>
        </div>
      </dl>

      {/* Security Notice */}
      <div className="p-4 bg-white border border-[#E7E2D8] rounded space-y-1.5">
        <div className="font-semibold text-[#1C1917]">Sunucu Güvenlik Bildirimi (securityNotice)</div>
        <p className="text-[#57534E] leading-relaxed break-words [overflow-wrap:anywhere]">
          {vm.securityNotice ??
            'Sunucu sağlık yanıtı bekleniyor; yerel eşleştirme ve güvenlik sınırı bildirimi henüz alınmadı.'}
        </p>
      </div>

      {/* Recovery Diagnostics */}
      <div
        className={`p-4 rounded border space-y-3 ${
          vm.hasRecoveryWarnings
            ? 'bg-[#FFFBEB] border-[#F59E0B] text-[var(--color-warning-text)]'
            : 'bg-white border-[#E7E2D8] text-[#44403C]'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-semibold flex items-center gap-1.5">
            {vm.hasRecoveryWarnings ? (
              <AlertTriangle className="w-4 h-4 shrink-0" />
            ) : (
              <Info className="w-4 h-4 text-[#625C56] shrink-0" />
            )}
            <span>Çökme / Başlatma Kurtarma Tanıları</span>
          </div>
          <span className="font-mono text-[11px]">
            İş Deposu: {vm.jobRecoveryDiagnostics.length} · Onay Günlüğü:{' '}
            {vm.approvalClaimDiagnostics.length}
          </span>
        </div>

        {!vm.isLoaded ? (
          <p className="text-[#57534E]">
            Sunucu sağlık yanıtı bekleniyor; kurtarma tanıları henüz okunmadı.
          </p>
        ) : !vm.hasRecoveryWarnings ? (
          <p className="text-[#57534E]">
            İş deposu (<code>jobRecoveryDiagnostics</code>) ve onay talebi günlüğü (
            <code>approvalClaimDiagnostics</code>) için kurtarma uyarısı bildirilmedi.
          </p>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <div className="font-semibold">
                İş Deposu Tanıları (<code>jobRecoveryDiagnostics</code>)
              </div>
              {vm.jobRecoveryDiagnostics.length === 0 ? (
                <p className="text-[#57534E]">Kayıtlı iş deposu kurtarma uyarısı yok.</p>
              ) : (
                <ul className="list-disc pl-4 space-y-1 font-mono text-[11px] break-words [overflow-wrap:anywhere]">
                  {vm.jobRecoveryDiagnostics.map((diag, idx) => (
                    <li key={idx} className="break-words [overflow-wrap:anywhere]">
                      {diag}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="space-y-1.5">
              <div className="font-semibold">
                Onay Talebi Günlüğü Tanıları (<code>approvalClaimDiagnostics</code>)
              </div>
              {vm.approvalClaimDiagnostics.length === 0 ? (
                <p className="text-[#57534E]">Kayıtlı onay günlüğü kurtarma uyarısı yok.</p>
              ) : (
                <ul className="list-disc pl-4 space-y-1 font-mono text-[11px] break-words [overflow-wrap:anywhere]">
                  {vm.approvalClaimDiagnostics.map((diag, idx) => (
                    <li key={idx} className="break-words [overflow-wrap:anywhere]">
                      {diag}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Mounted Local Operator Console Routes */}
      <div className="space-y-2.5">
        <div className="font-semibold text-[#1C1917]">
          Yerel Operatör Konsolları (Loopback Rotaları)
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {OPERATOR_CONSOLE_ROUTES.map((route) => (
            <div
              key={route.href}
              className="p-3.5 bg-white border border-[#E7E2D8] rounded flex flex-col justify-between gap-2.5"
            >
              <div className="space-y-1">
                <div className="font-semibold text-[#1C1917]">{route.label}</div>
                <p className="text-[#57534E] leading-relaxed">{route.description}</p>
              </div>
              <div>
                <a
                  href={route.href}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-[#D6CEBE] bg-[#FBF9F5] hover:bg-[#EBE6DF] text-[#1C1917] font-medium transition-colors"
                >
                  <span>Konsolu Aç ({route.href})</span>
                  <ExternalLink className="w-3.5 h-3.5 text-[#625C56] shrink-0" />
                </a>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
};

export interface GlobalRecoveryBannerProps {
  health: HealthResponse | null;
  onOpenSettings: () => void;
}

export const GlobalRecoveryBanner: React.FC<GlobalRecoveryBannerProps> = ({
  health,
  onOpenSettings,
}) => {
  const vm = normalizeHealthDiagnostics(health);
  if (!vm.hasRecoveryWarnings) return null;

  const previewItems = [...vm.jobRecoveryDiagnostics, ...vm.approvalClaimDiagnostics].slice(0, 2);

  return (
    <div
      id="global-recovery-banner"
      role="alert"
      className="p-3.5 bg-[#FFFBEB] border border-[#F59E0B] rounded-md flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-[var(--color-warning-text)]"
    >
      <div className="flex items-start gap-2.5 min-w-0">
        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[var(--color-warning-accent)]" />
        <div className="space-y-1 min-w-0">
          <div>
            <strong>KURTARMA UYARISI ({vm.totalRecoveryWarnings}):</strong> Sunucu başlatma veya
            çökme kurtarma sırasında {vm.jobRecoveryDiagnostics.length} iş deposu ve{' '}
            {vm.approvalClaimDiagnostics.length} onay günlüğü tanısı kaydetti.
          </div>
          {previewItems.length > 0 && (
            <div className="font-mono text-[11px] break-words [overflow-wrap:anywhere]">
              {previewItems.join(' · ')}
            </div>
          )}
        </div>
      </div>
      <button
        type="button"
        onClick={onOpenSettings}
        className="px-3 py-1.5 text-xs font-medium text-[#92400E] border border-[#D97706] bg-white hover:bg-[#FEF3C7] rounded whitespace-nowrap shrink-0"
      >
        Ayarlar&apos;da İncele
      </button>
    </div>
  );
};
