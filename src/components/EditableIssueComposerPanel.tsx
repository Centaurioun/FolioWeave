import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Download, FileText, Layers, Loader2, ShieldCheck } from 'lucide-react';
import { api, type CompiledManuscriptResponse } from '../lib/api.ts';
import {
  ContentSegment,
  digestIssueCompositionProposal,
  IdmlStoryRecord,
  IdmlStyleRecord,
  IssueCompositionRequest,
  IssueCompositionRequestSchema,
  SCHEMA_VERSION,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';

export interface ComposerMapping {
  articleId: string;
  sourceBlockId: string;
  storyId: string;
  styleId: string | null;
  characterStyleId?: string | null;
}

export interface EditableIssueComposerPanelProps {
  projectId: string;
  plan: VersionedIssuePlan;
  idmlSources: UploadedFileRecord[];
  sourceIdmlFileId: string;
  onSourceIdmlFileIdChange: (fileId: string) => void;
  articles: StructuredArticle[];
  activeStories: IdmlStoryRecord[];
  styles: IdmlStyleRecord[];
  mappings: ComposerMapping[];
  onMappingsChange: (mappings: ComposerMapping[]) => void;
  confirmed: boolean;
  onConfirmationChange: (confirmed: boolean) => void;
  onCompose: (payload: IssueCompositionRequest) => Promise<void> | void;
  status?: 'idle' | 'loading' | 'refused' | 'success' | 'error';
  statusMessage?: string;
  structuralDownloadUrl?: string | null;
  qcDownloadUrl?: string | null;
  nativeDownloadUrl?: string | null;
  disabled?: boolean;
}

const inputClass = 'w-full min-w-0 rounded border border-[#D6CEBE] bg-white px-2.5 py-2 text-sm text-[#1C1917] focus:outline-none focus:ring-2 focus:ring-[#9A3412]';
const panelClass = 'rounded-md border border-[#E7E2D8] bg-[#FBF9F5]';

function blockIsBlocked(block: ContentSegment): boolean {
  return block.preservationStatus !== 'preserved' || block.unsupportedFormattingFlags.length > 0 ||
    block.inlineFormatting.isPartialRunFormatting || block.inlineFormatting.hasLinks || block.inlineFormatting.hasFootnoteRefs ||
    block.role === 'table' || block.role === 'footnote' || block.role === 'endnote' || block.role === 'unsupported' || block.revisions.length > 0;
}

function blockNeedsCharacterStyle(block: ContentSegment): boolean {
  return block.inlineFormatting.hasBold || block.inlineFormatting.hasItalic || block.inlineFormatting.hasUnderline ||
    block.paragraphFormatting?.hasParagraphDefaultBold === true || block.paragraphFormatting?.hasParagraphDefaultItalic === true;
}

export const EditableIssueComposerPanel: React.FC<EditableIssueComposerPanelProps> = (props) => {
  const {
    projectId, plan, idmlSources, sourceIdmlFileId, onSourceIdmlFileIdChange,
    articles, activeStories, styles, mappings, onMappingsChange, confirmed, onConfirmationChange,
    onCompose, status = 'idle', statusMessage, structuralDownloadUrl, qcDownloadUrl,
    nativeDownloadUrl, disabled = false,
  } = props;
  const defaultArticleIds = useMemo(() => {
    const planned = plan.articles.filter((item) => !item.reviewRequired).map((item) => item.articleId);
    return planned.filter((id) => articles.some((article) => article.articleId === id && !article.isSampleData));
  }, [articles, plan]);
  const [mode, setMode] = useState<'single' | 'issue'>('issue');
  const [selectedArticleIds, setSelectedArticleIds] = useState<string[]>(defaultArticleIds.length ? defaultArticleIds : plan.articles.map((item) => item.articleId).filter((id) => articles.some((article) => article.articleId === id && !article.isSampleData)).slice(0, 1));
  const [viewArticleId, setViewArticleId] = useState(selectedArticleIds[0] ?? '');
  const [proposalDigest, setProposalDigest] = useState('');
  const [confirmedProposal, setConfirmedProposal] = useState<IssueCompositionRequest | null>(null);
  const [confirmedProposalInputsKey, setConfirmedProposalInputsKey] = useState('');
  const [digestPending, setDigestPending] = useState(false);
  const [compiledReportsByKey, setCompiledReportsByKey] = useState<Record<string, CompiledManuscriptResponse>>({});
  const [compiledErrorsByKey, setCompiledErrorsByKey] = useState<Record<string, string>>({});
  const sourceIdml = idmlSources.find((file) => file.fileId === sourceIdmlFileId);
  const plannedArticleIds = new Set(plan.articles.map((item) => item.articleId));
  const selectedArticles = selectedArticleIds.map((id) => articles.find((article) => article.articleId === id)).filter((article): article is StructuredArticle => Boolean(article));
  const currentArticle = selectedArticles.find((article) => article.articleId === viewArticleId) ?? selectedArticles[0];
  const currentBlocks = useMemo(() => [...(currentArticle?.segments ?? [])].sort((a, b) => a.orderIndex - b.orderIndex), [currentArticle]);
  const activeEditableStories = activeStories.filter((story) => story.isActive && story.editSafety === 'safe-editable' && story.unsupportedConstructs.length === 0);
  const busy = status === 'loading';

  const proposalInputsKey = useMemo(() => JSON.stringify({
    mode, selectedArticleIds, sourceIdmlFileId, sourceHash: sourceIdml?.sha256, projectId,
    planId: plan.planId, planVersion: plan.version,
    articles: selectedArticles.map((article) => {
      const cacheKey = `${projectId}:${article.articleId}:${article.sourceSha256}`;
      const compiledEntry = compiledReportsByKey[cacheKey];
      return {
        id: article.articleId,
        docxId: article.sourceFileId,
        hash: article.sourceSha256,
        lossReportDigest: compiledEntry?.lossReportDigest ?? null,
        blocks: [...article.segments].sort((a, b) => a.orderIndex - b.orderIndex).map((block) => block.sourceBlockId),
      };
    }),
    mappings: mappings.filter((mapping) => selectedArticleIds.includes(mapping.articleId)).slice().sort((a, b) => `${a.articleId}/${a.sourceBlockId}`.localeCompare(`${b.articleId}/${b.sourceBlockId}`)),
  }), [mode, selectedArticleIds, sourceIdmlFileId, sourceIdml?.sha256, projectId, plan.planId, plan.version, selectedArticles, compiledReportsByKey, mappings]);

  useEffect(() => {
    setProposalDigest('');
    setConfirmedProposal(null);
    setConfirmedProposalInputsKey('');
    onConfirmationChange(false);
  }, [proposalInputsKey, onConfirmationChange]);

  useEffect(() => {
    const allowed = new Set(articles.filter((article) => !article.isSampleData && plannedArticleIds.has(article.articleId)).map((article) => article.articleId));
    setSelectedArticleIds((previous) => previous.filter((articleId) => allowed.has(articleId)));
  }, [articles, plan]);

  const selectedArticleKeys = selectedArticles
    .map((article) => `${projectId}:${article.articleId}:${article.sourceSha256}`)
    .join('|');

  useEffect(() => {
    let cancelled = false;
    const missing = selectedArticles.filter(
      (article) => !compiledReportsByKey[`${projectId}:${article.articleId}:${article.sourceSha256}`],
    );
    if (missing.length === 0) return;
    void Promise.all(
      missing.map(async (article) => {
        const cacheKey = `${projectId}:${article.articleId}:${article.sourceSha256}`;
        try {
          const compiled = await api.getCompiledManuscript(projectId, article.articleId);
          return { cacheKey, compiled, error: null as string | null };
        } catch (err) {
          return {
            cacheKey,
            compiled: null as CompiledManuscriptResponse | null,
            error: err instanceof Error ? err.message : 'Kayıp muhasebesi raporu alınamadı.',
          };
        }
      }),
    ).then((results) => {
      if (cancelled) return;
      setCompiledReportsByKey((previous) => {
        let changed = false;
        const next = { ...previous };
        for (const item of results) {
          if (item.compiled) {
            next[item.cacheKey] = item.compiled;
            changed = true;
          }
        }
        return changed ? next : previous;
      });
      setCompiledErrorsByKey((previous) => {
        const next = { ...previous };
        for (const item of results) {
          if (item.compiled) {
            delete next[item.cacheKey];
          } else if (item.error) {
            next[item.cacheKey] = item.error;
          }
        }
        return next;
      });
    });
    return () => { cancelled = true; };
  }, [projectId, selectedArticleKeys]);

  const articleReadiness = selectedArticles.map((article) => {
    const cacheKey = `${projectId}:${article.articleId}:${article.sourceSha256}`;
    const compiledEntry = compiledReportsByKey[cacheKey] ?? null;
    const compiledError = compiledErrorsByKey[cacheKey] ?? null;
    const blocks = [...article.segments].sort((a, b) => a.orderIndex - b.orderIndex);
    const articleMappings = blocks.map((block) => mappings.find((mapping) => mapping.articleId === article.articleId && mapping.sourceBlockId === block.sourceBlockId));
    const storyIds = new Set(articleMappings.map((mapping) => mapping?.storyId).filter(Boolean));
    const blockedCount = blocks.filter(blockIsBlocked).length;
    const lossReportUnsupported = compiledEntry?.lossReport.overallDisposition === 'unsupported';
    const allMapped = articleMappings.every((mapping) => mapping?.storyId && mapping.styleId && (!blockNeedsCharacterStyle(blocks.find((block) => block.sourceBlockId === mapping.sourceBlockId)!) || mapping.characterStyleId));
    const byRole = new Map<string, string>();
    let roleStylesConsistent = true;
    for (const mapping of articleMappings) {
      const block = blocks.find((candidate) => candidate.sourceBlockId === mapping?.sourceBlockId);
      if (!block || !mapping?.styleId) continue;
      const signature = `${mapping.styleId}/${mapping.characterStyleId ?? ''}`;
      if (byRole.has(block.role) && byRole.get(block.role) !== signature) roleStylesConsistent = false;
      byRole.set(block.role, signature);
    }
    return {
      article,
      compiledEntry,
      compiledError,
      lossReportUnsupported,
      blocks,
      articleMappings,
      targetStoryId: [...storyIds][0] ?? '',
      ready: blocks.length > 0 && !blockedCount && !lossReportUnsupported && Boolean(compiledEntry) && storyIds.size === 1 && allMapped && roleStylesConsistent,
      blockedCount,
      roleStylesConsistent,
    };
  });
  const allTargetsDistinct = new Set(articleReadiness.map((item) => item.targetStoryId).filter(Boolean)).size === articleReadiness.length;
  const modeCountValid = mode === 'single' ? selectedArticles.length === 1 : selectedArticles.length >= 2;
  const allLossReportsLoaded = articleReadiness.length > 0 && articleReadiness.every((item) => Boolean(item.compiledEntry));
  const allReady = articleReadiness.length > 0 && articleReadiness.every((item) => item.ready) && allTargetsDistinct && allLossReportsLoaded;
  const canCompose = Boolean(sourceIdml && modeCountValid && allReady && confirmed && proposalDigest && confirmedProposalInputsKey === proposalInputsKey && !digestPending && !busy && !disabled);

  const updateMapping = (article: StructuredArticle, block: ContentSegment, field: 'storyId' | 'styleId' | 'characterStyleId', value: string) => {
    const current = mappings.find((mapping) => mapping.articleId === article.articleId && mapping.sourceBlockId === block.sourceBlockId);
    const next: ComposerMapping = {
      articleId: article.articleId,
      sourceBlockId: block.sourceBlockId,
      storyId: field === 'storyId' ? value : current?.storyId ?? '',
      styleId: field === 'styleId' ? value || null : current?.styleId ?? null,
      characterStyleId: field === 'characterStyleId' ? value || null : current?.characterStyleId ?? null,
    };
    onMappingsChange([...mappings.filter((mapping) => mapping.articleId !== article.articleId || mapping.sourceBlockId !== block.sourceBlockId), next]);
  };

  const toggleArticle = (articleId: string, checked: boolean) => {
    const next = checked ? [...selectedArticleIds, articleId] : selectedArticleIds.filter((id) => id !== articleId);
    setSelectedArticleIds(next);
    if (!next.includes(viewArticleId)) setViewArticleId(next[0] ?? '');
  };

  const createProposalRequest = async () => {
    if (!sourceIdml || !modeCountValid || !allReady) return;
    const idempotencyKey = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    // Bind strictly to the exact lossReportDigest already displayed for user review;
    // never silently fetch an unseen digest during confirmation.
    const compiledByArticleId = new Map<string, string>();
    for (const { article, compiledEntry } of articleReadiness) {
      if (!compiledEntry?.lossReportDigest) {
        throw new Error('Kayıp muhasebesi raporu görüntülenmeden onaylanamaz.');
      }
      compiledByArticleId.set(article.articleId, compiledEntry.lossReportDigest);
    }
    const proposal = {
      schemaVersion: SCHEMA_VERSION,
      projectId,
      idmlSourceFileId: sourceIdml.fileId,
      idmlSourceSha256: sourceIdml.sha256,
      planId: plan.planId,
      planVersion: plan.version,
      mode,
      articles: articleReadiness.map(({ article, blocks, articleMappings, targetStoryId }) => {
        const roleMappings = new Map<string, { role: string; paragraphStyleId: string; characterStyleId?: string }>();
        for (const mapping of articleMappings) {
          const block = blocks.find((candidate) => candidate.sourceBlockId === mapping?.sourceBlockId)!;
          const value = { role: block.role, paragraphStyleId: mapping!.styleId!, ...(mapping!.characterStyleId ? { characterStyleId: mapping!.characterStyleId } : {}) };
          roleMappings.set(block.role, value);
        }
        const lossReportDigest = compiledByArticleId.get(article.articleId);
        if (!lossReportDigest) {
          throw new Error('Kayıp muhasebesi özeti alınamadı.');
        }
        return {
          articleId: article.articleId,
          docxFileId: article.sourceFileId,
          docxSha256: article.sourceSha256,
          targetStoryId,
          lossReportDigest,
          roleStyleMappings: [...roleMappings.values()],
          blocks: blocks.map((block) => ({ sourceBlockId: block.sourceBlockId, orderIndex: block.orderIndex, role: block.role, preservationStatus: block.preservationStatus })),
        };
      }),
      idempotencyKey,
    };
    const digest = await digestIssueCompositionProposal(proposal);
    const request = IssueCompositionRequestSchema.parse({ ...proposal, proposalDigest: digest }) as IssueCompositionRequest;
    return { digest, request };
  };

  const buildProposal = async () => {
    if (!canCompose || !confirmedProposal || confirmedProposal.proposalDigest !== proposalDigest || confirmedProposalInputsKey !== proposalInputsKey) return;
    await onCompose(confirmedProposal);
  };

  const handleConfirm = async (checked: boolean) => {
    if (!checked) { setProposalDigest(''); setConfirmedProposal(null); setConfirmedProposalInputsKey(''); onConfirmationChange(false); return; }
    if (!sourceIdml || !modeCountValid || !allReady) return;
    setDigestPending(true);
    try {
      // Store the exact proposal that this checkbox confirms; submit reuses its digest and idempotency key.
      const created = await createProposalRequest();
      if (!created) throw new Error('Teklif oluşturulamadı.');
      setConfirmedProposal(created.request);
      setConfirmedProposalInputsKey(proposalInputsKey);
      setProposalDigest(created.digest);
      onConfirmationChange(true);
    } catch {
      setProposalDigest('');
      setConfirmedProposal(null);
      setConfirmedProposalInputsKey('');
      onConfirmationChange(false);
    } finally { setDigestPending(false); }
  };

  const statusIsSuccess = status === 'success';
  return (
    <section className="space-y-4" aria-labelledby="editable-composer-title">
      <header className="flex flex-col gap-2 border-b border-[#E7E2D8] pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="mb-1 text-xs uppercase tracking-widest text-[#625C56]">Düzenlenebilir sayı oluşturucu</p>
          <h2 id="editable-composer-title" className="font-serif-editorial text-xl font-semibold text-[#1C1917]">Tek kaynak IDML içinde çoklu makale eşlemesi</h2>
          <p className="mt-1 max-w-3xl text-sm text-[#57534E]">Özgün IDML ve DOCX dosyaları değişmeden kalır. Her makale ayrı etkin Story'ye atanır; tüm seçimler tek yapısal çıktı olarak doğrulanır.</p>
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          <span className="rounded border border-[#E7E2D8] bg-white px-2.5 py-1.5 font-medium text-[#57534E]">Yaklaşık yapısal IDML · Adobe InDesign renderı değildir</span>
          <span className="rounded border border-[#E7E2D8] bg-white px-2.5 py-1.5 font-medium text-[#57534E]">Native InDesign: {nativeDownloadUrl ? 'çıktı mevcut; doğrulanmış render değil' : 'NOT TESTED'}</span>
        </div>
      </header>
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-3">
        <section className={`${panelClass} space-y-3 p-4`} aria-labelledby="composer-source-heading">
          <h3 id="composer-source-heading" className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]"><FileText className="h-4 w-4 text-[#9A3412]" />1. Kaynak seçimi</h3>
          <label className="block text-xs font-semibold text-[#57534E]" htmlFor="composer-idml">Tek kaynak IDML</label>
          <select id="composer-idml" className={inputClass} value={sourceIdmlFileId} onChange={(event) => onSourceIdmlFileIdChange(event.target.value)} disabled={busy || disabled}>
            {idmlSources.map((file) => <option key={file.fileId} value={file.fileId}>{file.originalName} · {file.sha256.slice(0, 12)}</option>)}
          </select>
          <p className="break-all text-xs text-[#625C56]">Kaynak SHA-256: <code className="font-mono-tabular">{sourceIdml?.sha256 ?? 'kaynak seçilmedi'}</code></p>
          <fieldset className="space-y-2" disabled={busy || disabled}>
            <legend className="mb-2 text-xs font-semibold text-[#57534E]">Oluşturma kapsamı</legend>
            <label className="flex items-center gap-2 text-sm text-[#1C1917]"><input type="radio" name="composer-mode" checked={mode === 'single'} onChange={() => { setMode('single'); setSelectedArticleIds((ids) => ids.slice(0, 1)); }} className="accent-[#9A3412]" />Tek makale</label>
            <label className="flex items-center gap-2 text-sm text-[#1C1917]"><input type="radio" name="composer-mode" checked={mode === 'issue'} onChange={() => setMode('issue')} className="accent-[#9A3412]" />Sayı oluşturma (en az iki makale)</label>
          </fieldset>
          <fieldset className="max-h-64 space-y-1 overflow-y-auto rounded border border-[#E7E2D8] bg-white p-3" disabled={busy || disabled}>
            <legend className="px-1 text-xs font-semibold text-[#57534E]">Sayı planındaki makaleler</legend>
            {articles.filter((article) => !article.isSampleData && plannedArticleIds.has(article.articleId)).map((article) => {
              return <label key={article.articleId} className="flex items-start gap-2 py-1 text-sm text-[#1C1917]">
                <input type="checkbox" className="mt-1 accent-[#9A3412]" checked={selectedArticleIds.includes(article.articleId)} onChange={(event) => toggleArticle(article.articleId, event.target.checked)} />
                <span className="min-w-0 [overflow-wrap:anywhere]">{article.title}<span className="block text-xs text-[#625C56]">{article.sourceFileName} · sayı planında</span></span>
              </label>;
            })}
            {!articles.some((article) => !article.isSampleData && plannedArticleIds.has(article.articleId)) && <p className="text-sm text-[#625C56]">Sayı planında gerçek makale yok.</p>}
          </fieldset>
          {!modeCountValid && <p className="text-sm text-[#9A3412]">{mode === 'issue' ? 'Sayı oluşturmak için en az iki makale seçin.' : 'Tek makale modunda bir makale seçin.'}</p>}
          {selectedArticles.length > 0 && <label className="block text-xs font-semibold text-[#57534E]" htmlFor="composer-current-article">Bloklarını incele</label>}
          {selectedArticles.length > 0 && <select id="composer-current-article" className={inputClass} value={currentArticle?.articleId ?? ''} onChange={(event) => setViewArticleId(event.target.value)}>
            {selectedArticles.map((article) => <option key={article.articleId} value={article.articleId}>{article.title}</option>)}
          </select>}
          {currentArticle && <div className="space-y-2" aria-label={`${currentArticle.title} kaynak blokları`}>
            <p className="break-all text-xs text-[#625C56]">{currentBlocks.length} sıralı blok · DOCX SHA-256 <code className="font-mono-tabular">{currentArticle.sourceSha256}</code></p>
            {currentBlocks.map((block) => <article key={block.sourceBlockId} className={`rounded border p-3 ${blockIsBlocked(block) ? 'border-[#F59E0B] bg-[#FFFBEB]' : 'border-[#E7E2D8] bg-white'}`}>
              <div className="flex flex-wrap justify-between gap-2"><code className="font-mono-tabular text-xs text-[#57534E]">{block.sourceBlockId} · sıralama {block.orderIndex + 1}</code><span className="text-xs font-medium text-[#57534E]">{blockIsBlocked(block) ? 'Engelli: desteklenmiyor/inceleme gerekli' : 'Kaynak korunuyor'}</span></div>
              <p className="mt-2 whitespace-pre-wrap break-words text-sm text-[#1C1917]">{block.text || '(Boş kaynak bloğu)'}</p>
              {(block.unsupportedFormattingFlags.length || block.revisions.length || block.referencedFootnoteIds.length || block.inlineFormatting.hasLinks) ? <p className="mt-2 text-xs text-[#9A3412]">Biçim bulguları: {block.unsupportedFormattingFlags.join(', ') || 'yok'} · değişiklik: {block.revisions.length} · dipnot: {block.referencedFootnoteIds.length} · bağlantı: {block.inlineFormatting.hasLinks ? 'var' : 'yok'}</p> : null}
            </article>)}
          </div>}
        </section>

        <section className={`${panelClass} space-y-3 p-4`} aria-labelledby="composer-mapping-heading">
          <h3 id="composer-mapping-heading" className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]"><Layers className="h-4 w-4 text-[#9A3412]" />2. Story ve stil eşlemeleri</h3>
          <p className="text-xs leading-5 text-[#57534E]">Her makalenin blokları aynı Story'ye gider; iki makale aynı Story'yi paylaşamaz. Yalnızca etkin ve güvenli belge Story'leri sunulur.</p>
          {currentArticle && currentBlocks.map((block) => {
            const mapping = mappings.find((item) => item.articleId === currentArticle.articleId && item.sourceBlockId === block.sourceBlockId);
            const otherArticleStoryIds = new Set(mappings.filter((item) => item.articleId !== currentArticle.articleId && selectedArticleIds.includes(item.articleId)).map((item) => item.storyId).filter(Boolean));
            return <fieldset key={block.sourceBlockId} className="space-y-2 rounded border border-[#E7E2D8] bg-white p-3" disabled={blockIsBlocked(block) || busy || disabled}>
              <legend className="px-1 font-mono-tabular text-xs text-[#57534E]">{block.sourceBlockId} · {block.role}</legend>
              <label className="block text-xs font-medium text-[#57534E]" htmlFor={`story-${currentArticle.articleId}-${block.sourceBlockId}`}>Etkin Story</label>
              <select id={`story-${currentArticle.articleId}-${block.sourceBlockId}`} className={inputClass} value={mapping?.storyId ?? ''} onChange={(event) => updateMapping(currentArticle, block, 'storyId', event.target.value)}>
                <option value="">Öykü seçin</option>
                {activeEditableStories.filter((story) => !otherArticleStoryIds.has(story.storyId)).map((story) => <option key={story.storyId} value={story.storyId}>{story.storyTitle || story.storyId} · {story.storyId}</option>)}
              </select>
              <label className="block text-xs font-medium text-[#57534E]" htmlFor={`style-${currentArticle.articleId}-${block.sourceBlockId}`}>Mevcut paragraf stili</label>
              <select id={`style-${currentArticle.articleId}-${block.sourceBlockId}`} className={inputClass} value={mapping?.styleId ?? ''} onChange={(event) => updateMapping(currentArticle, block, 'styleId', event.target.value)}>
                <option value="">Stil seçilmedi</option>{styles.filter((style) => style.kind === 'paragraph').map((style) => <option key={style.styleId} value={style.styleId}>{style.name}</option>)}
              </select>
              {blockNeedsCharacterStyle(block) && <><label className="block text-xs font-medium text-[#57534E]" htmlFor={`char-${currentArticle.articleId}-${block.sourceBlockId}`}>Mevcut karakter stili</label>
                <select id={`char-${currentArticle.articleId}-${block.sourceBlockId}`} className={inputClass} value={mapping?.characterStyleId ?? ''} onChange={(event) => updateMapping(currentArticle, block, 'characterStyleId', event.target.value)}>
                  <option value="">Stil seçilmedi</option>{styles.filter((style) => style.kind === 'character').map((style) => <option key={style.styleId} value={style.styleId}>{style.name}</option>)}
                </select></>}
              {blockIsBlocked(block) && <p className="text-xs font-medium text-[#9A3412]">Bu blok desteklenmiyor veya editoryal inceleme bekliyor. Oluşturma reddedilir.</p>}
            </fieldset>;
          })}
          {!activeEditableStories.length && <p className="rounded border border-[#F59E0B] bg-[#FFFBEB] p-3 text-sm text-[#57534E]">Etkin, güvenle düzenlenebilir Story bulunamadı.</p>}
        </section>

        <section className={`${panelClass} space-y-3 p-4`} aria-labelledby="composer-review-heading">
          <h3 id="composer-review-heading" className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]"><ShieldCheck className="h-4 w-4 text-[#9A3412]" />3. Tam teklif incelemesi</h3>
          <p className="rounded border border-[#E7E2D8] bg-white p-3 text-sm leading-6 text-[#57534E]">{mode === 'single' ? 'Tek makale taslağı' : 'Sayı düzeyinde çoklu makale taslağı'} · plan sürümü {plan.version} · {selectedArticles.length} makale. Her blok aşağıda hedef Story ve mevcut stilleriyle listelenir.</p>
          <div className="max-h-[34rem] space-y-3 overflow-y-auto" role="region" aria-label="Tüm blok ve stil eşlemeleri" tabIndex={0}>
            {articleReadiness.map(({ article, compiledEntry, compiledError, lossReportUnsupported, blocks, articleMappings, targetStoryId, ready, blockedCount: blocked }) => {
              const lossReport = compiledEntry?.lossReport;
              const lossDigest = compiledEntry?.lossReportDigest;
              return <article key={article.articleId} className="rounded border border-[#E7E2D8] bg-white p-3">
              <div className="flex flex-wrap items-center justify-between gap-2"><h4 className="text-sm font-semibold text-[#1C1917]">{article.title}</h4><span className={`text-xs font-semibold ${ready ? 'text-[#15803D]' : 'text-[#9A3412]'}`}>{ready ? 'Eşleme hazır' : lossReportUnsupported ? 'Desteklenmeyen DOCX yapısı' : !compiledEntry ? 'Kayıp raporu bekleniyor' : `${blocked} engelli blok / eksik eşleme`}</span></div>
              <p className="mt-1 break-all text-xs text-[#625C56]">DOCX {article.sourceFileId} · SHA-256 {article.sourceSha256} · hedef Story <code className="font-mono-tabular">{targetStoryId || 'seçilmedi'}</code></p>
              <div className={`mt-2 rounded border p-2.5 text-xs ${lossReportUnsupported || compiledError ? 'border-[#F59E0B] bg-[#FFFBEB]' : 'border-[#E7E2D8] bg-[#FBF9F5]'}`} aria-label={`${article.title} kayıp muhasebesi raporu`}>
                <p className="font-semibold text-[#1C1917]">Kayıp muhasebesi raporu</p>
                {compiledError ? (
                  <p className="mt-1 text-[#9A3412]">Kayıp raporu yüklenemedi: {compiledError}</p>
                ) : !lossReport || !lossDigest ? (
                  <p className="mt-1 text-[#57534E]">Derlenmiş kayıp muhasebesi raporu yükleniyor…</p>
                ) : (
                  <>
                    <p className="mt-1 text-[#57534E]">
                      Genel durum: <strong className="font-mono-tabular text-[#1C1917]">{lossReport.overallDisposition}</strong>
                      {' · '}Bloklar: {lossReport.summary.supportedBlocks}/{lossReport.summary.totalSourceBlocks} desteklenen
                      {lossReport.summary.reviewRequiredBlocks > 0 ? `, ${lossReport.summary.reviewRequiredBlocks} inceleme gerekli` : ''}
                      {lossReport.summary.unsupportedBlocks > 0 ? `, ${lossReport.summary.unsupportedBlocks} desteklenmeyen` : ''}
                      {' · '}Karakterler: {lossReport.summary.preservedCharacters}/{lossReport.summary.totalCharacters} korunan
                    </p>
                    <p className="mt-1 text-[#57534E]">
                      Yapılar: tablo {lossReport.summary.tableCount} · dipnot {lossReport.summary.footnoteCount} · sonnot {lossReport.summary.endnoteCount} · medya {lossReport.summary.mediaAssetCount} · alan {lossReport.summary.fieldReferenceCount}
                    </p>
                    <p className="mt-1 break-all text-[#57534E]">
                      Kayıp raporu SHA-256: <code className="font-mono-tabular text-[#1C1917]">{lossDigest}</code>
                    </p>
                    {lossReport.findings.length === 0 ? (
                      <p className="mt-1 text-[#15803D]">Kayıp veya inceleme bulgusu yok (0 bulgu).</p>
                    ) : (
                      <ul className="mt-1.5 space-y-1 border-t border-[#E7E2D8] pt-1.5">
                        {lossReport.findings.map((finding, findingIndex) => (
                          <li key={`${finding.sourcePath}:${finding.blockId ?? 'doc'}:${finding.construct}:${findingIndex}`} className="text-[#57534E]">
                            <span className="font-mono-tabular font-semibold text-[#9A3412]">[{finding.disposition}]</span>{' '}
                            <code className="font-mono-tabular text-[#1C1917]">{finding.construct}</code>
                            {finding.blockId ? ` (${finding.blockId})` : ''}: {finding.reason}
                            {finding.evidenceText ? ` — "${finding.evidenceText}"` : ''}
                          </li>
                        ))}
                      </ul>
                    )}
                  </>
                )}
              </div>
              <ol className="mt-2 space-y-2">{blocks.map((block) => {
                const mapping = articleMappings.find((item) => item?.sourceBlockId === block.sourceBlockId);
                const story = activeStories.find((item) => item.storyId === mapping?.storyId);
                const style = styles.find((item) => item.styleId === mapping?.styleId);
                const charStyle = styles.find((item) => item.styleId === mapping?.characterStyleId);
                return <li key={block.sourceBlockId} className="border-t border-[#E7E2D8] pt-2 text-xs">
                  <p className="font-mono-tabular text-[#57534E]">{block.orderIndex + 1}. {block.sourceBlockId} · {block.role} · {block.preservationStatus}</p>
                  <p className="mt-1 whitespace-pre-wrap break-words text-sm text-[#1C1917]">{block.text || '(Boş blok)'}</p>
                  <p className="mt-1 text-[#57534E]">Story: {story?.storyTitle || story?.storyId || 'atanmadı'} · paragraf stili: {style?.name || 'atanmadı'}{blockNeedsCharacterStyle(block) ? ` · karakter stili: ${charStyle?.name || 'atanmadı'}` : ''}</p>
                </li>;
              })}</ol>
            </article>;
            })}
          </div>
          {!allTargetsDistinct && articleReadiness.length > 1 && <p className="text-sm font-medium text-[#9A3412]">Her makaleye farklı etkin Story atanmalıdır.</p>}
          {!articleReadiness.every((item) => item.roleStylesConsistent) && <p className="text-sm font-medium text-[#9A3412]">Aynı editoryal rol için her makalede tek tutarlı stil eşlemesi kullanın.</p>}
          <label className="flex cursor-pointer items-start gap-2 rounded border border-[#E7E2D8] bg-white p-3 text-sm text-[#1C1917]">
            <input type="checkbox" className="mt-0.5 h-4 w-4 accent-[#9A3412] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]" checked={confirmed} onChange={(event) => void handleConfirm(event.target.checked)} disabled={!allReady || !modeCountValid || !sourceIdml || disabled || busy || digestPending} />
            <span>{digestPending ? 'Teklif özeti hazırlanıyor…' : 'Yukarıdaki tüm kaynakları, kayıp muhasebesi raporlarını ve SHA-256 özetlerini, sıralı blokları, Story ve stil eşlemelerini inceledim; tam teklifi onaylıyorum.'}</span>
          </label>
          {proposalDigest && confirmed && <p className="break-all text-xs text-[#57534E]">Onaylanan teklif SHA-256: <code className="font-mono-tabular">{proposalDigest}</code></p>}
          <button type="button" onClick={() => void buildProposal()} disabled={!canCompose} className="flex w-full items-center justify-center gap-2 rounded bg-[#1C1917] px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#292524] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412] disabled:cursor-not-allowed disabled:opacity-50">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Layers className="h-4 w-4" aria-hidden="true" />}{busy ? 'Tek yapısal çıktı hazırlanıyor…' : mode === 'single' ? 'Tek makale taslağı oluştur' : 'Tek sayı çıktısı oluştur'}
          </button>
          <div role="status" aria-live="polite" aria-busy={busy} className="min-h-6 text-sm [overflow-wrap:anywhere]">
            {status === 'loading' && <span className="text-[#57534E]">Tek işlem ve tek yapısal çıktı hazırlanıyor.</span>}
            {status === 'refused' && <span className="flex gap-2 text-[#9A3412]"><AlertTriangle className="h-4 w-4 shrink-0" />İşlem reddedildi{statusMessage ? `: ${statusMessage}` : '.'}</span>}
            {status === 'error' && <span className="flex gap-2 text-[#9A3412]"><AlertTriangle className="h-4 w-4 shrink-0" />Oluşturma başarısız{statusMessage ? `: ${statusMessage}` : '.'}</span>}
            {statusIsSuccess && <span className="flex gap-2 text-[#15803D]"><CheckCircle2 className="h-4 w-4 shrink-0" />{mode === 'single' ? 'Tek makale yapısal taslağı' : 'Sayı düzeyinde yapısal taslak'} ve QC tamamlandı{statusMessage ? `: ${statusMessage}` : '.'} Native InDesign durumu: doğrulanmadı.</span>}
          </div>
          {statusIsSuccess && structuralDownloadUrl && <a className="inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]" href={structuralDownloadUrl} download><Download className="h-4 w-4" />Tek IDML çıktısını indir</a>}
          {statusIsSuccess && qcDownloadUrl && <a className="ml-2 inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]" href={qcDownloadUrl} download>Tek QC raporunu indir</a>}
          {statusIsSuccess && nativeDownloadUrl && <a className="ml-2 inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]" href={nativeDownloadUrl} download>Native çıktı indir</a>}
          {statusIsSuccess && !nativeDownloadUrl && <p className="text-xs text-[#625C56]">Native InDesign renderı: NOT TESTED. İndirilebilir dosya yaklaşık yapısal IDML taslağıdır.</p>}
        </section>
      </div>
    </section>
  );
};
