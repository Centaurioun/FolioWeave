import React from 'react';
import {
  FileCode2,
  HardDrive,
  Server,
} from 'lucide-react';
import type { HealthResponse } from '../lib/api.ts';

// ---------------------------------------------------------------------------
// 09. AYARLAR (SETTINGS, PRIVACY & MCP ARCHITECTURE) VIEW
// ---------------------------------------------------------------------------

export const SettingsView: React.FC<{
  health: HealthResponse | null;
}> = ({ health }) => {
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
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-3">
          <div className="flex items-center gap-2 font-semibold text-sm text-[#1C1917]">
            <Server className="w-4 h-4 text-[#9A3412]" />
            <span>Sunucu Taraflı Gemini Sağlayıcısı</span>
          </div>
          <div className="font-mono tabular-nums text-[#44403C] space-y-1">
            <div>
              Durum:{' '}
              <strong className={health?.aiProvider.available ? 'text-[#137A3B]' : 'text-[#B45309]'}>
                {health?.aiProvider.available
                  ? 'AI Hazır (Server Key Mevcut)'
                  : 'AI Devre Dışı (Anahtar Tanımlı Değil)'}
              </strong>
            </div>
            <div>Model: {health?.aiProvider.configuredModel ?? 'gemini-4-argon'}</div>
            <div>Çalışma Modu: {health?.aiProvider.mode ?? 'server-side-opt-in'}</div>
          </div>
          <p className="text-[#57534E] leading-relaxed">
            {health?.aiProvider.notice ??
              'GEMINI_API_KEY yalnızca sunucu ortamında okunur; tarayıcıya asla gönderilmez ve uygulama açılışında otomatik model çağrısı yapılmaz.'}
          </p>
        </div>

        {/* Ephemeral Storage Card */}
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-3">
          <div className="flex items-center gap-2 font-semibold text-sm text-[#1C1917]">
            <HardDrive className="w-4 h-4 text-[#9A3412]" />
            <span>Yerel Kalıcı Saklama & Dağıtım Sınırı</span>
          </div>
          <div className="font-mono text-[#44403C] space-y-1">
            <div>
              Depolama Modu: <strong>{health?.storageMode ?? 'yerel-kalıcı'}</strong>
            </div>
            <div>
              Dağıtım Kapsamı: <strong>Özel Tek Kullanıcılı Geliştirme (Kimlik Doğrulama Yok)</strong>
            </div>
          </div>
          <p className="text-[#57534E] leading-relaxed">
            Projeler, özgün kaynak baytları ve üretim çıktıları bu bilgisayarda SHA-256 doğrulamasıyla kalıcı tutulur. Depolama yerel kullanıcı hesabı kapsamındadır ve şifrelenmiş değildir; uygulama yalnızca loopback üzerinde çalışır.
          </p>
        </div>

        {/* MCP v2 & External Control Agents */}
        <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-3">
          <div className="flex items-center gap-2 font-semibold text-sm text-[#1C1917]">
            <FileCode2 className="w-4 h-4 text-[#9A3412]" />
            <span>Harici Ajan & MCP v2 Köprüsü (Faz E)</span>
          </div>
          <div className="font-mono text-[#B45309] font-semibold">
            Durum: Sözleşme Hazır · Sunucu Faz E&apos;de Etkinleşecek
          </div>
          <p className="text-[#57534E] leading-relaxed">
            Codex, Claude Code ve Antigravity ajanları Faz E&apos;de <code className="font-mono">@modelcontextprotocol/server</code> (v2) üzerinden web arayüzünün kullandığı aynı servisleri (<code className="font-mono">inspectIdmlBuffer</code>, <code className="font-mono">parseDocxBuffer</code>, <code className="font-mono">validateIssuePlanProposal</code>) çağıracaktır.
          </p>
        </div>
      </div>
    </div>
  );
};
