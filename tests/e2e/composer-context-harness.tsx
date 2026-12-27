import React, { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { UploadedFileRecord } from '../../packages/contracts/src/common.ts';
import type { IssueCompositionRequest } from '../../packages/contracts/src/composition.ts';
import type { StructuredArticle } from '../../packages/contracts/src/docx.ts';
import type { IdmlStoryRecord, IdmlStyleRecord } from '../../packages/contracts/src/idml.ts';
import type { VersionedIssuePlan } from '../../packages/contracts/src/issue-plan.ts';
import { EditableIssueComposerPanel } from '../../src/components/EditableIssueComposerPanel.tsx';

interface HarnessContext {
  contextId: string;
  projectId: string;
  sourceIdmlFileId: string;
  alternateSourceIdmlFileId: string;
  planA: VersionedIssuePlan;
  planB: VersionedIssuePlan;
  idmlSources: UploadedFileRecord[];
  articles: StructuredArticle[];
  activeStories: IdmlStoryRecord[];
  styles: IdmlStyleRecord[];
}

interface HarnessInput {
  contexts: HarnessContext[];
}

interface HarnessApi {
  transition: (contextId: string, plan: 'A' | 'B', source?: 'primary' | 'alternate') => void;
  getEvents: () => Array<{
    kind: string;
    confirmed?: boolean;
    contextId?: string;
    paletteValue?: string;
    composeDisabled?: boolean;
  }>;
  clearEvents: () => void;
}

declare global {
  interface Window {
    __fwComposerHarnessInput: HarnessInput;
    __fwComposerHarness?: HarnessApi;
    __fwComposerDigestGate?: {
      holdNext: boolean;
      started?: () => void;
      release?: () => void;
    };
  }
}

const events: Array<{
  kind: string;
  confirmed?: boolean;
  contextId?: string;
  paletteValue?: string;
  composeDisabled?: boolean;
}> = [];

function ComposerHarness() {
  const [contextId, setContextId] = useState(window.__fwComposerHarnessInput.contexts[0]!.contextId);
  const [planChoice, setPlanChoice] = useState<'A' | 'B'>('A');
  const [sourceChoice, setSourceChoice] = useState<'primary' | 'alternate'>('primary');
  const [confirmed, setConfirmed] = useState(false);
  const context = window.__fwComposerHarnessInput.contexts.find((item) => item.contextId === contextId)!;
  const plan = planChoice === 'A' ? context.planA : context.planB;
  const sourceIdmlFileId = sourceChoice === 'primary'
    ? context.sourceIdmlFileId
    : context.alternateSourceIdmlFileId;

  useLayoutEffect(() => {
    const paletteValue = document.querySelector<HTMLSelectElement>('#issue-emphasis-direct-bold')?.value ?? '';
    const composeButton = [...document.querySelectorAll('button')]
      .find((button) => button.textContent?.includes('Tek sayı çıktısı oluştur'));
    events.push({
      kind: 'layout',
      contextId: `${contextId}:${planChoice}:${sourceChoice}`,
      confirmed,
      paletteValue,
      composeDisabled: composeButton?.disabled ?? true,
    });
  }, [contextId, planChoice, sourceChoice, confirmed]);

  useEffect(() => {
    window.__fwComposerHarness = {
      transition: (nextContextId, nextPlan, nextSource = 'primary') => {
        setContextId(nextContextId);
        setPlanChoice(nextPlan);
        setSourceChoice(nextSource);
      },
      getEvents: () => [...events],
      clearEvents: () => { events.length = 0; },
    };
  }, []);

  useEffect(() => {
    setConfirmed(false);
  }, [context.projectId, sourceIdmlFileId]);

  const handleConfirmationChange = useCallback((next: boolean) => {
    events.push({ kind: 'confirmation', confirmed: next, contextId });
    setConfirmed(next);
  }, [contextId]);

  return (
    <>
      <output data-testid="harness-context">{contextId}:{planChoice}:{sourceChoice}</output>
      <output data-testid="harness-confirmed">{String(confirmed)}</output>
      <EditableIssueComposerPanel
        projectId={context.projectId}
        plan={plan}
        idmlSources={context.idmlSources}
        sourceIdmlFileId={sourceIdmlFileId}
        onSourceIdmlFileIdChange={() => undefined}
        articles={context.articles}
        activeStories={context.activeStories}
        styles={context.styles}
        confirmed={confirmed}
        onConfirmationChange={handleConfirmationChange}
        onCompose={(payload: IssueCompositionRequest) => {
          events.push({ kind: 'compose', contextId });
          void payload;
        }}
      />
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode><ComposerHarness /></React.StrictMode>,
);
