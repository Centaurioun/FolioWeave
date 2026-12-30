import React from 'react';
import type { VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import {
  SYNTHETIC_FIXTURES,
  buildProductionSteps,
  type NavSectionId,
} from '../hooks/useFolioWeaveWorkbench.ts';
import type { WorkspaceSnapshot } from '../lib/api.ts';
import { FileUploadButton } from './FileUploadButton.tsx';
import { IssueNextAction } from './IssueNextAction.tsx';

export interface ControlCenterViewProps {
  snapshot: WorkspaceSnapshot;
  activeIssuePlan: VersionedIssuePlan | null;
  isBusy: boolean;
  hasStatusBanner: boolean;
  onNavigate: (target: NavSectionId) => void;
  onUploadFile: (file: File) => void | Promise<void>;
  onLoadFixture: (fixtureKey: string) => void | Promise<void>;
}

function ControlCenterSummaryStrip({
  snapshot,
  activeIssuePlan,
  onNavigate,
}: {
  snapshot: WorkspaceSnapshot;
  activeIssuePlan: VersionedIssuePlan | null;
  onNavigate: (target: NavSectionId) => void;
}) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
      <div className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md">
        <span className="text-xs text-[#625C56] block">İçe Aktarılan IDML Paketleri</span>
        <span className="text-2xl font-mono tabular-nums font-semibold text-[#1C1917] mt-1 block">
          {Object.keys(snapshot.idmlReports).length}
        </span>
        <button
          type="button"
          onClick={() => onNavigate('dergi-arsivi')}
          className="text-xs text-[#9A3412] hover:underline mt-2 inline-block"
        >
          IDML Yapısal Denetçisini Aç →
        </button>
      </div>

      <div className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md">
        <span className="text-xs text-[#625C56] block">Ayrıştırılan DOCX Yazmaları</span>
        <span className="text-2xl font-mono tabular-nums font-semibold text-[#1C1917] mt-1 block">
          {snapshot.articles.length}
        </span>
        <button
          type="button"
          onClick={() => onNavigate('icerik-kutuphanesi')}
          className="text-xs text-[#9A3412] hover:underline mt-2 inline-block"
        >
          İçerik Kütüphanesini İncele →
        </button>
      </div>

      <div className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md">
        <span className="text-xs text-[#625C56] block">Sayı Planı (v{activeIssuePlan?.version ?? 1})</span>
        <span className="text-2xl font-mono tabular-nums font-semibold text-[#1C1917] mt-1 block">
          {activeIssuePlan?.articles.length ?? 0} makale
        </span>
        <button
          type="button"
          onClick={() => onNavigate('sayi-planlayici')}
          className="text-xs text-[#9A3412] hover:underline mt-2 inline-block"
        >
          Sayı Planlayıcıya Git →
        </button>
      </div>

      <div className="p-4 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md">
        <span className="text-xs text-[#625C56] block">Mizanpaj & Prova Alanı</span>
        <span className="text-2xl font-mono tabular-nums font-semibold text-[#1C1917] mt-1 block">
          3 Sütun
        </span>
        <button
          type="button"
          onClick={() => onNavigate('mizanpaj-calisma-alani')}
          className="text-xs text-[#9A3412] hover:underline mt-2 inline-block"
        >
          Çalışma Alanını Başlat →
        </button>
      </div>
    </div>
  );
}

