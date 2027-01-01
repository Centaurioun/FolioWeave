import React from 'react';
import {
  CompositionProfileRef,
  IdmlInspectionReport,
  IssueCompositionRecord,
  IssueCompositionRequest,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { EditableIssueComposerPanel, type OverflowComposerHandoff } from './EditableIssueComposerPanel.tsx';

export type CompletedIssueCompositionRecord = IssueCompositionRecord & {
  lifecycleStatus: 'completed';
  derivativeArtifactId: string;
  qcArtifactId: string;
  idmlSourceFileId: string;
  articles: Array<{ articleId: string }>;
};

export function isCompletedIssueCompositionRecord(
  record: IssueCompositionRecord,
): record is CompletedIssueCompositionRecord {
  if (!('lifecycleStatus' in record) || record.lifecycleStatus !== 'completed') {
    return false;
  }
  if (!('idmlSourceFileId' in record)) {
    return false;
  }
  if (typeof record.derivativeArtifactId !== 'string' || typeof record.qcArtifactId !== 'string') {
    return false;
  }
  return Array.isArray(record.articles);
}

interface LayoutWorkspaceComposerSectionProps {
  sectionRef: React.RefObject<HTMLElement | null>;
  projectId: string;
  plan: VersionedIssuePlan;
  activeReport: IdmlInspectionReport;
  idmlSources: UploadedFileRecord[];
  sourceIdmlFileId: string;
  onSourceIdmlFileIdChange: (fileId: string) => void;
  articles: StructuredArticle[];
  issueCompositions: IssueCompositionRecord[];
  composedRecord: { projectId: string; record: IssueCompositionRecord } | null;
  selectedCompositionId: string;
  onSelectCompositionId: (compositionId: string) => void;
  composerConfirmed: boolean;
  onConfirmationChange: (confirmed: boolean) => void;
  onCompose: (request: IssueCompositionRequest) => Promise<void>;
  onBindCompositionProfile?: (
    planId: string,
    expectedVersion: number,
    profileRef: CompositionProfileRef | null,
  ) => Promise<VersionedIssuePlan | void>;
  overflowHandoff: OverflowComposerHandoff | null;
  composerStatus: 'idle' | 'loading' | 'success' | 'error' | 'refused';
  composerMessage: string;
  disabled: boolean;
}

function selectActiveComposedRecord(
  composedRecord: { projectId: string; record: IssueCompositionRecord } | null,
  projectId: string,
  plan: VersionedIssuePlan,
): IssueCompositionRecord | null {
  if (!composedRecord || composedRecord.projectId !== projectId) {
    return null;
  }
  if (composedRecord.record.planId !== plan.planId || composedRecord.record.planVersion !== plan.version) {
    return null;
  }
  return composedRecord.record;
}

function buildDownloadUrl(artifactId: string | undefined): string | null {
  if (!artifactId) {
    return null;
  }
  return `/api/artifacts/${encodeURIComponent(artifactId)}/download`;
}

function buildStatusMessage(
  composerMessage: string,
  composerStatus: 'idle' | 'loading' | 'success' | 'error' | 'refused',
  shownComposition: IssueCompositionRecord | undefined,
): string | undefined {
  if (composerMessage) {
    return composerMessage;
  }
  if (composerStatus !== 'idle' || !shownComposition) {
    return undefined;
  }
  const articleCount = Array.isArray(shownComposition.articles) ? shownComposition.articles.length : 1;
  return `Önceki tamamlanmış kayıt: ${shownComposition.compositionId} · ${articleCount} makale`;
}

export const LayoutWorkspaceComposerSection: React.FC<LayoutWorkspaceComposerSectionProps> = (props) => {
  const completedCompositions = [...props.issueCompositions]
    .filter(isCompletedIssueCompositionRecord)
    .filter((record) => record.idmlSourceFileId === props.activeReport.fileId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const selectedPersisted = completedCompositions.find(
    (record) => record.compositionId === props.selectedCompositionId,
  );
  const activeComposed = selectActiveComposedRecord(props.composedRecord, props.projectId, props.plan);
  const shownComposition = activeComposed ?? selectedPersisted ?? completedCompositions[0];
  const resolvedStatus = props.composerStatus === 'idle' && shownComposition ? 'success' : props.composerStatus;
  const statusMessage = buildStatusMessage(props.composerMessage, props.composerStatus, shownComposition);
  const structuralDownloadUrl = buildDownloadUrl(shownComposition ? shownComposition.derivativeArtifactId : undefined);
  const qcDownloadUrl = buildDownloadUrl(shownComposition ? shownComposition.qcArtifactId : undefined);

  return (
    <section
      ref={props.sectionRef}
      className="rounded-md border border-[#E7E2D8] bg-white p-4"
      aria-label="Düzenlenebilir sayı oluşturucu"
    >
      {completedCompositions.length > 0 && (
        <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center">
          <label htmlFor="reopen-composition" className="text-xs font-semibold text-[#57534E]">
            Tamamlanmış yapısal sayıyı yeniden aç
          </label>
          <select
            id="reopen-composition"
            className="w-full min-w-0 max-w-full rounded border border-[#D6CEBE] bg-white px-2.5 py-2 text-sm text-[#1C1917] focus:outline-none focus:ring-2 focus:ring-[#9A3412]"
            value={props.selectedCompositionId || completedCompositions[0]!.compositionId}
            onChange={(event) => props.onSelectCompositionId(event.target.value)}
          >
            {completedCompositions.map((record) => (
              <option key={record.compositionId} value={record.compositionId}>
                {record.compositionId} · {record.articles.length} makale ·{' '}
                {new Date(record.createdAt).toLocaleString('tr-TR')}
              </option>
            ))}
          </select>
        </div>
      )}
      <EditableIssueComposerPanel
        projectId={props.projectId}
        plan={props.plan}
        idmlSources={props.idmlSources}
        sourceIdmlFileId={props.sourceIdmlFileId}
        onSourceIdmlFileIdChange={props.onSourceIdmlFileIdChange}
        articles={props.articles}
        activeStories={props.activeReport.stories}
        textFrames={props.activeReport.textFrames}
        styles={props.activeReport.styles}
        confirmed={props.composerConfirmed}
        onConfirmationChange={props.onConfirmationChange}
        onCompose={props.onCompose}
        onBindCompositionProfile={props.onBindCompositionProfile}
        overflowHandoff={props.overflowHandoff}
        status={resolvedStatus}
        statusMessage={statusMessage}
        structuralDownloadUrl={structuralDownloadUrl}
        qcDownloadUrl={qcDownloadUrl}
        disabled={props.disabled}
      />
    </section>
  );
};
