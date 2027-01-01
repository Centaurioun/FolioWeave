import React from 'react';
import type { VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import type { WorkspaceSnapshot } from '../lib/api.ts';
import { nextEditorialAction, type Destination } from '../hooks/r27/editorialGuide.ts';
import { buildProductionSteps, type NavSectionId } from '../hooks/r27/workbenchMetadata.ts';

function openDestination(section: Destination, navigate: (section: NavSectionId) => void) {
  if (section === 'choose-issue') return document.getElementById('fw-active-issue')?.focus();
  if (section !== 'issue-builder') return navigate(section);
  const builder = document.getElementById('fw-issue-builder');
  if (!(builder instanceof HTMLDetailsElement)) return;
  builder.open = true;
  (builder.querySelector<HTMLElement>('input:enabled') ?? builder.querySelector('summary'))?.focus();
}

export function IssueNextAction({ snapshot, plan, navigate, canDraft = false }: {
  snapshot: WorkspaceSnapshot; plan: VersionedIssuePlan | null; navigate: (section: NavSectionId) => void; canDraft?: boolean;
}) {
  const action = nextEditorialAction(snapshot, plan, canDraft);
  const [sources, references, planning, output] = buildProductionSteps(snapshot, plan);
  const stages = [sources, references, planning,
    { label: 'Dizgi', detail: 'Yerleşimi incele', section: 'mizanpaj-calisma-alani' },
    { label: 'Sorunlar', detail: 'Kalite kontrolü', section: 'kalite-kontrol' },
    output] as const;
  const go = (section: Destination) => openDestination(section, navigate);
  return <div className="space-y-3">
    {action && <section aria-label="Sonraki adım" className="rounded-md border border-[#D6CEC1] bg-[#FBF9F5] p-4 space-y-2">
      <h2 className="font-serif-editorial text-lg font-semibold">{action.title}</h2>
      <p className="text-sm text-[#57534E]">{action.message}</p>
      <div className="flex flex-wrap items-center gap-4 text-sm">
        <button type="button" className="rounded bg-stone-900 px-3 py-2 text-white"
          onClick={() => go(action.section)}>{action.label}</button>
        {action.section === 'issue-builder' && references.ready &&
          <button type="button" className="underline" onClick={() => go('tasarim-dnasi')}>Referansları incele</button>}
      </div>
    </section>}
    <section aria-label="Sayı üretim akışı" className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-2">
      {stages.map((stage, index) => <button key={stage.label} type="button"
        onClick={() => go(stage === planning && action?.section === 'issue-builder' ? 'issue-builder' : stage.section)}
        className="p-3 text-left bg-[#FBF9F5] border border-[#E7E2D8] hover:border-[#9A3412] rounded-md">
        <span className="block text-xs font-semibold text-[#9A3412]">{index + 1} · {stage.label}</span>
        <span className="block mt-1 text-[11px] text-[#57534E]">{stage.detail}</span>
      </button>)}
    </section>
  </div>;
}
