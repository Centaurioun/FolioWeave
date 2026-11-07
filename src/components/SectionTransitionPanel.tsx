import React, { useEffect, useMemo, useRef, useState } from 'react';
import { SectionTransitionOperation, VersionedIssuePlan } from '../../packages/contracts/src/index.ts';
import { canonicalTransitionDigest } from '../../packages/issue-planner/src/index.ts';
import { api } from '../lib/api.ts';

export function SectionTransitionPanel(props: {
  projectId: string; plan: VersionedIssuePlan; hasUnsavedChanges: boolean; onApplied: (plan: VersionedIssuePlan) => Promise<void> | void;
}) {
  const { projectId, plan, hasUnsavedChanges, onApplied } = props;
  const sections = plan.sectionConstraints ?? [];
  const [kind, setKind] = useState<SectionTransitionOperation['type']>('move-article');
  const [source, setSource] = useState(sections[0]?.sectionId ?? '');
  const [destination, setDestination] = useState(sections[1]?.sectionId ?? sections[0]?.sectionId ?? '');
  const [articleId, setArticleId] = useState('');
  const [retireEmptySource, setRetireEmptySource] = useState(false);
  const [selectedSectionIds, setSelectedSectionIds] = useState<string[]>([]);
  const [allocation, setAllocation] = useState<string[]>([]);
  const [newLabel, setNewLabel] = useState('Yeni bölüm');
  const [newId, setNewId] = useState(() => `section-${crypto.randomUUID()}`);
  const [unlock, setUnlock] = useState(false);
  const [constraintReviewed, setConstraintReviewed] = useState(false);
  const [preview, setPreview] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const epoch = useRef(0);
  const sourceDigest = useMemo(() => canonicalTransitionDigest(plan), [plan]);
  const sourceArticles = plan.articles.filter((item) => item.sectionId === source);

  useEffect(() => {
    const ids = sections.map((section) => section.sectionId);
    if (!ids.includes(source)) setSource(ids[0] ?? '');
    if (!ids.includes(destination) || destination === source) setDestination(ids.find((id) => id !== source) ?? '');
    setSelectedSectionIds([]); setAllocation([]); setArticleId(''); setNewId(`section-${crypto.randomUUID()}`);
  }, [plan.planId, plan.version]);

  useEffect(() => { epoch.current += 1; setPreview(null); setError(null); setConstraintReviewed(false); }, [kind, source, destination, articleId, selectedSectionIds, allocation, newLabel, newId, unlock, retireEmptySource, plan.planId, plan.version, sourceDigest]);

  const buildOperation = (): SectionTransitionOperation => {
    const unlockIds = (ids: string[]) => unlock ? [...new Set(ids.filter(Boolean))] : [];
    if (kind === 'move-article') return { type: kind, articleId, sourceSectionId: source, destinationSectionId: destination, retireEmptySource, unlockSectionIds: unlockIds([source, destination]) };
    if (kind === 'split-section') {
      const selected = new Set(allocation); const all = sourceArticles.map((item) => item.articleId);
      const original = sections.find((section) => section.sectionId === source)!;
      return { type: kind, sourceSectionId: source, survivingArticleIds: all.filter((id) => !selected.has(id)), newArticleIds: all.filter((id) => selected.has(id)), survivingConstraint: original, newSection: { sectionId: newId, sectionLabel: newLabel, orderIndex: Math.max(...sections.map((section) => section.orderIndex ?? 0)) + 1, locked: false, startPageParity: 'any' }, constraintDistributionReviewed: true, unlockSectionIds: unlockIds([source]) };
    }
    if (kind === 'merge-sections') {
      const survivorId = source; const survivor = sections.find((section) => section.sectionId === survivorId)!;
      return { type: kind, sectionIds: [...new Set([survivorId, ...selectedSectionIds])], survivingSectionId: survivorId, resultConstraint: survivor, constraintResolutionReviewed: true, unlockSectionIds: unlockIds([survivorId, ...selectedSectionIds]) };
    }
    const moved = plan.articles.filter((item) => item.sectionId === source).map((item) => ({ articleId: item.articleId, destinationSectionId: destination }));
    return { type: kind, sectionId: source, reassignments: moved, unlockSectionIds: unlockIds([source, ...moved.map((entry) => entry.destinationSectionId)]) };
  };

  const previewTransition = async () => {
    if (hasUnsavedChanges) { setError('Önce olağan plan taslağını kaydedin veya geçişi iptal edin.'); return; }
    setBusy(true); setError(null); const requestEpoch = ++epoch.current;
    try {
      const result = await api.previewSectionTransition(projectId, plan.planId, { expectedVersion: plan.version, expectedDigest: sourceDigest, operation: buildOperation() });
      if (requestEpoch === epoch.current) setPreview({ ...result, operation: buildOperation(), planId: plan.planId, version: plan.version, sourceDigest });
    } catch (e) { if (requestEpoch === epoch.current) setError((e as Error).message); }
    finally { if (requestEpoch === epoch.current) setBusy(false); }
  };

  const apply = async () => {
    if (!preview || hasUnsavedChanges || preview.planId !== plan.planId || preview.version !== plan.version || preview.sourceDigest !== sourceDigest || canonicalTransitionDigest(preview.operation) !== canonicalTransitionDigest(buildOperation())) return;
    setBusy(true); setError(null);
    try {
      const result = await api.applySectionTransition(projectId, plan.planId, { expectedVersion: plan.version, expectedDigest: sourceDigest, operation: preview.operation, transitionId: crypto.randomUUID(), reviewedPreviewDigest: preview.previewDigest, explicitEditorialConfirmation: true });
      setPreview(null); await onApplied(result.plan);
    } catch (e) { setError((e as Error).message); setPreview(null); }
    finally { setBusy(false); }
  };

  if (!sections.length) return <section className="mt-6 rounded-lg border border-stone-200 bg-white p-4" aria-labelledby="section-transition-title"><h3 id="section-transition-title" className="font-semibold">Bölüm geçişleri</h3><p className="mt-2 text-sm text-stone-600">Bu planın kalıcı bölüm kimlikleri yok. Eski planlar geçişlerden önce açık bir kimlik başlatma işlemine ihtiyaç duyar.</p></section>;
  return <section className="mt-6 rounded-lg border border-stone-200 bg-white p-4" aria-labelledby="section-transition-title">
    <h3 id="section-transition-title" className="font-semibold">İncelenmiş bölüm geçişi</h3>
    <p className="mt-1 text-sm text-stone-600">Önizleme yalnızca düzenleme planını etkiler; InDesign belgesini değiştirmez ve yerel baskı onayı vermez.</p>
    <div className="mt-4 grid gap-3 sm:grid-cols-2">
      <label className="text-sm">İşlem<select className="mt-1 block w-full rounded border p-2" value={kind} onChange={(event) => setKind(event.target.value as typeof kind)}><option value="move-article">Makaleyi başka bölüme taşı</option><option value="split-section">Bölümü böl</option><option value="merge-sections">Bölümleri birleştir</option><option value="retire-section">Bölümü kaldır</option></select></label>
      <label className="text-sm">Kaynak / kalacak bölüm<select className="mt-1 block w-full rounded border p-2" value={source} onChange={(event) => setSource(event.target.value)}>{sections.map((section) => <option key={section.sectionId} value={section.sectionId}>{section.sectionLabel} · {section.sectionId}</option>)}</select></label>
      {(kind === 'move-article' || (kind === 'retire-section' && sourceArticles.length > 0)) && <label className="text-sm">Hedef bölüm<select className="mt-1 block w-full rounded border p-2" value={destination} onChange={(event) => setDestination(event.target.value)}>{sections.filter((section) => section.sectionId !== source).map((section) => <option key={section.sectionId} value={section.sectionId}>{section.sectionLabel} · {section.sectionId}</option>)}</select></label>}
      {kind === 'move-article' && <label className="text-sm">Makale<select className="mt-1 block w-full rounded border p-2" value={articleId} onChange={(event) => setArticleId(event.target.value)}>{sourceArticles.map((item) => <option key={item.articleId} value={item.articleId}>{item.articleId}</option>)}</select></label>}
      {kind === 'move-article' && sourceArticles.length === 1 && <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" checked={retireEmptySource} onChange={(event) => setRetireEmptySource(event.target.checked)} />Son makale taşınırken boşalan kaynak bölümü aynı geçişte kaldır</label>}
      {kind === 'split-section' && <><label className="text-sm">Yeni bölüm etiketi<input className="mt-1 block w-full rounded border p-2" value={newLabel} onChange={(event) => setNewLabel(event.target.value)} /></label><label className="text-sm">Yeni kalıcı kimlik<input className="mt-1 block w-full rounded border p-2 font-mono" value={newId} onChange={(event) => setNewId(event.target.value)} /></label><fieldset className="sm:col-span-2"><legend className="text-sm">Yeni bölüme taşınacak makaleler (diğerleri eski kimlikte kalır)</legend><div className="mt-2 flex flex-wrap gap-3">{sourceArticles.map((item) => <label key={item.articleId} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={allocation.includes(item.articleId)} onChange={(event) => setAllocation((prev) => event.target.checked ? [...prev, item.articleId] : prev.filter((id) => id !== item.articleId))} />{item.articleId}</label>)}</div></fieldset><p className="sm:col-span-2 text-sm text-amber-800">Yeni bölüme kilit veya sayfa bütçesi aktarılmaz; mevcut sert kısıtlar eski kimlikte kalır. Sonuç sayfa tahminleri ölçülmemiş sezgiseldir.</p></>}
      {kind === 'merge-sections' && <fieldset className="sm:col-span-2"><legend className="text-sm">Birleştirilecek kimlikler (kalacak bölüm seçili olmalı)</legend><div className="mt-2 flex flex-wrap gap-3">{sections.map((section) => <label key={section.sectionId} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={section.sectionId === source || selectedSectionIds.includes(section.sectionId)} onChange={(event) => setSelectedSectionIds((prev) => event.target.checked ? [...prev, section.sectionId] : prev.filter((id) => id !== section.sectionId))} disabled={section.sectionId === source} />{section.sectionLabel} · {section.sectionId}</label>)}</div><p className="mt-2 text-sm text-amber-800">Kalacak bölümün kısıtları sonuçta korunur; diğer kilitli kısıtlar için açık kilit kaldırma gerekir.</p></fieldset>}
      <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" checked={unlock} onChange={(event) => setUnlock(event.target.checked)} />Seçili kilitli bölümlerin kilidini bu geçişte açıkça kaldır</label>
    </div>
    {(kind === 'split-section' || kind === 'merge-sections') && <label className="mt-4 flex items-start gap-2 text-sm"><input type="checkbox" checked={constraintReviewed} onChange={(event) => setConstraintReviewed(event.target.checked)} /><span>{kind === 'split-section' ? 'Kısıt dağılımını inceledim: mevcut sert kısıtlar eski kimlikte kalır, yeni bölüm kilitsiz ve ek sayfa bütçesi olmadan başlar.' : `Kısıt çözümünü inceledim: ${source} kimliğinin kilit, sıra, başlangıç sayfası ve bütçe değerleri korunur; birleştirilen diğer kimliklerin kısıtları emekliye ayrılır.`}</span></label>}
    <div className="mt-4 flex flex-wrap gap-2"><button type="button" className="rounded bg-stone-900 px-4 py-2 text-white disabled:opacity-50" disabled={busy || hasUnsavedChanges || ((kind === 'move-article' && sourceArticles.length === 1 && !retireEmptySource) || ((kind === 'split-section' || kind === 'merge-sections') && !constraintReviewed))} onClick={() => void previewTransition()}>Geçişi önizle</button></div>
    {error && <p role="alert" className="mt-3 text-sm text-red-800">{error}</p>}
    {preview && <div className="mt-4 rounded border border-amber-300 bg-amber-50 p-4" aria-live="polite">
      <h4 className="font-semibold">Değişiklikleri inceleyin · {({ 'move-article': 'Makaleyi başka bölüme taşı', 'split-section': 'Bölümü böl', 'merge-sections': 'Bölümleri birleştir', 'retire-section': 'Bölümü kaldır' } as const)[preview.operation.type as SectionTransitionOperation['type']]}</h4>
      <p className="mt-1 text-sm">Makaleler: {preview.affectedArticleIds.join(', ') || 'yok'}</p>
      <p className="mt-1 text-sm">Kalacak kimlikler: {preview.survivingSectionIds.join(', ')}</p>
      <p className="mt-1 text-sm">Yeni kimlikler: {preview.createdSectionIds.join(', ') || 'yok'} · Kaldırılan kimlikler: {preview.retiredSectionIds.join(', ') || 'yok'}</p>
      <ul className="mt-2 space-y-1 text-sm">{preview.affectedArticleIds.map((id: string) => { const before = plan.articles.find((item) => item.articleId === id); const after = preview.proposedPlan.articles.find((item: { articleId: string }) => item.articleId === id); return <li key={id}>{id}: {before?.sectionLabel} · {before?.sectionId} → {after?.sectionLabel} · {after?.sectionId}</li>; })}</ul>
      <ul className="mt-2 space-y-1 text-sm">{preview.proposedPlan.sectionConstraints.map((section: any) => { const before = sections.find((item) => item.sectionId === section.sectionId); return <li key={section.sectionId}>{section.sectionLabel} · {section.sectionId}: rol {section.sectionRole ?? 'belirtilmemiş'}, sıra {section.orderIndex ?? '—'}, {section.locked ? 'kilitli' : 'kilitsiz'}, başlangıç {section.lockedStartPage ?? 'serbest'} ({section.startPageParity ?? 'any'}), bütçe {section.fixedPageCount ?? `${section.minPageBudget ?? 0}–${section.maxPageBudget ?? 'serbest'}`} {before && JSON.stringify(before) !== JSON.stringify(section) ? '· değişti' : ''}</li>; })}</ul>
      <p className="mt-2 text-sm font-medium">Whole-Issue Planner önizlemesi · ölçülmemiş sayfa aralığı</p>
      <ul className="mt-1 space-y-1 text-sm">{preview.scheduleSummary.map((section: any) => <li key={section.sectionId}>{section.orderIndex}. {section.sectionLabel} · {section.sectionId}: s. {section.startPageMin}–{section.endPageMax} · bütçe {section.estimatedMinPages}–{section.estimatedMaxPages} · {section.articleIds.join(', ')}</li>)}</ul>
      <p className="mt-1 text-sm">Plan sürümü {plan.version} → {preview.proposedPlan.version}. Önceki onay ve Story Flow önerileri geçersiz olur. Yerel reflow doğrulanmadı.</p>
      {preview.warnings.map((warning: string) => <p key={warning} className="mt-1 text-sm">{warning}</p>)}
      <label className="mt-3 flex items-start gap-2 text-sm"><input type="checkbox" checked={Boolean(preview.confirmed)} onChange={(event) => setPreview({ ...preview, confirmed: event.target.checked })} /><span>Bu bölüm değişikliğini ve önceki plan incelemesinin geçersizleşmesini onaylıyorum.</span></label>
      <button type="button" className="mt-3 rounded bg-amber-800 px-4 py-2 text-white disabled:opacity-50" disabled={busy || !preview.confirmed || hasUnsavedChanges} onClick={() => void apply()}>Geçişi onayla ve uygula</button>
    </div>}
  </section>;
}
