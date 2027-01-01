import React from 'react';
import type { VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import type { WorkspaceSnapshot } from '../lib/api.ts';

export interface ActiveIssuePlanBarProps {
  snapshot: WorkspaceSnapshot;
  activeIssuePlan: VersionedIssuePlan;
  disabled: boolean;
  hasUnsavedIssuePlanChanges: boolean;
  onSelectIssuePlan: (planId: string) => void;
}

function findFileNameBySha(snapshot: WorkspaceSnapshot, sha256: string, fallback: string): string {
  return snapshot.files.find((f) => f.sha256 === sha256)?.sanitizedName ?? fallback;
}

function PublicationTemplateSummary({
  snapshot,
  activeIssuePlan,
}: {
  snapshot: WorkspaceSnapshot;
  activeIssuePlan: VersionedIssuePlan;
}) {
  const template = activeIssuePlan.publicationTemplate;
  if (!template) return null;

  const templateFile = snapshot.files.find(
    (f) => f.fileId === template.layoutFileId && f.sha256 === template.layoutSha256
  );
  const designChanged = snapshot.designDna?.stateVersion !== template.designVersion;

  return (
    <div className="w-full">
      <p>
        Seçilen şablon · <bdi>{templateFile?.sanitizedName ?? 'Kaynak bulunamadı'}</bdi>
        {' · '}
        {template.referenceHashes.length} referans sayı
      </p>
      {designChanged && (
        <p>Yayın profili değişmiş veya erişilemiyor. Bu taslak ilk seçimdeki şablonu koruyor.</p>
      )}
    </div>
  );
}

function DerivedPlanOriginDetails({
  snapshot,
  activeIssuePlan,
  disabled,
  onSelectIssuePlan,
}: {
  snapshot: WorkspaceSnapshot;
  activeIssuePlan: VersionedIssuePlan;
  disabled: boolean;
  onSelectIssuePlan: (planId: string) => void;
}) {
  const derivedFrom = activeIssuePlan.derivedFrom;
  if (!derivedFrom) return null;

  const parentPlans = snapshot.issuePlans.filter(
    (parent) =>
      parent.planId === derivedFrom.planId &&
      parent.projectId === activeIssuePlan.projectId &&
      parent.planId !== activeIssuePlan.planId
  );

  return (
    <details className="w-full">
      <summary className="cursor-pointer">Taslağın kaynağı ve değişen yazılar</summary>
      {parentPlans.map((parent) => (
        <div key={parent.planId} className="space-y-1 py-2">
          <p>
            <bdi>{parent.issueTitle}</bdi> · Kaynak sürüm {derivedFrom.version}
          </p>
          {parent.version !== derivedFrom.version && (
            <p>Kaynak plan daha sonra değişti. Güncel sürüm {parent.version}.</p>
          )}
          <button
            type="button"
            disabled={disabled}
            className="underline"
            onClick={() => onSelectIssuePlan(parent.planId)}
          >
            Kaynak planın güncel sürümüne dön
          </button>
        </div>
      ))}
      {derivedFrom.purpose === 'profile-template' && <p>Yayın şablonundan oluşturulan taslak</p>}
      {derivedFrom.purpose === 'continuation' && <p>Devam sayfası taslağı</p>}
      {derivedFrom.changes.map((change) => (
        <p key={change.position}>
          {change.position}. yazı · <bdi>{findFileNameBySha(snapshot, change.originalSha256, 'Kaynak bulunamadı')}</bdi>
          {' → '}
          <bdi>{findFileNameBySha(snapshot, change.replacementSha256, 'Yeni dosya bulunamadı')}</bdi>
        </p>
      ))}
    </details>
  );
}

export const ActiveIssuePlanBar: React.FC<ActiveIssuePlanBarProps> = ({
  snapshot,
  activeIssuePlan,
  disabled,
  hasUnsavedIssuePlanChanges,
  onSelectIssuePlan,
}) => {
  return (
    <section className="flex flex-wrap items-center gap-3 rounded border bg-white px-4 py-3 text-sm">
      <label className="flex flex-wrap items-center gap-2 font-semibold">
        Çalışılan sayı
        <select
          id="fw-active-issue"
          className="max-w-full rounded border px-2 py-1 font-normal"
          value={activeIssuePlan.planId}
          disabled={disabled}
          onChange={(event) => onSelectIssuePlan(event.target.value)}
        >
          {snapshot.issuePlans.map((plan) => (
            <option key={plan.planId} value={plan.planId}>
              {plan.issueNumber} · {plan.issueTitle} · Sürüm {plan.version}
            </option>
          ))}
        </select>
      </label>
      <span>
        {activeIssuePlan.articles.length} yazı · {activeIssuePlan.targetPageBudget} sayfa hedefi
      </span>
      <PublicationTemplateSummary snapshot={snapshot} activeIssuePlan={activeIssuePlan} />
      <DerivedPlanOriginDetails
        snapshot={snapshot}
        activeIssuePlan={activeIssuePlan}
        disabled={disabled}
        onSelectIssuePlan={onSelectIssuePlan}
      />
      {hasUnsavedIssuePlanChanges && (
        <p>Sayı değiştirmeden önce planı kaydedin veya değişiklikleri geri alın.</p>
      )}
    </section>
  );
};