function SyntheticFixturesPanel({
  isBusy,
  onLoadFixture,
}: {
  isBusy: boolean;
  onLoadFixture: (fixtureKey: string) => void | Promise<void>;
}) {
  return (
    <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#E7E2D8] pb-3">
        <div>
          <h2 className="text-base font-semibold text-[#1C1917]">
            Sentetik Test Fikstürleri (Gerçek ZIP/XML Ayrıştırıcı ve Güvenlik Doğrulaması)
          </h2>
          <p className="text-xs text-[#57534E]">
            Aşağıdaki düğmeler gerçek ikili (binary) <code className="font-mono">.idml</code> ve <code className="font-mono">.docx</code> ZIP paketleri oluşturup sunucu ayrıştırıcısından geçirir:
          </p>
        </div>
        <span className="text-xs font-mono text-[#625C56] whitespace-nowrap">
          Bölüm 12 Kanıt Tabanlı Test Fikstürleri
        </span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
        {SYNTHETIC_FIXTURES.map((fx) => (
          <div
            key={fx.key}
            className="p-3.5 bg-white border border-[#E7E2D8] rounded flex flex-col justify-between gap-3 text-xs"
          >
            <div>
              <div className="font-mono font-semibold text-[#1C1917]">{fx.label}</div>
              <p className="text-[#57534E] mt-1">{fx.desc}</p>
            </div>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void onLoadFixture(fx.key)}
              className="self-start px-3 py-1.5 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded transition-colors whitespace-nowrap"
            >
              Fikstürü Ayrıştır ve Test Et
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

function SourceFilesTable({ snapshot }: { snapshot: WorkspaceSnapshot }) {
  return (
    <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md overflow-hidden">
      <div className="px-4 py-3 bg-[#F3EFE6] border-b border-[#E7E2D8] flex items-center justify-between">
        <span className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
          Projedeki Kaynak Dosyalar ve SHA-256 Kayıtları ({snapshot.files.length})
        </span>
        <span className="text-xs font-mono text-[#625C56]">Değiştirilemez Özgün Kopyalar</span>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse text-xs bg-white">
          <thead>
            <tr className="border-b border-[#E7E2D8] text-[#57534E] bg-[#FBF9F5]">
              <th className="py-2.5 px-3 font-semibold">Dosya Adı</th>
              <th className="py-2.5 px-3 font-semibold">Tür</th>
              <th className="py-2.5 px-3 font-semibold">Durum</th>
              <th className="py-2.5 px-3 font-semibold">Prova Sınıfı</th>
              <th className="py-2.5 px-3 font-semibold text-right">Boyut / SHA-256</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#E7E2D8]">
            {snapshot.files.map((f) => (
              <tr key={f.fileId} className="hover:bg-[#FBF9F5]">
                <td className="py-2.5 px-3 font-semibold text-[#1C1917]">
                  {f.originalName}
                  {f.isSampleData && (
                    <span className="ml-2 font-mono text-[11px] text-[#9A3412]">
                      [ÖRNEK VERİ]
                    </span>
                  )}
                </td>
                <td className="py-2.5 px-3 font-mono uppercase text-[#57534E]">{f.kind}</td>
                <td className="py-2.5 px-3 text-[#44403C]">
                  <strong>{f.status}</strong> — {f.statusMessage}
                </td>
                <td className="py-2.5 px-3 font-mono text-[#57534E]">{f.proofKind}</td>
                <td className="py-2.5 px-3 font-mono tabular-nums text-right text-[#57534E] whitespace-nowrap">
                  {(f.sizeBytes / 1024).toFixed(1)} KB · {f.sha256.slice(0, 10)}…
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export const ControlCenterView: React.FC<ControlCenterViewProps> = ({
  snapshot,
  activeIssuePlan,
  isBusy,
  hasStatusBanner,
  onNavigate,
  onUploadFile,
  onLoadFixture,
}) => {
  return (
    <div className="space-y-8">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-6 pb-6 border-b border-[#E7E2D8]">
        <div>
          <p className="text-xs uppercase tracking-widest text-[#625C56] mb-1">
            01. Editoryal Üretim Kontrol Merkezi
          </p>
          <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
            {snapshot.project.name}
          </h1>
          <p className="text-sm text-[#57534E] mt-1 max-w-2xl">
            Tasarımcıyı değiştirmeye çalışmak yerine tekrarlayan dizgi yükünü azaltan, kaynak metin ve SHA-256 bütünlüğünü koruyan mizanpaj hazırlık tezgâhı.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <FileUploadButton
            label="Gerçek Dosya Yükle (.idml, .docx, .pdf)"
            accept=".idml,.docx,.pdf,.png,.jpg,.indd,.zip"
            disabled={isBusy}
            statusId={hasStatusBanner ? 'global-status-banner' : undefined}
            onSelectFile={onUploadFile}
          />
        </div>
      </div>

      <IssueNextAction snapshot={snapshot} plan={activeIssuePlan} navigate={onNavigate} />

      <section aria-label="Sayı üretim akışı" className="grid grid-cols-2 xl:grid-cols-4 gap-3">
        {buildProductionSteps(snapshot, activeIssuePlan).map((step) => (
          <button
            key={step.label}
            type="button"
            onClick={() => onNavigate(step.section)}
            className="p-3 text-left bg-[#FBF9F5] border border-[#E7E2D8] hover:border-[#9A3412] rounded-md transition-colors"
          >
            <span className={`block text-xs font-semibold ${step.ready ? 'text-[#166534]' : 'text-[#9A3412]'}`}>
              {step.label}
            </span>
            <span className="block mt-1 text-[11px] text-[#57534E]">{step.detail}</span>
          </button>
        ))}
      </section>

      <ControlCenterSummaryStrip
        snapshot={snapshot}
        activeIssuePlan={activeIssuePlan}
        onNavigate={onNavigate}
      />

      <SyntheticFixturesPanel isBusy={isBusy} onLoadFixture={onLoadFixture} />

      <SourceFilesTable snapshot={snapshot} />
    </div>
  );
};
