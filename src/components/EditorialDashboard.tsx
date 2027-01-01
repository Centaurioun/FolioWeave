import React from 'react';
import type { WorkspaceSnapshot } from '../lib/api.ts';
import { SYNTHETIC_FIXTURES, type NavSectionId } from '../hooks/r27/workbenchMetadata.ts';
import { FileUploadButton } from './FileUploadButton.tsx';
import { IssueNextAction } from './IssueNextAction.tsx';
import { SourceFileDiagnostics } from './SourceFileDiagnostics.tsx';

type DashboardProps = {
  snapshot: WorkspaceSnapshot;
  activeIssuePlan: WorkspaceSnapshot['issuePlans'][number] | null;
  statusBanner: boolean;
  isBusy: boolean;
  canDraft: boolean;
  handleUploadFile: (file: File) => Promise<void>;
  handleLoadFixture: (key: string) => Promise<void>;
  followGuide: (section: NavSectionId) => void;
  totalFilesCount?: number;
  hasMoreFiles?: boolean;
  isLoadingMoreFiles?: boolean;
  onLoadMoreFiles?: () => void | Promise<void>;
};

export function EditorialDashboard({
  snapshot,
  activeIssuePlan,
  statusBanner,
  isBusy,
  canDraft,
  handleUploadFile,
  handleLoadFixture,
  followGuide,
  totalFilesCount,
  hasMoreFiles,
  isLoadingMoreFiles,
  onLoadMoreFiles,
}: DashboardProps) {
  return (
    <div className="space-y-8">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-6 pb-6 border-b border-[#E7E2D8]">
        <div>
          <p className="text-xs uppercase tracking-widest text-[#625C56] mb-1">
            01. Sayı hazırlığı
          </p>
          <h1 className="text-2xl lg:text-3xl font-serif-editorial font-semibold text-[#1C1917] text-balance">
            {snapshot.project.name}
          </h1>
          <p className="text-sm text-[#57534E] mt-1 max-w-2xl">
            {activeIssuePlan?.articles.length
              ? <><bdi>{activeIssuePlan.issueTitle}</bdi> · {activeIssuePlan.articles.length} yazı · Hedef {activeIssuePlan.targetPageBudget} sayfa</>
              : 'Kaynaklarınız korunur. Dizgi için ayrı bir kopya hazırlanır.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <FileUploadButton
            label="Gerçek Dosya Yükle (.idml, .docx, .pdf)"
            accept=".idml,.docx,.pdf,.png,.jpg,.jpeg,.tif,.tiff,.psd,.ai,.eps,.indd,.zip"
            disabled={isBusy}
            statusId={statusBanner ? 'global-status-banner' : undefined}
            onSelectFile={handleUploadFile}
          />
        </div>
      </div>

      <IssueNextAction snapshot={snapshot} plan={activeIssuePlan} navigate={followGuide}
        canDraft={canDraft} />

      <SourceFileDiagnostics
        key={snapshot.project.projectId}
        files={snapshot.files}
        totalCount={totalFilesCount}
        hasMore={hasMoreFiles}
        isLoadingMore={isLoadingMoreFiles}
        onLoadMore={onLoadMoreFiles}
      />

      {/* Interactive Synthetic Fixture Runner for Instant Verification */}
      <div className="p-5 bg-[#FBF9F5] border border-[#E7E2D8] rounded-md space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#E7E2D8] pb-3">
          <div>
            <h2 className="text-base font-semibold text-[#1C1917]">
              Örnek dosyalarla deneme
            </h2>
            <p className="text-xs text-[#57534E]">
              Bu dosyalar test içindir. Sayınızın yazı ve referans seçiminde kullanılmaz.
            </p>
          </div>
          <span className="text-xs font-mono text-[#625C56] whitespace-nowrap">
            Sentetik örnekler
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
                <details className="text-[#57534E] mt-1"><summary className="cursor-pointer">Test ayrıntısı</summary>{fx.desc}</details>
              </div>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleLoadFixture(fx.key)}
                className="self-start px-3 py-1.5 text-xs font-medium text-[#1C1917] bg-[#EBE6DF] hover:bg-[#DFD9CE] rounded transition-colors whitespace-nowrap"
              >
                Fikstürü Ayrıştır ve Test Et
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
