import type { HealthResponse } from './api.ts';

export type CapabilityFlagState = 'unknown' | 'enabled' | 'disabled';

export interface OperatorConsoleRoute {
  href: '/local-pairing' | '/native-discovery';
  label: string;
  shortLabel: string;
  description: string;
}

export const OPERATOR_CONSOLE_ROUTES: readonly OperatorConsoleRoute[] = [
  {
    href: '/local-pairing',
    label: 'Yerel Eşleştirme Konsolu (/local-pairing)',
    shortLabel: 'Yerel Eşleştirme (/local-pairing)',
    description:
      'Bu iş istasyonundaki tarayıcı oturumunu yerel eşleştirme sırrı ile doğrular; sır yapılandırılmadıysa salt bilgi gösterir.',
  },
  {
    href: '/native-discovery',
    label: 'Aşama 0 Yerel Keşif Konsolu (/native-discovery)',
    shortLabel: 'Yerel Keşif (/native-discovery)',
    description:
      'Kısa ömürlü UXP keşif bileti üretir ve oturum durumunu izler; tarayıcıdan yerel InDesign belge değişikliği yapmaz.',
  },
];

export interface HealthDiagnosticsViewModel {
  isLoaded: boolean;
  phaseLabel: string;
  storageModeLabel: string;
  deploymentScopeRaw: string | null;
  deploymentScopeLabel: string;
  aiStatus: {
    available: boolean;
    isNeutral: boolean;
    label: string;
  };
  indesignRenderer: {
    found: boolean;
    connected: boolean;
    isNeutral: boolean;
    label: string;
    reason: string;
  };
  localPairing: {
    state: CapabilityFlagState;
    label: string;
    compactLabel: string;
  };
  nativeMutation: {
    state: CapabilityFlagState;
    label: string;
    compactLabel: string;
  };
  jobRecoveryDiagnostics: string[];
  approvalClaimDiagnostics: string[];
  totalRecoveryWarnings: number;
  hasRecoveryWarnings: boolean;
  securityNotice: string | null;
}

function sanitizeDiagnostics(items: readonly string[] | undefined): string[] {
  if (!Array.isArray(items)) return [];
  return items
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter((entry) => entry.length > 0);
}

function formatDeploymentScope(raw: string | null): string {
  if (!raw) {
    return 'Bilinmiyor (sunucu yanıtı bekleniyor)';
  }
  if (raw === 'loopback-single-user-dev-only') {
    return 'Yerel loopback · Özel tek kullanıcılı geliştirme (kimlik doğrulama yok)';
  }
  return raw;
}

export function normalizeHealthDiagnostics(
  health: HealthResponse | null | undefined,
): HealthDiagnosticsViewModel {
  if (!health) {
    return {
      isLoaded: false,
      phaseLabel: 'Sunucu durumu bekleniyor',
      storageModeLabel: 'Bilinmiyor (sunucu yanıtı bekleniyor)',
      deploymentScopeRaw: null,
      deploymentScopeLabel: formatDeploymentScope(null),
      aiStatus: {
        available: false,
        isNeutral: true,
        label: 'Kontrol ediliyor',
      },
      indesignRenderer: {
        found: false,
        connected: false,
        isNeutral: true,
        label: 'Durum bekleniyor',
        reason: 'Yerel Adobe InDesign UXP köprüsü durumu sunucudan henüz alınmadı.',
      },
      localPairing: {
        state: 'unknown',
        label: 'Bilinmiyor (sunucu yanıtı bekleniyor)',
        compactLabel: 'Bilinmiyor',
      },
      nativeMutation: {
        state: 'unknown',
        label: 'Bilinmiyor (sunucu yanıtı bekleniyor)',
        compactLabel: 'Bilinmiyor',
      },
      jobRecoveryDiagnostics: [],
      approvalClaimDiagnostics: [],
      totalRecoveryWarnings: 0,
      hasRecoveryWarnings: false,
      securityNotice: null,
    };
  }

  const phaseLabel = health.phase?.trim() || 'Bilinmiyor';
  const storageModeLabel = health.storageMode?.trim() || 'Bilinmiyor (depolama modu alınmadı)';
  const deploymentScopeRaw = health.deploymentScope?.trim() || null;

  const indesign = Array.isArray(health.renderers)
    ? health.renderers.find((renderer) => renderer.id === 'adobe-indesign-uxp-bridge')
    : undefined;

  const indesignConnected = Boolean(indesign?.connected);
  const indesignRenderer = indesign
    ? {
        found: true,
        connected: indesignConnected,
        isNeutral: false,
        label: indesignConnected ? 'Bağlı' : 'Bağlı Değil (Faz D)',
        reason:
          indesign.reason?.trim() ||
          (indesignConnected
            ? 'Yerel Adobe InDesign UXP köprüsü bağlı.'
            : 'Yerel Adobe InDesign UXP köprüsü henüz bağlı değil (Faz D).'),
      }
    : {
        found: false,
        connected: false,
        isNeutral: false,
        label: 'Bağlı Değil (Faz D)',
        reason: 'Yerel Adobe InDesign UXP köprüsü adaptörü sunucu sağlık yanıtında raporlanmadı.',
      };

  const localPairing: HealthDiagnosticsViewModel['localPairing'] =
    health.localPairingEnabled === true
      ? {
          state: 'enabled',
          label: 'Etkin (Yerel eşleştirme sırrı yapılandırılmış)',
          compactLabel: 'Etkin',
        }
      : health.localPairingEnabled === false
      ? {
          state: 'disabled',
          label: 'Yapılandırılmadı (Yerel eşleştirme sırrı tanımlı değil)',
          compactLabel: 'Yapılandırılmadı',
        }
      : {
          state: 'unknown',
          label: 'Bilinmiyor (sunucu alanı bildirmedi)',
          compactLabel: 'Bilinmiyor',
        };

  const nativeMutation: HealthDiagnosticsViewModel['nativeMutation'] =
    health.nativeMutationEnabled === true
      ? {
          state: 'enabled',
          label: 'Etkin',
          compactLabel: 'Etkin',
        }
      : health.nativeMutationEnabled === false
      ? {
          state: 'disabled',
          label: 'Devre Dışı (yerel belge değişikliği kapalı)',
          compactLabel: 'Devre Dışı',
        }
      : {
          state: 'unknown',
          label: 'Bilinmiyor (sunucu alanı bildirmedi)',
          compactLabel: 'Bilinmiyor',
        };

  const jobRecoveryDiagnostics = sanitizeDiagnostics(health.jobRecoveryDiagnostics);
  const approvalClaimDiagnostics = sanitizeDiagnostics(health.approvalClaimDiagnostics);
  const totalRecoveryWarnings = jobRecoveryDiagnostics.length + approvalClaimDiagnostics.length;

  const aiAvailable = Boolean(health.aiProvider?.available);

  return {
    isLoaded: true,
    phaseLabel,
    storageModeLabel,
    deploymentScopeRaw,
    deploymentScopeLabel: formatDeploymentScope(deploymentScopeRaw),
    aiStatus: {
      available: aiAvailable,
      isNeutral: false,
      label: aiAvailable ? 'Hazır (Opt-in)' : 'Anahtar Yok',
    },
    indesignRenderer,
    localPairing,
    nativeMutation,
    jobRecoveryDiagnostics,
    approvalClaimDiagnostics,
    totalRecoveryWarnings,
    hasRecoveryWarnings: totalRecoveryWarnings > 0,
    securityNotice: health.securityNotice?.trim() || null,
  };
}
