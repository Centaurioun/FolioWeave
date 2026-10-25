import React, { useState } from 'react';
import type { IdmlInspectionReport } from '../../packages/contracts/src/index.ts';

type Layers = { text: boolean; image: boolean; identity: boolean; raw: boolean; resolved: boolean; ambiguous: boolean; pages: boolean; findings: boolean; master: boolean };
const defaults: Layers = { text: true, image: true, identity: true, raw: true, resolved: true, ambiguous: true, pages: true, findings: true, master: true };

export function StructuralGeometryInspector({ report, spreadId, selectedFrameId, onSelectFrame }: { report: IdmlInspectionReport; spreadId: string; selectedFrameId?: string | null; onSelectFrame?: (frameId: string, storyId?: string | null) => void }) {
  const [layers, setLayers] = useState(defaults);
  const frames = [...report.textFrames.filter((f) => f.spreadId === spreadId).map((f) => ({ frame: f, kind: 'Text' as const })), ...report.imageFrames.filter((f) => f.spreadId === spreadId).map((f) => ({ frame: f, kind: 'Image' as const }))];
  const toggle = (key: keyof Layers) => setLayers((current) => ({ ...current, [key]: !current[key] }));
  const layerNames: Array<[keyof Layers, string]> = [['text', 'Text frames'], ['image', 'Image frames'], ['identity', 'Identity'], ['raw', 'Raw bounds'], ['resolved', 'Resolved bounds'], ['ambiguous', 'Ambiguous geometry'], ['pages', 'Page candidates'], ['findings', 'Findings'], ['master', 'Master objects']];
  return <section className="mt-3 rounded border border-[#D6CEBE] bg-[#FBF9F5] p-3" aria-label="Geometry inspector">
    <h3 className="font-semibold text-sm">Geometri katmanları ve nesne denetçisi</h3>
    <div className="my-2 flex flex-wrap gap-2">{layerNames.map(([key, name]) => <button key={key} type="button" aria-pressed={layers[key]} onClick={() => toggle(key)} className="rounded border px-2 py-1 text-xs">{name}: {layers[key] ? 'Açık' : 'Kapalı'}</button>)}</div>
    <ul className="space-y-2">{frames.filter(({ kind, frame }) => (kind === 'Text' ? layers.text : layers.image) && (frame.spreadType !== 'master-spread' || layers.master)).map(({ frame, kind }) => {
      const story = kind === 'Text' ? report.stories.find((item) => item.storyId === frame.parentStoryId) : undefined;
      const findings = layers.findings ? report.findings.filter((finding) => finding.targetId === frame.frameId) : [];
      const geometry = frame.geometry;
      return <li key={`${kind}:${frame.frameId}`}><button type="button" className="w-full rounded border p-2 text-left text-xs" aria-pressed={selectedFrameId === frame.frameId} onClick={() => onSelectFrame?.(frame.frameId, kind === 'Text' ? frame.parentStoryId : null)}>
        {layers.identity && <strong>{kind} · {frame.frameId}</strong>}
        <div>Spread: {frame.spreadId} · Page: {'pageId' in frame ? frame.pageId ?? 'eşleşmedi' : frame.pageName ?? 'eşleşmedi'}</div>
        <div>Geometri: {geometry?.geometryResolution ?? 'unsupported'} · Koordinat: {geometry?.coordinateFrame ?? 'bilinmiyor'} · Güven: {frame.resolutionConfidence}</div>
        {layers.raw && <div>Raw bounds: {frame.rawBounds ? JSON.stringify(frame.rawBounds) : 'yok'}</div>}
        {layers.resolved && <div>Resolved bounds: {frame.worldBounds && geometry?.geometryResolution === 'resolved' ? JSON.stringify(frame.worldBounds) : 'çözülmüş bounds yok'}</div>}
        {layers.ambiguous && geometry?.geometryResolution === 'ambiguous' && <div>Belirsiz: {geometry.pageAssignment?.reason ?? 'neden belirtilmedi'}</div>}
        {layers.pages && <div>Sayfa adayları: {geometry?.pageAssignment?.candidatePageIds.join(', ') || 'yok'} ({geometry?.pageAssignment?.status ?? 'unsupported'})</div>}
        {story && <div>Story {story.storyId}: {story.storyContext === 'orphan' ? 'Yetim' : story.storyContext === 'master-spread-only' ? 'MasterSpread' : story.storyContext === 'hidden-only' ? 'Gizli' : story.storyContext} · {story.editSafety === 'unsupported-read-only' ? 'Salt okunur' : story.editSafety}</div>}
        {!story && kind === 'Text' && <div>Story ilişkilendirilmedi · Salt okunur</div>}
        {findings.map((finding) => <div key={finding.findingId}>Bulgu: {finding.severity} · {finding.code} · {finding.filePath ?? ''}</div>)}
      </button></li>;
    })}</ul>
    {frames.length === 0 && <p className="text-xs">Bu formada nesne bulunamadı.</p>}
  </section>;
}
