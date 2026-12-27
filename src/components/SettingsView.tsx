import React from 'react';
import {
  FileCode2,
  HardDrive,
  Server,
} from 'lucide-react';
import { OperatorStatusAndDiagnosticsPanel } from './OperatorStatusAndDiagnosticsPanel.tsx';
import type { HealthResponse } from '../lib/api.ts';
import { normalizeHealthDiagnostics } from '../lib/health-diagnostics.ts';

// ---------------------------------------------------------------------------
// 09. AYARLAR (SETTINGS, PRIVACY & MCP ARCHITECTURE) VIEW
// ---------------------------------------------------------------------------

export const SettingsView: React.FC<{
  health: HealthResponse | null;
}> = ({ health }) => {
  const healthVm = normalizeHealthDiagnostics(health);

  return (
    <div className="space-y-8">
      <div className="pb-6 border-b border-[#E7E2D8]">
        <p className="text-xs uppercase tracking-widest text-[#625C56] mb-1">
          09. Sistem Ayarları, Sunucu Gizliliği ve MCP Mimarisi
        </p>
        <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
          Çalışma Ortamı Sınırları ve Uzantı Noktaları
        </h1>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 text-xs">
        {/* Server-Side AI Provider Card */}
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-3 min-w-0">
          <div className="flex items-center gap-2 font-semibold text-sm text-[#1C1917]">
            <Server className="w-4 h-4 text-[#9A3412] shrink-0" />
            <span>Sunucu Taraflı Gemini Sağlayıcısı</span>
          </div>
          <div className="font-mono tabular-nums text-[#44403C] space-y-1">
            <div>
              Durum:{' '}
              <strong
                className={
                  healthVm.aiStatus.isNeutral
                    ? 'text-[#625C56]'
                    : healthVm.aiStatus.available
                    ? 'text-[#137A3B]'
                    : 'text-[#B45309]'
                }
              >
                {healthVm.aiStatus.isNeutral
                  ? 'Sunucu Durumu Bekleniyor'
                  : healthVm.aiStatus.available
                  ? 'AI Hazır (Server Key Mevcut)'
                  : 'AI Devre Dışı (Anahtar Tanımlı Değil)'}
              </strong>
            </div>
            <div className="break-words [overflow-wrap:anywhere]">
              Model: {health?.aiProvider.configuredModel ?? 'gemini-4-argon'}
            </div>
            <div className="break-words [overflow-wrap:anywhere]">
              Çalışma Modu: {health?.aiProvider.mode ?? 'server-side-opt-in'}
            </div>
          </div>
          <p className="text-[#57534E] leading-relaxed break-words [overflow-wrap:anywhere]">
            {health?.aiProvider.notice ??
              'GEMINI_API_KEY yalnızca sunucu ortamında okunur; tarayıcıya asla gönderilmez ve uygulama açılışında otomatik model çağrısı yapılmaz.'}
          </p>
        </div>

        {/* Ephemeral Storage Card */}
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-3 min-w-0">
          <div className="flex items-center gap-2 font-semibold text-sm text-[#1C1917]">
            <HardDrive className="w-4 h-4 text-[#9A3412] shrink-0" />
            <span>Yerel Kalıcı Saklama & Dağıtım Sınırı</span>
          </div>
          <div className="font-mono text-[#44403C] space-y-1">
            <div className="break-words [overflow-wrap:anywhere]">
              Depolama Modu: <strong>{healthVm.storageModeLabel}</strong>
            </div>
            <div className="break-words [overflow-wrap:anywhere]">
              Dağıtım Kapsamı: <strong>{healthVm.deploymentScopeLabel}</strong>
            </div>
          </div>
          <p className="text-[#57534E] leading-relaxed break-words [overflow-wrap:anywhere]">
            Projeler, özgün kaynak baytları ve üretim çıktıları bu bilgisayarda SHA-256 doğrulamasıyla kalıcı tutulur. Depolama yerel kullanıcı hesabı kapsamındadır ve şifrelenmiş değildir; uygulama yalnızca loopback üzerinde çalışır.
          </p>
        </div>

        {/* Read-Only STDIO MCP Server Card */}
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-3">
          <div className="flex items-center gap-2 font-semibold text-sm text-[#1C1917]">
            <FileCode2 className="w-4 h-4 text-[#9A3412]" />
            <span>Harici Ajan &amp; Salt Okunur STDIO MCP Sunucusu</span>
          </div>
          <div className="font-mono text-[#1C1917] font-semibold">
            Durum: Salt Okunur STDIO MCP Hazır · İsteğe Bağlı Yerel Başlatma
          </div>
          <p className="text-[#57534E] leading-relaxed">
            <code className="font-mono">@modelcontextprotocol/sdk</code> tabanlı isteğe bağlı salt okunur STDIO MCP sunucusu (<code className="font-mono">bun run mcp:stdio</code> / <code className="font-mono">bun run mcp:stdio:dev</code>, <code className="font-mono">src/server/mcp/stdio.ts</code>) yerel <code className="font-mono">FOLIOWEAVE_DATA_DIR</code> ön kontrolüyle <code className="font-mono">list_projects</code> ve <code className="font-mono">get_project_overview</code> araçlarını sunar; yazma metinlerini veya ikili kaynakları dışa açmaz ve yerel belge değişikliği yapmaz.
          </p>
        </div>
      </div>

      <OperatorStatusAndDiagnosticsPanel health={health} mode="full" />
    </div>
  );
};
