import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileText,
  Layers,
  Loader2,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import { api, type CompiledManuscriptResponse } from '../lib/api.ts';
import {
  type CompiledManuscriptCompositionContract,
  IdmlStoryRecord,
  IdmlStyleRecord,
  IssueCompositionRequest,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  applyBulkRoleStyleToArticle,
  applyBulkStoryToArticle,
  type ArticleEmphasisStyleMappingState,
  type BlockDirectEmphasisKey,
  blockIsBlocked,
  blockNeedsCharacterStyle,
  buildComposerProposalInputsKey,
  buildIssueCompositionProposal,
  buildOtherArticleStoryIds,
  ComposerBlockStatusFilter,
  ComposerMapping,
  ComposerPageSize,
  computeArticleReadiness,
  copyRoleStylesFromArticle,
  extractArticleRoleStyles,
  filterComposerBlocks,
  formatDirectEmphasisLabel,
  getActiveEditableStories,
  getSortedArticleBlocks,
  indexMappingsByArticleAndBlock,
  indexStoriesById,
  indexStylesById,
  isBlockMapped,
  isRoleAmbiguityCoveredByEmphasisMappings,
  paginateItems,
  resolveBlockEffectiveCharacterStyleId,
  sanitizeEmphasisStyleMappings,
  seedMappingsFromPlan,
  updateMappingWithSync,
} from '../lib/issue-composer.ts';

export type { ComposerMapping };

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

const inputClass =
  'w-full min-w-0 rounded border border-[#D6CEBE] bg-white px-2.5 py-2 text-sm text-[#1C1917] focus:outline-none focus:ring-2 focus:ring-[#9A3412]';
const compactInputClass =
  'w-full min-w-0 rounded border border-[#D6CEBE] bg-white px-2 py-1.5 text-xs text-[#1C1917] focus:outline-none focus:ring-2 focus:ring-[#9A3412]';
const panelClass = 'rounded-md border border-[#E7E2D8] bg-[#FBF9F5]';
const REVIEW_ARTICLES_PER_PAGE = 4;

export const EditableIssueComposerPanel: React.FC<EditableIssueComposerPanelProps> = (props) => {
  const {
    projectId,
    plan,
    idmlSources,
    sourceIdmlFileId,
    onSourceIdmlFileIdChange,
    articles,
    activeStories,
    styles,
    mappings,
    onMappingsChange,
    confirmed,
    onConfirmationChange,
    onCompose,
    status = 'idle',
    statusMessage,
    structuralDownloadUrl,
    qcDownloadUrl,
    nativeDownloadUrl,
    disabled = false,
  } = props;

  const plannedArticleIds = useMemo(
    () => new Set(plan.articles.map((item) => item.articleId)),
    [plan.articles]
  );

  const plannedRealArticles = useMemo(
    () =>
      articles.filter(
        (article) => !article.isSampleData && plannedArticleIds.has(article.articleId)
      ),
    [articles, plannedArticleIds]
  );

  const articlesById = useMemo(() => {
    const map = new Map<string, StructuredArticle>();
    for (const article of articles) {
      map.set(article.articleId, article);
    }
    return map;
  }, [articles]);

  const defaultArticleIds = useMemo(() => {
    const planned = plan.articles
      .filter((item) => !item.reviewRequired)
      .map((item) => item.articleId);
    const eligible = planned.filter((id) => {
      const article = articlesById.get(id);
      return Boolean(article && !article.isSampleData);
    });
    if (eligible.length > 0) return eligible;
    return plan.articles
      .map((item) => item.articleId)
      .filter((id) => {
        const article = articlesById.get(id);
        return Boolean(article && !article.isSampleData);
      })
      .slice(0, 1);
  }, [articlesById, plan.articles]);

  const [mode, setMode] = useState<'single' | 'issue'>('issue');
  const [selectedArticleIds, setSelectedArticleIds] = useState<string[]>(defaultArticleIds);
  const [viewArticleId, setViewArticleId] = useState(defaultArticleIds[0] ?? '');
  const [inspectedSourceBlock, setInspectedSourceBlock] = useState<{
    projectId: string;
    sourceIdmlFileId: string;
    articleId: string;
    sourceBlockId: string;
    blockSearch: string;
    roleFilter: string;
    statusFilter: ComposerBlockStatusFilter;
  } | null>(null);
  const [proposalDigest, setProposalDigest] = useState('');
  const [confirmedProposal, setConfirmedProposal] = useState<IssueCompositionRequest | null>(null);
  const [confirmedProposalInputsKey, setConfirmedProposalInputsKey] = useState('');
  const [digestPending, setDigestPending] = useState(false);
  const [compiledReportsByKey, setCompiledReportsByKey] = useState<Record<string, CompiledManuscriptResponse>>({});
  const [compiledErrorsByKey, setCompiledErrorsByKey] = useState<Record<string, string>>({});
  const [emphasisMappingsByArticleId, setEmphasisMappingsByArticleId] = useState<
    Record<string, ArticleEmphasisStyleMappingState>
  >({});

  // Bulk toolbar state
  const [autoSyncSiblings, setAutoSyncSiblings] = useState(true);
  const [bulkStoryId, setBulkStoryId] = useState('');
  const [bulkRole, setBulkRole] = useState('');
  const [bulkParagraphStyleId, setBulkParagraphStyleId] = useState('');
  const [bulkCharacterStyleId, setBulkCharacterStyleId] = useState('');
  const [copySourceArticleId, setCopySourceArticleId] = useState('');
  const [bulkFeedback, setBulkFeedback] = useState('');

  // Shared block filter & pagination state for Columns 1 & 2
  const [blockSearch, setBlockSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<ComposerBlockStatusFilter>('all');
  const [pageSize, setPageSize] = useState<ComposerPageSize>(25);
  const [col1Page, setCol1Page] = useState(1);
  const [col2Page, setCol2Page] = useState(1);

  // Column 3 review filter & pagination state
  const [reviewSearch, setReviewSearch] = useState('');
  const [reviewRoleFilter, setReviewRoleFilter] = useState('all');
  const [reviewStatusFilter, setReviewStatusFilter] = useState<ComposerBlockStatusFilter>('all');
  const [reviewPageSize, setReviewPageSize] = useState<ComposerPageSize>(25);
  const [reviewArticlePage, setReviewArticlePage] = useState(1);
  const [expandedReviewArticles, setExpandedReviewArticles] = useState<Record<string, boolean>>({});
  const [reviewBlockPages, setReviewBlockPages] = useState<Record<string, number>>({});

  const autoSeededKeyRef = useRef<string>('');

  const sourceIdml = useMemo(
    () => idmlSources.find((file) => file.fileId === sourceIdmlFileId),
    [idmlSources, sourceIdmlFileId]
  );

  const selectedArticleIdSet = useMemo(
    () => new Set(selectedArticleIds),
    [selectedArticleIds]
  );

  const selectedArticles = useMemo(() => {
    const list: StructuredArticle[] = [];
    for (const id of selectedArticleIds) {
      const article = articlesById.get(id);
      if (article) list.push(article);
    }
    return list;
  }, [articlesById, selectedArticleIds]);

  const selectedArticleKeys = useMemo(
    () =>
      selectedArticles
        .map((article) => `${projectId}:${article.articleId}:${article.sourceSha256}`)
        .join('|'),
    [projectId, selectedArticles]
  );

  useEffect(() => {
    let cancelled = false;
    const missing = selectedArticles.filter(
      (article) => !compiledReportsByKey[`${projectId}:${article.articleId}:${article.sourceSha256}`]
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
      })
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
    return () => {
      cancelled = true;
    };
  }, [projectId, selectedArticleKeys]);

  const currentArticle = useMemo(
    () =>
      selectedArticles.find((article) => article.articleId === viewArticleId) ??
      selectedArticles[0],
    [selectedArticles, viewArticleId]
  );

  const currentBlocks = useMemo(
    () => (currentArticle ? getSortedArticleBlocks(currentArticle) : []),
    [currentArticle]
  );

  const activeEditableStories = useMemo(
    () => getActiveEditableStories(activeStories),
    [activeStories]
  );

  const storiesById = useMemo(() => indexStoriesById(activeStories), [activeStories]);
  const stylesById = useMemo(() => indexStylesById(styles), [styles]);

  const paragraphStyles = useMemo(
    () => styles.filter((style) => style.kind === 'paragraph'),
    [styles]
  );

  const characterStyles = useMemo(
    () => styles.filter((style) => style.kind === 'character'),
    [styles]
  );

  const mappingsByArticleAndBlock = useMemo(
    () => indexMappingsByArticleAndBlock(mappings),
    [mappings]
  );

  const otherArticleStoryIds = useMemo(
    () =>
      currentArticle
        ? buildOtherArticleStoryIds(mappings, selectedArticleIdSet, currentArticle.articleId)
        : new Set<string>(),
    [currentArticle, mappings, selectedArticleIdSet]
  );

  const availableStoriesForCurrentArticle = useMemo(
    () => activeEditableStories.filter((story) => !otherArticleStoryIds.has(story.storyId)),
    [activeEditableStories, otherArticleStoryIds]
  );

  const compiledContractsByArticleId = useMemo(() => {
    const map = new Map<string, CompiledManuscriptCompositionContract | null>();
    for (const article of selectedArticles) {
      const cacheKey = `${projectId}:${article.articleId}:${article.sourceSha256}`;
      map.set(article.articleId, compiledReportsByKey[cacheKey]?.contract ?? null);
    }
    return map;
  }, [selectedArticles, projectId, compiledReportsByKey]);

  const articleReadiness = useMemo(
    () =>
      computeArticleReadiness(selectedArticles, mappingsByArticleAndBlock, {
        compiledContractsByArticleId,
        emphasisMappingsByArticleId,
      }).map((item) => {
        const cacheKey = `${projectId}:${item.article.articleId}:${item.article.sourceSha256}`;
        const compiledEntry = compiledReportsByKey[cacheKey] ?? null;
        const compiledError = compiledErrorsByKey[cacheKey] ?? null;
        const lossReportUnsupported = compiledEntry?.lossReport.overallDisposition === 'unsupported';
        return {
          ...item,
          compiledEntry,
          compiledError,
          lossReportUnsupported,
          ready: item.ready && !lossReportUnsupported && Boolean(compiledEntry),
        };
      }),
    [
      selectedArticles,
      mappingsByArticleAndBlock,
      compiledContractsByArticleId,
      emphasisMappingsByArticleId,
      projectId,
      compiledReportsByKey,
      compiledErrorsByKey,
    ]
  );

  const readinessByArticleId = useMemo(() => {
    const map = new Map<string, (typeof articleReadiness)[number]>();
    for (const item of articleReadiness) {
      map.set(item.article.articleId, item);
    }
    return map;
  }, [articleReadiness]);

  const currentReadiness = currentArticle
    ? readinessByArticleId.get(currentArticle.articleId)
    : undefined;

  const currentEmphasisRequirements = currentReadiness?.emphasisRequirements;
  const currentSanitizedEmphasis = sanitizeEmphasisStyleMappings(
    currentArticle ? emphasisMappingsByArticleId[currentArticle.articleId] : undefined
  );
  const currentSkipPerBlockCharStyle = Boolean(
    currentEmphasisRequirements?.requiresEmphasisMappings
  );

  const currentMappingByBlockId = useMemo(
    () => currentReadiness?.mappingByBlockId ?? new Map<string, ComposerMapping>(),
    [currentReadiness]
  );

  const currentRoleSummaryByRole = useMemo(() => {
    const map = new Map<string, NonNullable<typeof currentReadiness>['roleSummaries'][number]>();
    for (const summary of currentReadiness?.roleSummaries ?? []) {
      map.set(summary.role, summary);
    }
    return map;
  }, [currentReadiness]);

  const currentRoleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const block of currentBlocks) {
      counts.set(block.role, (counts.get(block.role) ?? 0) + 1);
    }
    return counts;
  }, [currentBlocks]);

  const currentRoles = useMemo(() => [...currentRoleCounts.keys()], [currentRoleCounts]);

  const allReviewRoles = useMemo(() => {
    const roles = new Set<string>();
    for (const item of articleReadiness) {
      for (const summary of item.roleSummaries) {
        roles.add(summary.role);
      }
    }
    return [...roles];
  }, [articleReadiness]);

  const copyableSourceArticles = useMemo(() => {
    if (!currentArticle) return [];
    return plannedRealArticles.filter((article) => {
      if (article.articleId === currentArticle.articleId) return false;
      return extractArticleRoleStyles(mappingsByArticleAndBlock, article).size > 0;
    });
  }, [currentArticle, mappingsByArticleAndBlock, plannedRealArticles]);

  const filteredCurrentBlocks = useMemo(
    () =>
      filterComposerBlocks(
        currentBlocks,
        currentMappingByBlockId,
        {
          role: roleFilter,
          status: statusFilter,
          search: blockSearch,
        },
        currentSkipPerBlockCharStyle
      ),
    [currentBlocks, currentMappingByBlockId, roleFilter, statusFilter, blockSearch, currentSkipPerBlockCharStyle]
  );

  const col1Slice = useMemo(
    () => paginateItems(filteredCurrentBlocks, col1Page, 50),
    [filteredCurrentBlocks, col1Page]
  );

  const inspectedBlock =
    inspectedSourceBlock?.projectId === projectId &&
    inspectedSourceBlock.sourceIdmlFileId === sourceIdmlFileId &&
    inspectedSourceBlock.articleId === currentArticle?.articleId &&
    inspectedSourceBlock.blockSearch === blockSearch &&
    inspectedSourceBlock.roleFilter === roleFilter &&
    inspectedSourceBlock.statusFilter === statusFilter
      ? filteredCurrentBlocks.find((block) => block.sourceBlockId === inspectedSourceBlock.sourceBlockId) ?? null
      : null;

  const openBlockForInspection = (sourceBlockId: string) => {
    if (!currentArticle) return;
    setInspectedSourceBlock({
      projectId,
      sourceIdmlFileId,
      articleId: currentArticle.articleId,
      sourceBlockId,
      blockSearch,
      roleFilter,
      statusFilter,
    });
  };

  const handleDetailScrollKeys = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    const pageStep = Math.max(1, element.clientHeight - 32);
    if (
      event.key === 'PageDown' ||
      event.key === 'PageUp' ||
      event.key === 'Home' ||
      event.key === 'End' ||
      event.key === ' '
    ) {
      event.preventDefault();
      if (event.key === 'Home') element.scrollTop = 0;
      else if (event.key === 'End') element.scrollTop = element.scrollHeight;
      else {
        const direction = event.key === 'PageUp' || (event.key === ' ' && event.shiftKey) ? -1 : 1;
        element.scrollTop += direction * pageStep;
      }
    }
  };

  useEffect(() => {
    setInspectedSourceBlock(null);
  }, [projectId, sourceIdmlFileId, currentArticle?.articleId]);

  const col2Slice = useMemo(
    () => paginateItems(filteredCurrentBlocks, col2Page, pageSize),
    [filteredCurrentBlocks, col2Page, pageSize]
  );

  const reviewArticleSlice = useMemo(
    () => paginateItems(articleReadiness, reviewArticlePage, REVIEW_ARTICLES_PER_PAGE),
    [articleReadiness, reviewArticlePage]
  );

  const totalSelectedBlocks = useMemo(
    () => articleReadiness.reduce((sum, item) => sum + item.blocks.length, 0),
    [articleReadiness]
  );

  const busy = status === 'loading';

  // Automatic initial plan seeding when mappings is empty for this (project, idml, plan) context
  const seedContextKey = `${projectId}:${sourceIdmlFileId}:${plan.planId}:${plan.version}`;
  useEffect(() => {
    if (mappings.length > 0) {
      autoSeededKeyRef.current = seedContextKey;
      return;
    }
    if (autoSeededKeyRef.current === seedContextKey) return;
    if (activeEditableStories.length === 0 || plannedRealArticles.length === 0) return;

    autoSeededKeyRef.current = seedContextKey;
    const seeded = seedMappingsFromPlan({
      plan,
      articles: plannedRealArticles,
      activeEditableStories,
      existingMappings: [],
    });
    if (seeded.length > 0) {
      onMappingsChange(seeded);
    }
  }, [
    activeEditableStories,
    mappings.length,
    onMappingsChange,
    plan,
    plannedRealArticles,
    seedContextKey,
  ]);

  // Keep bulk selectors synchronized with current article context
  useEffect(() => {
    if (!currentArticle) {
      setBulkStoryId('');
      setBulkRole('');
      return;
    }
    const existingStory = currentReadiness?.targetStoryId ?? '';
    if (
      existingStory &&
      availableStoriesForCurrentArticle.some((story) => story.storyId === existingStory)
    ) {
      setBulkStoryId(existingStory);
    } else if (
      !bulkStoryId ||
      !availableStoriesForCurrentArticle.some((story) => story.storyId === bulkStoryId)
    ) {
      setBulkStoryId(availableStoriesForCurrentArticle[0]?.storyId ?? '');
    }
  }, [availableStoriesForCurrentArticle, bulkStoryId, currentArticle, currentReadiness?.targetStoryId]);

  useEffect(() => {
    if (currentRoles.length === 0) {
      setBulkRole('');
      return;
    }
    if (!bulkRole || !currentRoles.includes(bulkRole)) {
      setBulkRole(currentRoles[0] ?? '');
    }
  }, [bulkRole, currentRoles]);

  useEffect(() => {
    if (paragraphStyles.length > 0 && !paragraphStyles.some((s) => s.styleId === bulkParagraphStyleId)) {
      setBulkParagraphStyleId(paragraphStyles[0]!.styleId);
    }
  }, [bulkParagraphStyleId, paragraphStyles]);

  useEffect(() => {
    if (
      copyableSourceArticles.length > 0 &&
      !copyableSourceArticles.some((article) => article.articleId === copySourceArticleId)
    ) {
      setCopySourceArticleId(copyableSourceArticles[0]!.articleId);
    } else if (copyableSourceArticles.length === 0 && copySourceArticleId) {
      setCopySourceArticleId('');
    }
  }, [copySourceArticleId, copyableSourceArticles]);

  // Reset pagination when article, filters, or page size change
  useEffect(() => {
    setCol1Page(1);
    setCol2Page(1);
  }, [currentArticle?.articleId, blockSearch, roleFilter, statusFilter, pageSize]);

  useEffect(() => {
    setReviewBlockPages({});
  }, [reviewSearch, reviewRoleFilter, reviewStatusFilter, reviewPageSize]);

  const proposalInputsKey = useMemo(
    () =>
      buildComposerProposalInputsKey({
        mode,
        selectedArticleIds,
        sourceIdmlFileId,
        sourceHash: sourceIdml?.sha256,
        projectId,
        planId: plan.planId,
        planVersion: plan.version,
        articles: articleReadiness.map(({ article, compiledEntry, blocks }) => ({
          article,
          lossReportDigest: compiledEntry?.lossReportDigest ?? null,
          blocks,
        })),
        mappings,
        selectedArticleIdSet,
        emphasisMappingsByArticleId,
      }),
    [
      mode,
      selectedArticleIds,
      sourceIdmlFileId,
      sourceIdml?.sha256,
      projectId,
      plan.planId,
      plan.version,
      articleReadiness,
      mappings,
      selectedArticleIdSet,
      emphasisMappingsByArticleId,
    ]
  );

  useEffect(() => {
    setProposalDigest('');
    setConfirmedProposal(null);
    setConfirmedProposalInputsKey('');
    onConfirmationChange(false);
  }, [proposalInputsKey, onConfirmationChange]);

  useEffect(() => {
    const allowed = new Set(plannedRealArticles.map((article) => article.articleId));
    setSelectedArticleIds((previous) => {
      const next = previous.filter((articleId) => allowed.has(articleId));
      if (next.length === previous.length && next.every((id, idx) => id === previous[idx])) {
        return previous;
      }
      return next;
    });
  }, [plannedRealArticles]);

  const allTargetsDistinct = useMemo(
    () =>
      new Set(articleReadiness.map((item) => item.targetStoryId).filter(Boolean)).size ===
      articleReadiness.length,
    [articleReadiness]
  );
  const modeCountValid = mode === 'single' ? selectedArticles.length === 1 : selectedArticles.length >= 2;
  const allLossReportsLoaded =
    articleReadiness.length > 0 && articleReadiness.every((item) => Boolean(item.compiledEntry));
  const allReady =
    articleReadiness.length > 0 &&
    articleReadiness.every((item) => item.ready) &&
    allTargetsDistinct &&
    allLossReportsLoaded;
  const canCompose = Boolean(
    sourceIdml &&
      modeCountValid &&
      allReady &&
      confirmed &&
      proposalDigest &&
      confirmedProposalInputsKey === proposalInputsKey &&
      !digestPending &&
      !busy &&
      !disabled
  );

  const handleSeedFromPlan = () => {
    const seeded = seedMappingsFromPlan({
      plan,
      articles: plannedRealArticles,
      activeEditableStories,
      existingMappings: mappings,
    });
    onMappingsChange(seeded);
    setBulkFeedback("Sayı planındaki etkin Story hedefleri uygulandı.");
  };

  const updateEmphasisDirectStyle = (
    articleId: string,
    emphasisKey: BlockDirectEmphasisKey,
    value: string
  ) => {
    setEmphasisMappingsByArticleId((previous) => {
      const current = previous[articleId] ?? {};
      return {
        ...previous,
        [articleId]: {
          ...current,
          [emphasisKey]: value || null,
        },
      };
    });
  };

  const updateEmphasisNamedCharacterStyle = (
    articleId: string,
    styleName: string,
    value: string
  ) => {
    setEmphasisMappingsByArticleId((previous) => {
      const current = previous[articleId] ?? {};
      return {
        ...previous,
        [articleId]: {
          ...current,
          characterStyles: {
            ...(current.characterStyles ?? {}),
            [styleName]: value || null,
          },
        },
      };
    });
  };

  const handleBulkApplyStory = () => {
    if (!currentArticle || !bulkStoryId) return;
    onMappingsChange(applyBulkStoryToArticle(mappings, currentArticle, bulkStoryId));
    setBulkFeedback(
      `"${currentArticle.title}" makalesinin tüm bloklarına ${bulkStoryId} atandı.`
    );
  };

  const handleBulkApplyRoleStyle = () => {
    if (!currentArticle || !bulkRole || !bulkParagraphStyleId) return;
    onMappingsChange(
      applyBulkRoleStyleToArticle(
        mappings,
        currentArticle,
        bulkRole,
        bulkParagraphStyleId,
        bulkCharacterStyleId || null
      )
    );
    setBulkFeedback(`"${bulkRole}" rolündeki tüm bloklara toplu stil uygulandı.`);
  };

  const handleCopyRoleStyles = () => {
    if (!currentArticle || !copySourceArticleId) return;
    const sourceArticle = articlesById.get(copySourceArticleId);
    if (!sourceArticle) return;
    onMappingsChange(copyRoleStylesFromArticle(mappings, sourceArticle, currentArticle));
    setBulkFeedback(`"${sourceArticle.title}" rol stilleri bu makaleye kopyalandı.`);
  };

  const updateMapping = (
    article: StructuredArticle,
    block: (typeof currentBlocks)[number],
    field: 'storyId' | 'styleId' | 'characterStyleId',
    value: string
  ) => {
    onMappingsChange(
      updateMappingWithSync(mappings, article, block, field, value, autoSyncSiblings)
    );
  };

  const toggleArticle = (articleId: string, checked: boolean) => {
    const next = checked
      ? selectedArticleIds.includes(articleId)
        ? selectedArticleIds
        : [...selectedArticleIds, articleId]
      : selectedArticleIds.filter((id) => id !== articleId);
    setSelectedArticleIds(next);
    if (!next.includes(viewArticleId)) setViewArticleId(next[0] ?? '');
  };

  const buildProposal = async () => {
    if (
      !canCompose ||
      !confirmedProposal ||
      confirmedProposal.proposalDigest !== proposalDigest ||
      confirmedProposalInputsKey !== proposalInputsKey
    ) {
      return;
    }
    await onCompose(confirmedProposal);
  };

  const handleConfirm = async (checked: boolean) => {
    if (!checked) {
      setProposalDigest('');
      setConfirmedProposal(null);
      setConfirmedProposalInputsKey('');
      onConfirmationChange(false);
      return;
    }
    if (!sourceIdml || !modeCountValid || !allReady) return;
    setDigestPending(true);
    try {
      // Bind strictly to the exact lossReportDigest already displayed for user review;
      // never silently fetch an unseen digest during confirmation.
      const lossReportDigestsByArticleId = new Map<string, string>();
      for (const { article, compiledEntry } of articleReadiness) {
        if (!compiledEntry?.lossReportDigest) {
          throw new Error('Kayıp muhasebesi raporu görüntülenmeden onaylanamaz.');
        }
        lossReportDigestsByArticleId.set(article.articleId, compiledEntry.lossReportDigest);
      }
      // Store the exact proposal that this checkbox confirms; submit reuses its digest and idempotency key.
      const created = await buildIssueCompositionProposal({
        projectId,
        plan,
        sourceIdml,
        mode,
        articleReadiness,
        lossReportDigestsByArticleId,
        emphasisMappingsByArticleId,
      });
      setConfirmedProposal(created.request);
      setConfirmedProposalInputsKey(proposalInputsKey);
      setProposalDigest(created.digest);
      onConfirmationChange(true);
    } catch {
      setProposalDigest('');
      setConfirmedProposal(null);
      setConfirmedProposalInputsKey('');
      onConfirmationChange(false);
    } finally {
      setDigestPending(false);
    }
  };

  const statusIsSuccess = status === 'success';
  const plannedStorySeedCount = useMemo(
    () =>
      plan.articles.filter(
        (item) =>
          item.targetStoryId &&
          activeEditableStories.some((story) => story.storyId === item.targetStoryId)
      ).length,
    [activeEditableStories, plan.articles]
  );

  return (
    <section className="space-y-4" aria-labelledby="editable-composer-title">
      <header className="flex flex-col gap-2 border-b border-[#E7E2D8] pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="mb-1 text-xs uppercase tracking-widest text-[#9A3412] font-semibold">
            Düzenlenebilir sayı oluşturucu
          </p>
          <h2
            id="editable-composer-title"
            className="font-serif-editorial text-xl font-semibold text-[#1C1917]"
          >
            Tek kaynak IDML içinde çoklu makale eşlemesi
          </h2>
          <p className="mt-1 max-w-3xl text-sm text-[#57534E]">
            Özgün IDML ve DOCX dosyaları değişmeden kalır. Her makale ayrı etkin Story'ye atanır; tüm seçimler tek yapısal çıktı olarak doğrulanır.
          </p>
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          <span className="rounded border border-[#E7E2D8] bg-white px-2.5 py-1.5 font-medium text-[#57534E]">
            Yaklaşık yapısal IDML · Adobe InDesign renderı değildir
          </span>
          <span className="rounded border border-[#F59E0B]/40 bg-[#FFFBEB] px-2.5 py-1.5 font-medium text-[#92400E]">
            Native InDesign: {nativeDownloadUrl ? 'çıktı mevcut; doğrulanmış render değil' : 'NOT TESTED'}
          </span>
        </div>
      </header>

      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-12">
        {/* COLUMN 1: 1. Kaynak seçimi */}
        <section
          className={`${panelClass} space-y-3 p-4 xl:col-span-3`}
          aria-labelledby="composer-source-heading"
        >
          <div className="flex items-center justify-between border-b border-[#E7E2D8] pb-2">
            <h3
              id="composer-source-heading"
              className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]"
            >
              <FileText className="h-4 w-4 text-[#9A3412]" />
              1. Kaynak seçimi
            </h3>
            <span className="font-mono-tabular text-[11px] text-[#625C56]">
              {selectedArticles.length} / {plannedRealArticles.length} seçili
            </span>
          </div>

          <div className="space-y-1">
            <label className="block text-xs font-semibold text-[#57534E]" htmlFor="composer-idml">
              Tek kaynak IDML
            </label>
            <select
              id="composer-idml"
              className={inputClass}
              value={sourceIdmlFileId}
              onChange={(event) => onSourceIdmlFileIdChange(event.target.value)}
              disabled={busy || disabled}
            >
              {idmlSources.map((file) => (
                <option key={file.fileId} value={file.fileId}>
                  {file.originalName} · {file.sha256.slice(0, 12)}
                </option>
              ))}
            </select>
            <p className="break-all text-xs text-[#625C56]">
              Kaynak SHA-256:{' '}
              <code className="font-mono-tabular">{sourceIdml?.sha256 ?? 'kaynak seçilmedi'}</code>
            </p>
          </div>

          <fieldset className="space-y-2" disabled={busy || disabled}>
            <legend className="mb-1.5 text-xs font-semibold text-[#57534E]">
              Oluşturma kapsamı
            </legend>
            <label
              className={`flex cursor-pointer items-start gap-2 rounded border p-2 text-sm text-[#1C1917] ${
                mode === 'single'
                  ? 'border-[#9A3412] bg-white ring-1 ring-[#9A3412]/15'
                  : 'border-[#E7E2D8] bg-white'
              }`}
            >
              <input
                type="radio"
                name="composer-mode"
                checked={mode === 'single'}
                onChange={() => {
                  setMode('single');
                  setSelectedArticleIds((ids) => ids.slice(0, 1));
                }}
                className="mt-1 accent-[#9A3412]"
              />
              <span>
                <span className="block font-medium">Tek makale</span>
                <span className="block text-xs text-[#625C56]">Yalnızca seçili tekil Story çıktısı</span>
              </span>
            </label>
            <label
              className={`flex cursor-pointer items-start gap-2 rounded border p-2 text-sm text-[#1C1917] ${
                mode === 'issue'
                  ? 'border-[#9A3412] bg-white ring-1 ring-[#9A3412]/15'
                  : 'border-[#E7E2D8] bg-white'
              }`}
            >
              <input
                type="radio"
                name="composer-mode"
                checked={mode === 'issue'}
                onChange={() => setMode('issue')}
                className="mt-1 accent-[#9A3412]"
              />
              <span>
                <span className="block font-medium">Sayı oluşturma (en az iki makale)</span>
                <span className="block text-xs text-[#625C56]">Çoklu makale birleştirme ve indeksleme</span>
              </span>
            </label>
          </fieldset>

          <fieldset
            className="max-h-56 space-y-1 overflow-y-auto rounded border border-[#E7E2D8] bg-white p-2.5"
            disabled={busy || disabled}
          >
            <legend className="px-1 text-xs font-semibold text-[#57534E]">
              Sayı planındaki makaleler
            </legend>
            {plannedRealArticles.map((article) => {
              const readiness = readinessByArticleId.get(article.articleId);
              return (
                <label
                  key={article.articleId}
                  className="flex cursor-pointer items-start gap-2 rounded p-1.5 text-sm text-[#1C1917] hover:bg-[#FBF9F5]"
                >
                  <input
                    type="checkbox"
                    className="mt-1 accent-[#9A3412]"
                    checked={selectedArticleIdSet.has(article.articleId)}
                    onChange={(event) => toggleArticle(article.articleId, event.target.checked)}
                  />
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                    <span className="block font-medium leading-snug">{article.title}</span>
                    <span className="block font-mono-tabular text-xs text-[#625C56]">
                      {readiness?.targetStoryId || article.sourceFileName} · {article.segments.length} blok
                    </span>
                  </span>
                </label>
              );
            })}
            {plannedRealArticles.length === 0 && (
              <p className="text-sm text-[#625C56]">Sayı planında gerçek makale yok.</p>
            )}
          </fieldset>

          {!modeCountValid && (
            <p className="text-sm font-medium text-[#9A3412]">
              {mode === 'issue'
                ? 'Sayı oluşturmak için en az iki makale seçin.'
                : 'Tek makale modunda bir makale seçin.'}
            </p>
          )}

          {selectedArticles.length > 0 && (
            <div className="space-y-2.5 border-t border-[#E7E2D8] pt-3">
              <div className="space-y-1">
                <label
                  className="block text-xs font-semibold text-[#57534E]"
                  htmlFor="composer-current-article"
                >
                  Etkin makale
                </label>
                <select
                  id="composer-current-article"
                  className={inputClass}
                  value={currentArticle?.articleId ?? ''}
                  onChange={(event) => setViewArticleId(event.target.value)}
                >
                  {selectedArticles.map((article) => (
                    <option key={article.articleId} value={article.articleId}>
                      {article.title}
                    </option>
                  ))}
                </select>
              </div>

              {currentArticle && (
                <div className="space-y-2" aria-label={`${currentArticle.title} kaynak blokları`}>
                  <p className="break-all text-xs text-[#625C56]">
                    {currentBlocks.length} sıralı blok · DOCX SHA-256{' '}
                    <code className="font-mono-tabular">{currentArticle.sourceSha256.slice(0, 16)}…</code>
                  </p>

                  {/* Search & Role Filter */}
                  <div className="grid grid-cols-12 gap-1.5">
                    <div className="relative col-span-7">
                      <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#625C56]" />
                      <input
                        id="composer-col1-search"
                        aria-label="Blok ara"
                        type="search"
                        value={blockSearch}
                        onChange={(event) => setBlockSearch(event.target.value)}
                        placeholder="Blok ara..."
                        className={`${compactInputClass} pl-7`}
                      />
                    </div>
                    <div className="col-span-5">
                      <select
                        id="composer-col1-role"
                        aria-label="Kaynak blok rol filtresi"
                        value={roleFilter}
                        onChange={(event) => setRoleFilter(event.target.value)}
                        className={compactInputClass}
                      >
                        <option value="all">Tüm roller</option>
                        {currentRoles.map((role) => (
                          <option key={role} value={role}>
                            {role} ({currentRoleCounts.get(role) ?? 0})
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {/* Status Filter Pills */}
                  <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Kaynak blok durum filtresi">
                    {(
                      [
                        ['all', 'Tümü'],
                        ['unmapped', 'Eşlenmemiş'],
                        ['blocked', 'Engelli'],
                      ] as const
                    ).map(([value, label]) => {
                      const active = statusFilter === value;
                      return (
                        <button
                          key={value}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setStatusFilter(value)}
                          className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                            active
                              ? 'bg-[#1C1917] text-white'
                              : 'border border-[#D6CEBE] bg-white text-[#57534E] hover:bg-[#F5F2EC]'
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>

                  {/* Bounded Scrollable Source Block List */}
                  <div
                    className="max-h-[300px] space-y-2 overflow-y-auto pr-1"
                    tabIndex={0}
                    role="region"
                    aria-label={`${currentArticle.title} filtrelenmiş kaynak blokları`}
                  >
                    {col1Slice.items.map((block) => {
                      const blocked = blockIsBlocked(block);
                      const mapped = isBlockMapped(
                        block,
                        currentMappingByBlockId.get(block.sourceBlockId),
                        currentSkipPerBlockCharStyle
                      );
                      return (
                        <article
                          key={block.sourceBlockId}
                          className={`rounded border p-2.5 ${
                            blocked
                              ? 'border-[#F59E0B] border-l-4 bg-[#FFFBEB]'
                              : 'border-[#E7E2D8] bg-white'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <code className="font-mono-tabular text-xs font-medium text-[#57534E]">
                              {block.sourceBlockId} · #{block.orderIndex + 1}
                            </code>
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="rounded bg-[#F5F2EC] px-1.5 py-0.5 text-[11px] font-medium text-[#57534E]">
                                {block.role}
                              </span>
                              <span
                                className={`text-[11px] font-medium ${
                                  blocked
                                    ? 'text-[#9A3412]'
                                    : mapped
                                    ? 'text-[#15803D]'
                                    : 'text-[#625C56]'
                                }`}
                              >
                                {blocked ? 'Engelli' : mapped ? 'Eşlendi' : 'Eşlenmemiş'}
                              </span>
                              {(block.text.length > 280 || block.text.includes('\n')) && (
                                <button
                                  type="button"
                                  onClick={() => openBlockForInspection(block.sourceBlockId)}
                                  aria-label={`Tam metni incele — ${block.sourceBlockId}`}
                                  className="rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] font-semibold text-[#9A3412] hover:bg-[#FFF7ED] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
                                >
                                  Tam metni incele
                                </button>
                              )}
                            </div>
                          </div>
                          <p className="mt-1.5 line-clamp-2 whitespace-pre-wrap break-words text-xs text-[#1C1917]">
                            {block.text || '(Boş kaynak bloğu)'}
                          </p>
                          {(block.unsupportedFormattingFlags.length > 0 ||
                            block.revisions.length > 0 ||
                            block.referencedFootnoteIds.length > 0 ||
                            block.inlineFormatting.hasLinks) && (
                            <p className="mt-1.5 text-[11px] text-[#9A3412]">
                              Biçim bulguları: {block.unsupportedFormattingFlags.join(', ') || 'yok'} · değişiklik: {block.revisions.length} · dipnot: {block.referencedFootnoteIds.length} · bağlantı: {block.inlineFormatting.hasLinks ? 'var' : 'yok'}
                            </p>
                          )}
                        </article>
                      );
                    })}
                    {col1Slice.items.length === 0 && (
                      <p className="rounded border border-dashed border-[#D6CEBE] bg-white p-3 text-center text-xs text-[#625C56]">
                        Filtreye uyan kaynak bloğu bulunamadı.
                      </p>
                    )}
                  </div>

                  {inspectedBlock && currentArticle && (
                    <section className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-3" aria-label="Seçili kaynak bloğu">
                      <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <h4 className="text-xs font-semibold text-[#1C1917]">
                            Tam kaynak bloğu · <code className="font-mono-tabular">{inspectedBlock.sourceBlockId}</code>
                          </h4>
                          <p className="mt-1 text-[11px] text-[#625C56]">
                            {inspectedBlock.role}{inspectedBlock.styleName ? ` · ${inspectedBlock.styleName}` : ''} · {inspectedBlock.text.length} karakter
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => setInspectedSourceBlock(null)}
                          className="rounded border border-[#D6CEBE] bg-white px-2 py-1 text-[11px] font-semibold text-[#57534E] hover:bg-[#F3EFE6] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
                        >
                          Kapat
                        </button>
                      </div>
                      <div
                        data-testid="selected-block-detail-scroll"
                        role="region"
                        aria-label={`${currentArticle.title} · ${inspectedBlock.sourceBlockId} tam blok metni`}
                        tabIndex={0}
                        onKeyDown={handleDetailScrollKeys}
                        className="max-h-60 overflow-y-auto rounded border border-[#E7E2D8] bg-white p-3 text-sm leading-6 text-[#1C1917] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
                      >
                        <p className="whitespace-pre-wrap break-words">{inspectedBlock.text || '(Boş kaynak bloğu)'}</p>
                      </div>
                    </section>
                  )}

                  {/* Column 1 Pagination */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#E7E2D8] pt-2 text-xs">
                    <button
                      type="button"
                      disabled={col1Slice.page <= 1}
                      onClick={() => setCol1Page((p) => Math.max(1, p - 1))}
                      className="rounded border border-[#D6CEBE] bg-white px-2.5 py-1 font-medium text-[#1C1917] hover:bg-[#F5F2EC] disabled:opacity-40"
                    >
                      Önceki
                    </button>
                    <span className="font-mono-tabular text-[#57534E]">
                      Sayfa {col1Slice.page} / {col1Slice.totalPages}
                    </span>
                    <button
                      type="button"
                      disabled={col1Slice.page >= col1Slice.totalPages}
                      onClick={() => setCol1Page((p) => Math.min(col1Slice.totalPages, p + 1))}
                      className="rounded border border-[#D6CEBE] bg-white px-2.5 py-1 font-medium text-[#1C1917] hover:bg-[#F5F2EC] disabled:opacity-40"
                    >
                      Sonraki
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </section>

        {/* COLUMN 2: 2. Story ve stil eşlemeleri */}
        <section
          className={`${panelClass} space-y-3 p-4 xl:col-span-5`}
          aria-labelledby="composer-mapping-heading"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E7E2D8] pb-2">
            <h3
              id="composer-mapping-heading"
              className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]"
            >
              <Layers className="h-4 w-4 text-[#9A3412]" />
              2. Story ve stil eşlemeleri
            </h3>
            <span className="font-mono-tabular text-xs text-[#625C56]">
              {filteredCurrentBlocks.length} blok · Sayfa {col2Slice.page} / {col2Slice.totalPages}
            </span>
          </div>

          <p className="text-xs leading-5 text-[#57534E]">
            Her makalenin blokları aynı Story'ye gider; iki makale aynı Story'yi paylaşamaz. Yalnızca etkin ve güvenli belge Story'leri sunulur.
          </p>

          {/* Highlighted Bulk Mapping Toolbar */}
          {currentArticle && (
            <div
              className="space-y-3 rounded-lg border border-[#9A3412]/35 bg-white p-3.5 ring-1 ring-[#9A3412]/10"
              aria-label="Toplu Eşleme Araç Çubuğu"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <SlidersHorizontal className="h-4 w-4 text-[#9A3412]" />
                  <h4 className="text-xs font-semibold text-[#1C1917]">Toplu Eşleme Araç Çubuğu</h4>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleSeedFromPlan}
                    disabled={busy || disabled || plannedStorySeedCount === 0}
                    className="inline-flex items-center gap-1 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-1 text-[11px] font-medium text-[#1C1917] hover:bg-[#F5F2EC] disabled:opacity-50"
                  >
                    <Sparkles className="h-3 w-3 text-[#9A3412]" />
                    Plandan Story'leri doldur
                  </button>
                  <span className="rounded bg-[#FFF1EB] px-2 py-0.5 text-[11px] font-semibold text-[#9A3412]">
                    Hızlı İşlem
                  </span>
                </div>
              </div>

              {/* Bulk Control 1: Apply Story to all blocks of currentArticle */}
              <div className="space-y-1">
                <label
                  htmlFor="bulk-story-select"
                  className="block text-xs font-medium text-[#57534E]"
                >
                  Tüm bloklara Story uygula
                </label>
                <div className="flex items-center gap-2">
                  <select
                    id="bulk-story-select"
                    className={`${compactInputClass} flex-1 font-mono-tabular`}
                    value={bulkStoryId}
                    onChange={(event) => setBulkStoryId(event.target.value)}
                    disabled={busy || disabled || availableStoriesForCurrentArticle.length === 0}
                  >
                    <option value="">Öykü seçin</option>
                    {availableStoriesForCurrentArticle.map((story) => (
                      <option key={story.storyId} value={story.storyId}>
                        {story.storyTitle || story.storyId} · {story.storyId}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={handleBulkApplyStory}
                    disabled={busy || disabled || !bulkStoryId}
                    className="shrink-0 rounded bg-[#9A3412] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#7C2D12] disabled:opacity-50"
                  >
                    Story uygula
                  </button>
                </div>
              </div>

              {/* Bulk Control 2: Role-based bulk style apply */}
              <div className="space-y-1">
                <span className="block text-xs font-medium text-[#57534E]">
                  Rol bazlı toplu stil uygula
                </span>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                  <div className="sm:col-span-3">
                    <select
                      id="bulk-role-select"
                      aria-label="Toplu stil uygulanacak rol"
                      className={compactInputClass}
                      value={bulkRole}
                      onChange={(event) => setBulkRole(event.target.value)}
                      disabled={busy || disabled || currentRoles.length === 0}
                    >
                      {currentRoles.map((role) => (
                        <option key={role} value={role}>
                          {role} ({currentRoleCounts.get(role) ?? 0})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="sm:col-span-4">
                    <select
                      id="bulk-paragraph-style-select"
                      aria-label="Toplu paragraf stili"
                      className={`${compactInputClass} font-mono-tabular`}
                      value={bulkParagraphStyleId}
                      onChange={(event) => setBulkParagraphStyleId(event.target.value)}
                      disabled={busy || disabled || paragraphStyles.length === 0}
                    >
                      <option value="">Paragraf stili seçin</option>
                      {paragraphStyles.map((style) => (
                        <option key={style.styleId} value={style.styleId}>
                          {style.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="sm:col-span-3">
                    <select
                      id="bulk-character-style-select"
                      aria-label="Toplu karakter stili"
                      className={`${compactInputClass} font-mono-tabular`}
                      value={bulkCharacterStyleId}
                      onChange={(event) => setBulkCharacterStyleId(event.target.value)}
                      disabled={busy || disabled}
                    >
                      <option value="">[Yok]</option>
                      {characterStyles.map((style) => (
                        <option key={style.styleId} value={style.styleId}>
                          {style.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="sm:col-span-2">
                    <button
                      type="button"
                      aria-label="Rol bazlı toplu stil uygula"
                      onClick={handleBulkApplyRoleStyle}
                      disabled={busy || disabled || !bulkRole || !bulkParagraphStyleId}
                      className="w-full whitespace-nowrap rounded bg-[#9A3412] px-2 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#7C2D12] disabled:opacity-50"
                    >
                      Uygula
                    </button>
                  </div>
                </div>
              </div>

              {/* Bulk Control 3: Copy role styles from another article + Auto-sync toggle */}
              <div className="flex flex-col gap-2.5 border-t border-[#E7E2D8] pt-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    id="bulk-copy-source-article"
                    aria-label="Rol stilleri kopyalanacak kaynak makale"
                    className={`${compactInputClass} min-w-[10rem] flex-1`}
                    value={copySourceArticleId}
                    onChange={(event) => setCopySourceArticleId(event.target.value)}
                    disabled={busy || disabled || copyableSourceArticles.length === 0}
                  >
                    {copyableSourceArticles.length === 0 ? (
                      <option value="">Kopyalanacak eşlenmiş makale yok</option>
                    ) : (
                      copyableSourceArticles.map((article) => (
                        <option key={article.articleId} value={article.articleId}>
                          {article.title}
                        </option>
                      ))
                    )}
                  </select>
                  <button
                    type="button"
                    onClick={handleCopyRoleStyles}
                    disabled={busy || disabled || !copySourceArticleId}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2.5 py-1.5 text-xs font-medium text-[#1C1917] hover:bg-[#F5F2EC] disabled:opacity-50"
                  >
                    <Copy className="h-3.5 w-3.5 text-[#57534E]" />
                    Başka makaleden rol stillerini kopyala
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex cursor-pointer items-center gap-2 select-none">
                    <button
                      id="composer-auto-sync-toggle"
                      type="button"
                      role="switch"
                      aria-checked={autoSyncSiblings}
                      disabled={busy || disabled}
                      onClick={() => setAutoSyncSiblings((current) => !current)}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                        autoSyncSiblings ? 'bg-[#9A3412]' : 'bg-[#D6CEBE]'
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                          autoSyncSiblings ? 'translate-x-5' : 'translate-x-0.5'
                        }`}
                      />
                    </button>
                    <span className="text-xs font-medium text-[#1C1917]">
                      Aynı makale ve rolü otomatik eşitle
                    </span>
                  </label>
                  {bulkFeedback && (
                    <span className="text-[11px] font-medium text-[#15803D]" role="status">
                      {bulkFeedback}
                    </span>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Column 2 Filter & Page Size Controls */}
          {currentArticle && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#E7E2D8] bg-white px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-[#57534E]">Filtre:</span>
                <select
                  id="composer-col2-role"
                  aria-label="Eşleme listesi rol filtresi"
                  value={roleFilter}
                  onChange={(event) => setRoleFilter(event.target.value)}
                  className="rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-1 text-xs text-[#1C1917]"
                >
                  <option value="all">Tüm roller ({currentBlocks.length})</option>
                  {currentRoles.map((role) => (
                    <option key={role} value={role}>
                      {role} ({currentRoleCounts.get(role) ?? 0})
                    </option>
                  ))}
                </select>
                <select
                  id="composer-col2-status"
                  aria-label="Eşleme listesi durum filtresi"
                  value={statusFilter}
                  onChange={(event) =>
                    setStatusFilter(event.target.value as ComposerBlockStatusFilter)
                  }
                  className="rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-1 text-xs text-[#1C1917]"
                >
                  <option value="all">Tüm durumlar</option>
                  <option value="mapped">Eşlenmiş</option>
                  <option value="unmapped">Eşlenmemiş</option>
                  <option value="blocked">Engelli</option>
                </select>
                <select
                  id="composer-page-size"
                  aria-label="Sayfa başına blok sayısı"
                  value={pageSize}
                  onChange={(event) => setPageSize(Number(event.target.value) as ComposerPageSize)}
                  className="rounded border border-[#D6CEBE] bg-[#FBF9F5] px-2 py-1 text-xs text-[#1C1917]"
                >
                  <option value={25}>25 / sayfa</option>
                  <option value={50}>50 / sayfa</option>
                </select>
              </div>
              <span className="font-mono-tabular text-[#625C56]">
                {col2Slice.items.length} / {filteredCurrentBlocks.length} gösteriliyor
              </span>
            </div>
          )}

          {/* Paginated Per-Block Mapping Cards in Bounded Scroll Container */}
          {currentArticle && (
            <div
              className="max-h-[36rem] space-y-2.5 overflow-y-auto pr-1"
              tabIndex={0}
              role="region"
              aria-label="Sayfalanmış blok eşleme kartları"
            >
              {col2Slice.items.map((block) => {
                const mapping = currentMappingByBlockId.get(block.sourceBlockId);
                const blocked = blockIsBlocked(block);
                const mapped = isBlockMapped(block, mapping, currentSkipPerBlockCharStyle);
                const needsCharStyle = blockNeedsCharacterStyle(block);
                const roleSummary = currentRoleSummaryByRole.get(block.role);
                const hasAmbiguousEmphasis = Boolean(roleSummary?.hasAmbiguousDirectEmphasis);
                const ambiguityCovered =
                  roleSummary && currentEmphasisRequirements
                    ? isRoleAmbiguityCoveredByEmphasisMappings(
                        roleSummary,
                        currentEmphasisRequirements,
                        currentSanitizedEmphasis
                      )
                    : !hasAmbiguousEmphasis;
                const showPerBlockCharStyle =
                  needsCharStyle &&
                  !hasAmbiguousEmphasis &&
                  !currentEmphasisRequirements?.hasPartialInlineFormatting;
                return (
                  <fieldset
                    key={block.sourceBlockId}
                    className={`space-y-2 rounded-lg border bg-white p-3 ${
                      blocked ? 'border-[#F59E0B] bg-[#FFFBEB]' : 'border-[#E7E2D8]'
                    }`}
                    disabled={blocked || busy || disabled}
                  >
                    <legend className="sr-only">
                      {block.sourceBlockId} · {block.role}
                    </legend>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono-tabular text-xs font-semibold text-[#1C1917]">
                          {block.sourceBlockId}
                        </span>
                        <span className="rounded bg-[#F5F2EC] px-2 py-0.5 text-[11px] font-medium text-[#57534E]">
                          {block.role}
                        </span>
                      </div>
                      <span
                        className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-semibold ${
                          blocked
                            ? 'bg-[#FEF3C7] text-[#92400E]'
                            : mapped
                            ? 'bg-[#DCFCE7] text-[#15803D]'
                            : 'bg-[#F5F2EC] text-[#57534E]'
                        }`}
                      >
                        {blocked ? 'Engelli' : mapped ? 'Eşlendi' : 'Eşlenmemiş'}
                      </span>
                    </div>
                    <p className="line-clamp-2 text-xs text-[#57534E]">
                      {block.text || '(Boş kaynak bloğu)'}
                    </p>
                    <div className={`grid grid-cols-1 gap-2 border-t border-[#E7E2D8] pt-2 ${showPerBlockCharStyle ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}`}>
                      <div>
                        <label
                          className="mb-1 block text-[11px] font-medium text-[#57534E]"
                          htmlFor={`story-${currentArticle.articleId}-${block.sourceBlockId}`}
                        >
                          Etkin Story
                        </label>
                        <select
                          id={`story-${currentArticle.articleId}-${block.sourceBlockId}`}
                          className={`${compactInputClass} font-mono-tabular`}
                          value={mapping?.storyId ?? ''}
                          onChange={(event) =>
                            updateMapping(currentArticle, block, 'storyId', event.target.value)
                          }
                        >
                          <option value="">Öykü seçin</option>
                          {availableStoriesForCurrentArticle.map((story) => (
                            <option key={story.storyId} value={story.storyId}>
                              {story.storyTitle || story.storyId} · {story.storyId}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label
                          className="mb-1 block text-[11px] font-medium text-[#57534E]"
                          htmlFor={`style-${currentArticle.articleId}-${block.sourceBlockId}`}
                        >
                          Mevcut paragraf stili
                        </label>
                        <select
                          id={`style-${currentArticle.articleId}-${block.sourceBlockId}`}
                          className={`${compactInputClass} font-mono-tabular`}
                          value={mapping?.styleId ?? ''}
                          onChange={(event) =>
                            updateMapping(currentArticle, block, 'styleId', event.target.value)
                          }
                        >
                          <option value="">Stil seçilmedi</option>
                          {paragraphStyles.map((style) => (
                            <option key={style.styleId} value={style.styleId}>
                              {style.name}
                            </option>
                          ))}
                        </select>
                      </div>
                      {showPerBlockCharStyle && (
                        <div>
                          <label
                            className="mb-1 block text-[11px] font-medium text-[#57534E]"
                            htmlFor={`char-${currentArticle.articleId}-${block.sourceBlockId}`}
                          >
                            Mevcut karakter stili
                          </label>
                          <select
                            id={`char-${currentArticle.articleId}-${block.sourceBlockId}`}
                            className={`${compactInputClass} font-mono-tabular`}
                            value={mapping?.characterStyleId ?? ''}
                            onChange={(event) =>
                              updateMapping(
                                currentArticle,
                                block,
                                'characterStyleId',
                                event.target.value
                              )
                            }
                          >
                            <option value="">Stil seçilmedi</option>
                            {characterStyles.map((style) => (
                              <option key={style.styleId} value={style.styleId}>
                                {style.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}
                    </div>
                    {hasAmbiguousEmphasis && !ambiguityCovered && roleSummary && (
                      <p className="text-xs font-medium text-[#9A3412]">
                        Aynı rolde birden fazla farklı doğrudan vurgu (
                        {roleSummary.distinctEmphasisKeys.join(', ')}) tek karakter stiline eşlenemez. Aşağıdaki makale düzeyi vurgu eşlemesi kartından her vurguyu eşleyin.
                      </p>
                    )}
                    {hasAmbiguousEmphasis && ambiguityCovered && roleSummary && (
                      <p className="text-xs font-medium text-[#15803D]">
                        Karışık doğrudan vurgular ({roleSummary.distinctEmphasisKeys.join(', ')}) makale düzeyi vurgu eşlemesiyle karşılandı.
                      </p>
                    )}
                    {blocked && (
                      <p className="text-xs font-medium text-[#9A3412]">
                        Bu blok desteklenmiyor veya editoryal inceleme bekliyor. Oluşturma reddedilir.
                      </p>
                    )}
                  </fieldset>
                );
              })}
              {col2Slice.items.length === 0 && (
                <p className="rounded border border-dashed border-[#D6CEBE] bg-white p-4 text-center text-xs text-[#625C56]">
                  Seçili filtrelere uyan blok bulunamadı.
                </p>
              )}
            </div>
          )}

          {currentArticle &&
            currentEmphasisRequirements &&
            (currentEmphasisRequirements.directEmphasis.length > 0 ||
              currentEmphasisRequirements.namedCharacterStyles.length > 0) && (
              <fieldset
                data-testid="article-emphasis-mapping-card"
                className={`space-y-3 rounded-lg border bg-white p-3.5 ${
                  (currentReadiness?.missingEmphasisCount ?? 0) > 0
                    ? 'border-[#9A3412]/70'
                    : 'border-[#E7E2D8]'
                }`}
                disabled={busy || disabled}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <legend className="text-sm font-semibold text-[#1C1917]">
                    Makale düzeyi satır içi vurgu ve karakter stilleri
                  </legend>
                  <span
                    className={`rounded px-2 py-0.5 font-mono-tabular text-xs font-semibold ${
                      (currentReadiness?.missingEmphasisCount ?? 0) > 0
                        ? 'bg-[#FFEDD5] text-[#9A3412]'
                        : 'bg-[#DCFCE7] text-[#15803D]'
                    }`}
                  >
                    {(currentReadiness?.missingEmphasisCount ?? 0) > 0
                      ? `${currentReadiness?.missingEmphasisCount} eksik vurgu eşlemesi`
                      : 'Vurgu eşlemeleri hazır'}
                  </span>
                </div>
                <p className="text-xs leading-5 text-[#57534E]">
                  Derlenmiş DOCX koşularında gözlenen doğrudan vurgular ve adlandırılmış DOCX karakter stilleri her koşuya ayrı IDML karakter stili olarak uygulanır.
                </p>

                {currentEmphasisRequirements.directEmphasis.map((item) => {
                  const selectId = `emphasis-${currentArticle.articleId}-${item.key}`;
                  const selectedValue =
                    emphasisMappingsByArticleId[currentArticle.articleId]?.[item.key] ?? '';
                  return (
                    <div key={item.key} className="space-y-1 border-t border-[#E7E2D8]/70 pt-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="text-xs font-medium text-[#1C1917]" htmlFor={selectId}>
                          {formatDirectEmphasisLabel(item.key)}
                        </label>
                        <div className="flex items-center gap-1.5">
                          {item.hasPartialInlineBlocks && (
                            <span className="rounded bg-[#FFEDD5] px-1.5 py-0.5 text-[11px] font-medium text-[#9A3412]">
                              satır içi
                            </span>
                          )}
                          <span className="rounded bg-[#F3EFE6] px-2 py-0.5 font-mono-tabular text-[11px] text-[#57534E]">
                            {item.blockCount} blok
                          </span>
                        </div>
                      </div>
                      <select
                        id={selectId}
                        data-emphasis-key={item.key}
                        className={inputClass}
                        value={selectedValue}
                        onChange={(event) =>
                          updateEmphasisDirectStyle(
                            currentArticle.articleId,
                            item.key,
                            event.target.value
                          )
                        }
                      >
                        <option value="">Karakter stili seçilmedi</option>
                        {characterStyles.map((style) => (
                          <option key={style.styleId} value={style.styleId}>
                            {style.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                })}

                {currentEmphasisRequirements.namedCharacterStyles.map((item, styleIndex) => {
                  const selectId = `named-char-style-${currentArticle.articleId}-${styleIndex}`;
                  const selectedValue =
                    emphasisMappingsByArticleId[currentArticle.articleId]?.characterStyles?.[
                      item.styleName
                    ] ?? '';
                  return (
                    <div key={item.styleName} className="space-y-1 border-t border-[#E7E2D8]/70 pt-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="text-xs font-medium text-[#1C1917]" htmlFor={selectId}>
                          DOCX karakter stili: <code className="font-mono-tabular">{item.styleName}</code>
                        </label>
                        <span className="rounded bg-[#F3EFE6] px-2 py-0.5 font-mono-tabular text-[11px] text-[#57534E]">
                          {item.blockCount} blok
                        </span>
                      </div>
                      <select
                        id={selectId}
                        data-docx-character-style={item.styleName}
                        className={inputClass}
                        value={selectedValue}
                        onChange={(event) =>
                          updateEmphasisNamedCharacterStyle(
                            currentArticle.articleId,
                            item.styleName,
                            event.target.value
                          )
                        }
                      >
                        <option value="">Karakter stili seçilmedi</option>
                        {characterStyles.map((style) => (
                          <option key={style.styleId} value={style.styleId}>
                            {style.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                })}
              </fieldset>
            )}

          {/* Column 2 Pagination Footer */}
          {currentArticle && filteredCurrentBlocks.length > 0 && (
            <div className="flex items-center justify-center gap-4 rounded border border-[#E7E2D8] bg-white px-4 py-2 text-xs">
              <button
                type="button"
                disabled={col2Slice.page <= 1}
                onClick={() => setCol2Page((p) => Math.max(1, p - 1))}
                className="font-medium text-[#57534E] hover:text-[#1C1917] disabled:opacity-40"
              >
                Önceki
              </button>
              <span className="text-[#D6CEBE]">·</span>
              <span className="font-mono-tabular font-semibold text-[#1C1917]">
                {col2Slice.page} / {col2Slice.totalPages}
              </span>
              <span className="text-[#D6CEBE]">·</span>
              <button
                type="button"
                disabled={col2Slice.page >= col2Slice.totalPages}
                onClick={() => setCol2Page((p) => Math.min(col2Slice.totalPages, p + 1))}
                className="font-medium text-[#9A3412] hover:underline disabled:opacity-40"
              >
                Sonraki
              </button>
            </div>
          )}

          {activeEditableStories.length === 0 && (
            <p className="rounded border border-[#F59E0B] bg-[#FFFBEB] p-3 text-sm text-[#57534E]">
              Etkin, güvenle düzenlenebilir Story bulunamadı.
            </p>
          )}
        </section>

        {/* COLUMN 3: 3. Tam teklif incelemesi */}
        <section
          className={`${panelClass} space-y-3 p-4 xl:col-span-4`}
          aria-labelledby="composer-review-heading"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E7E2D8] pb-2">
            <h3
              id="composer-review-heading"
              className="flex items-center gap-2 text-sm font-semibold text-[#1C1917]"
            >
              <ShieldCheck className="h-4 w-4 text-[#9A3412]" />
              3. Tam teklif incelemesi
            </h3>
            <span className="font-mono-tabular text-xs text-[#625C56]">
              {selectedArticles.length} makale · {totalSelectedBlocks} blok
            </span>
          </div>

          <p className="rounded border border-[#E7E2D8] bg-white p-2.5 text-xs leading-5 text-[#57534E]">
            {mode === 'single' ? 'Tek makale taslağı' : 'Sayı düzeyinde çoklu makale taslağı'} · plan sürümü {plan.version} · {selectedArticles.length} makale. Her makale için rol-stil özeti ve genişletilebilir sayfalanmış blok listesi aşağıda sunulur.
          </p>

          {/* Column 3 Filter Bar */}
          <div className="grid grid-cols-12 gap-2 rounded border border-[#E7E2D8] bg-white p-2">
            <div className="relative col-span-7">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#625C56]" />
              <input
                id="composer-col3-search"
                aria-label="Teklif incelemesinde ara"
                type="search"
                value={reviewSearch}
                onChange={(event) => setReviewSearch(event.target.value)}
                placeholder="Teklifte ara..."
                className={`${compactInputClass} pl-7`}
              />
            </div>
            <div className="col-span-5">
              <select
                aria-label="Teklif incelemesi rol filtresi"
                value={reviewRoleFilter}
                onChange={(event) => setReviewRoleFilter(event.target.value)}
                className={compactInputClass}
              >
                <option value="all">Tüm roller</option>
                {allReviewRoles.map((role) => (
                  <option key={role} value={role}>
                    {role}
                  </option>
                ))}
              </select>
            </div>
            <div className="col-span-7">
              <select
                aria-label="Teklif incelemesi durum filtresi"
                value={reviewStatusFilter}
                onChange={(event) =>
                  setReviewStatusFilter(event.target.value as ComposerBlockStatusFilter)
                }
                className={compactInputClass}
              >
                <option value="all">Tüm durumlar</option>
                <option value="unmapped">Eşlenmemiş</option>
                <option value="blocked">Engelli</option>
              </select>
            </div>
            <div className="col-span-5">
              <select
                aria-label="Teklif incelemesi sayfa boyutu"
                value={reviewPageSize}
                onChange={(event) =>
                  setReviewPageSize(Number(event.target.value) as ComposerPageSize)
                }
                className={compactInputClass}
              >
                <option value={25}>25 / sayfa</option>
                <option value={50}>50 / sayfa</option>
              </select>
            </div>
          </div>

          {/* Bounded Scrollable Article Review Cards */}
          <div
            className="max-h-[34rem] space-y-3 overflow-y-auto pr-1"
            role="region"
            aria-label="Tüm blok ve stil eşlemeleri"
            tabIndex={0}
          >
            {reviewArticleSlice.items.map((readiness) => {
              const {
                article,
                compiledEntry,
                compiledError,
                lossReportUnsupported,
                blocks,
                mappingByBlockId,
                roleSummaries,
                emphasisRequirements,
                targetStoryId,
                ready,
                blockedCount,
                unmappedCount,
                missingEmphasisCount,
                ambiguousEmphasisRolesCount,
              } = readiness;
              const isExpanded = Boolean(expandedReviewArticles[article.articleId]);
              const targetStory = targetStoryId ? storiesById.get(targetStoryId) : undefined;
              const sanitizedEmphasis = sanitizeEmphasisStyleMappings(
                emphasisMappingsByArticleId[article.articleId]
              );
              const hasEmphasisSummary =
                emphasisRequirements.directEmphasis.length > 0 ||
                emphasisRequirements.namedCharacterStyles.length > 0 ||
                Boolean(sanitizedEmphasis);
              const lossReport = compiledEntry?.lossReport;
              const lossDigest = compiledEntry?.lossReportDigest;

              const filteredReviewBlocks = isExpanded
                ? filterComposerBlocks(
                    blocks,
                    mappingByBlockId,
                    {
                      role: reviewRoleFilter,
                      status: reviewStatusFilter,
                      search: reviewSearch,
                    },
                    emphasisRequirements.requiresEmphasisMappings
                  )
                : [];
              const articleBlockPage = reviewBlockPages[article.articleId] ?? 1;
              const blockSlice = isExpanded
                ? paginateItems(filteredReviewBlocks, articleBlockPage, reviewPageSize)
                : null;

              return (
                <article
                  key={article.articleId}
                  className="space-y-2.5 rounded-lg border border-[#E7E2D8] bg-white p-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h4 className="text-sm font-semibold text-[#1C1917] [overflow-wrap:anywhere]">
                        {article.title}
                      </h4>
                      <p className="font-mono-tabular text-xs text-[#625C56]">
                        {targetStory?.storyTitle || targetStoryId || 'Story seçilmedi'}
                      </p>
                    </div>
                    <span
                      className={`shrink-0 rounded px-2 py-0.5 text-[11px] font-semibold ${
                        ready
                          ? 'bg-[#DCFCE7] text-[#15803D]'
                          : 'bg-[#FFF1EB] text-[#9A3412]'
                      }`}
                    >
                      {ready
                        ? 'Eşleme hazır'
                        : lossReportUnsupported
                        ? 'Desteklenmeyen DOCX yapısı'
                        : !compiledEntry
                        ? 'Kayıp raporu bekleniyor'
                        : blockedCount > 0
                        ? `${blockedCount} engelli / ${unmappedCount} eksik`
                        : ambiguousEmphasisRolesCount > 0
                        ? 'Desteklenmeyen karışık vurgu'
                        : missingEmphasisCount > 0 && unmappedCount > 0
                        ? `${unmappedCount} eksik / ${missingEmphasisCount} eksik vurgu`
                        : missingEmphasisCount > 0
                        ? `${missingEmphasisCount} eksik vurgu eşlemesi`
                        : `${blockedCount} engelli / ${unmappedCount} eksik`}
                    </span>
                  </div>

                  <p className="break-all text-[11px] text-[#625C56]">
                    DOCX {article.sourceFileId} · SHA-256{' '}
                    <code className="font-mono-tabular">{article.sourceSha256.slice(0, 16)}…</code>
                  </p>

                  <div
                    className={`rounded border p-2.5 text-xs ${
                      lossReportUnsupported || compiledError
                        ? 'border-[#F59E0B] bg-[#FFFBEB]'
                        : 'border-[#E7E2D8] bg-[#FBF9F5]'
                    }`}
                    aria-label={`${article.title} kayıp muhasebesi raporu`}
                  >
                    <p className="font-semibold text-[#1C1917]">Kayıp muhasebesi raporu</p>
                    {compiledError ? (
                      <p className="mt-1 text-[#9A3412]">Kayıp raporu yüklenemedi: {compiledError}</p>
                    ) : !lossReport || !lossDigest ? (
                      <p className="mt-1 text-[#57534E]">Derlenmiş kayıp muhasebesi raporu yükleniyor…</p>
                    ) : (
                      <>
                        <p className="mt-1 text-[#57534E]">
                          Genel durum:{' '}
                          <strong className="font-mono-tabular text-[#1C1917]">
                            {lossReport.overallDisposition}
                          </strong>
                          {' · '}Bloklar: {lossReport.summary.supportedBlocks}/
                          {lossReport.summary.totalSourceBlocks} desteklenen
                          {lossReport.summary.reviewRequiredBlocks > 0
                            ? `, ${lossReport.summary.reviewRequiredBlocks} inceleme gerekli`
                            : ''}
                          {lossReport.summary.unsupportedBlocks > 0
                            ? `, ${lossReport.summary.unsupportedBlocks} desteklenmeyen`
                            : ''}
                          {' · '}Karakterler: {lossReport.summary.preservedCharacters}/
                          {lossReport.summary.totalCharacters} korunan
                        </p>
                        <p className="mt-1 text-[#57534E]">
                          Yapılar: tablo {lossReport.summary.tableCount} · dipnot{' '}
                          {lossReport.summary.footnoteCount} · sonnot {lossReport.summary.endnoteCount} ·
                          medya {lossReport.summary.mediaAssetCount} · alan{' '}
                          {lossReport.summary.fieldReferenceCount}
                        </p>
                        <p className="mt-1 break-all text-[#57534E]">
                          Kayıp raporu SHA-256:{' '}
                          <code className="font-mono-tabular text-[#1C1917]">{lossDigest}</code>
                        </p>
                        {lossReport.findings.length === 0 ? (
                          <p className="mt-1 text-[#15803D]">Kayıp veya inceleme bulgusu yok (0 bulgu).</p>
                        ) : (
                          <ul className="mt-1.5 space-y-1 border-t border-[#E7E2D8] pt-1.5">
                            {lossReport.findings.map((finding, findingIndex) => (
                              <li
                                key={`${finding.sourcePath}:${finding.blockId ?? 'doc'}:${finding.construct}:${findingIndex}`}
                                className="text-[#57534E]"
                              >
                                <span className="font-mono-tabular font-semibold text-[#9A3412]">
                                  [{finding.disposition}]
                                </span>{' '}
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

                  {/* Role-to-Style Summary Table */}
                  <div className="overflow-hidden rounded border border-[#E7E2D8]">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead className="bg-[#F5F2EC] text-[11px] text-[#57534E]">
                        <tr>
                          <th className="px-2 py-1 font-semibold">Rol</th>
                          <th className="px-2 py-1 font-semibold">Stil</th>
                          <th className="px-2 py-1 text-right font-semibold">Blok</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#E7E2D8] font-mono-tabular text-[11px] text-[#1C1917]">
                        {roleSummaries.map((summary) => {
                          const pStyle = summary.paragraphStyleId
                            ? stylesById.get(summary.paragraphStyleId)
                            : undefined;
                          const cStyle = summary.characterStyleId
                            ? stylesById.get(summary.characterStyleId)
                            : undefined;
                          const ambiguityCovered = isRoleAmbiguityCoveredByEmphasisMappings(
                            summary,
                            emphasisRequirements,
                            sanitizedEmphasis
                          );
                          return (
                            <tr key={summary.role}>
                              <td className="px-2 py-1">{summary.role}</td>
                              <td className="px-2 py-1">
                                {summary.hasAmbiguousDirectEmphasis ? (
                                  ambiguityCovered ? (
                                    <span>
                                      {pStyle?.name ?? 'Atanmadı'} · makale vurgu eşlemesi (
                                      {summary.distinctEmphasisKeys.join(', ')})
                                    </span>
                                  ) : (
                                    <span className="text-[#9A3412]">
                                      {pStyle?.name ?? 'Atanmadı'} · desteklenmeyen karışık vurgu (
                                      {summary.distinctEmphasisKeys.join(', ')})
                                    </span>
                                  )
                                ) : !summary.consistent ? (
                                  <span className="text-[#9A3412]">Tutarsız stil</span>
                                ) : emphasisRequirements.hasPartialInlineFormatting &&
                                  summary.characterStyleBlockCount > 0 ? (
                                  <>
                                    {pStyle?.name ?? 'Atanmadı'} · makale vurgu eşlemesi
                                  </>
                                ) : pStyle && summary.mixedCharacterStyleBlocks ? (
                                  <>
                                    {pStyle.name} (düz{' '}
                                    {summary.blockCount - summary.characterStyleBlockCount} · vurgulu{' '}
                                    {summary.characterStyleBlockCount}: +{' '}
                                    {cStyle?.name ?? 'atanmadı'})
                                  </>
                                ) : pStyle ? (
                                  <>
                                    {pStyle.name}
                                    {cStyle ? ` + ${cStyle.name}` : ''}
                                  </>
                                ) : (
                                  <span className="text-[#625C56]">Atanmadı</span>
                                )}
                              </td>
                              <td className="px-2 py-1 text-right">{summary.blockCount}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  {hasEmphasisSummary && (
                    <div className="rounded border border-[#E7E2D8] bg-[#FBF9F5] p-2.5">
                      <p className="mb-1.5 text-xs font-semibold text-[#1C1917]">
                        Makale vurgu ve karakter stili eşlemeleri
                      </p>
                      <table className="w-full border-collapse text-left text-xs">
                        <thead>
                          <tr className="border-b border-[#E7E2D8] text-[#625C56]">
                            <th className="py-1 font-medium">Vurgu / DOCX karakter stili</th>
                            <th className="py-1 font-medium">IDML karakter stili</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#E7E2D8]/60 font-mono-tabular text-[#1C1917]">
                          {emphasisRequirements.directEmphasis.map((item) => {
                            const mappedId = sanitizedEmphasis?.[item.key];
                            const mappedStyle = mappedId ? stylesById.get(mappedId) : undefined;
                            return (
                              <tr key={`review-direct-${item.key}`}>
                                <td className="py-1 pr-2 text-[#57534E]">
                                  {formatDirectEmphasisLabel(item.key)} ({item.blockCount} blok)
                                </td>
                                <td className="py-1 break-words">
                                  {mappedStyle?.name ?? mappedId ?? 'atanmadı'}
                                </td>
                              </tr>
                            );
                          })}
                          {emphasisRequirements.namedCharacterStyles.map((item) => {
                            const mappedId = sanitizedEmphasis?.characterStyles?.[item.styleName];
                            const mappedStyle = mappedId ? stylesById.get(mappedId) : undefined;
                            return (
                              <tr key={`review-named-${item.styleName}`}>
                                <td className="py-1 pr-2 text-[#57534E]">
                                  DOCX: {item.styleName} ({item.blockCount} blok)
                                </td>
                                <td className="py-1 break-words">
                                  {mappedStyle?.name ?? mappedId ?? 'atanmadı'}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}

                  <button
                    type="button"
                    aria-expanded={isExpanded}
                    onClick={() =>
                      setExpandedReviewArticles((prev) => ({
                        ...prev,
                        [article.articleId]: !prev[article.articleId],
                      }))
                    }
                    className="inline-flex items-center gap-1 text-xs font-medium text-[#9A3412] hover:underline"
                  >
                    {isExpanded ? (
                      <>
                        <ChevronUp className="h-3.5 w-3.5" />
                        Blokları daralt
                      </>
                    ) : (
                      <>
                        <ChevronDown className="h-3.5 w-3.5" />
                        Blokları genişlet ({blocks.length})
                      </>
                    )}
                  </button>

                  {isExpanded && blockSlice && (
                    <div className="space-y-2 border-t border-[#E7E2D8] pt-2">
                      <ol className="space-y-2">
                        {blockSlice.items.map((block) => {
                          const mapping = mappingByBlockId.get(block.sourceBlockId);
                          const story = mapping?.storyId
                            ? storiesById.get(mapping.storyId)
                            : undefined;
                          const style = mapping?.styleId
                            ? stylesById.get(mapping.styleId)
                            : undefined;
                          const effectiveCharStyleId = resolveBlockEffectiveCharacterStyleId(
                            block,
                            mapping
                          );
                          const charStyle = effectiveCharStyleId
                            ? stylesById.get(effectiveCharStyleId)
                            : undefined;
                          return (
                            <li
                              key={block.sourceBlockId}
                              className="border-t border-[#E7E2D8] pt-1.5 text-xs first:border-t-0 first:pt-0"
                            >
                              <p className="font-mono-tabular text-[11px] text-[#57534E]">
                                {block.orderIndex + 1}. {block.sourceBlockId} · {block.role} ·{' '}
                                {block.preservationStatus}
                              </p>
                              <p className="mt-0.5 line-clamp-2 whitespace-pre-wrap break-words text-xs text-[#1C1917]">
                                {block.text || '(Boş blok)'}
                              </p>
                              <p className="mt-0.5 text-[11px] text-[#57534E]">
                                Story: {story?.storyTitle || story?.storyId || 'atanmadı'} · paragraf stili:{' '}
                                {style?.name || 'atanmadı'}
                                {blockNeedsCharacterStyle(block)
                                  ? ` · karakter stili: ${charStyle?.name || 'atanmadı'}`
                                  : ''}
                              </p>
                            </li>
                          );
                        })}
                        {blockSlice.items.length === 0 && (
                          <li className="text-xs text-[#625C56]">
                            Filtreye uyan blok bulunamadı.
                          </li>
                        )}
                      </ol>
                      {blockSlice.totalPages > 1 && (
                        <div className="flex items-center justify-between border-t border-[#E7E2D8] pt-1.5 text-[11px]">
                          <button
                            type="button"
                            disabled={blockSlice.page <= 1}
                            onClick={() =>
                              setReviewBlockPages((prev) => ({
                                ...prev,
                                [article.articleId]: Math.max(1, blockSlice.page - 1),
                              }))
                            }
                            className="font-medium text-[#57534E] hover:text-[#1C1917] disabled:opacity-40"
                          >
                            Önceki
                          </button>
                          <span className="font-mono-tabular text-[#57534E]">
                            Sayfa {blockSlice.page} / {blockSlice.totalPages}
                          </span>
                          <button
                            type="button"
                            disabled={blockSlice.page >= blockSlice.totalPages}
                            onClick={() =>
                              setReviewBlockPages((prev) => ({
                                ...prev,
                                [article.articleId]: Math.min(
                                  blockSlice.totalPages,
                                  blockSlice.page + 1
                                ),
                              }))
                            }
                            className="font-medium text-[#9A3412] hover:underline disabled:opacity-40"
                          >
                            Sonraki
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>

          {/* Review Article Pagination */}
          {reviewArticleSlice.totalPages > 1 && (
            <div className="flex items-center justify-between px-1 text-xs text-[#57534E]">
              <button
                type="button"
                disabled={reviewArticleSlice.page <= 1}
                onClick={() => setReviewArticlePage((p) => Math.max(1, p - 1))}
                className="font-medium hover:text-[#1C1917] disabled:opacity-40"
              >
                Önceki makaleler
              </button>
              <span className="font-mono-tabular">
                Sayfa {reviewArticleSlice.page} / {reviewArticleSlice.totalPages}
              </span>
              <button
                type="button"
                disabled={reviewArticleSlice.page >= reviewArticleSlice.totalPages}
                onClick={() =>
                  setReviewArticlePage((p) => Math.min(reviewArticleSlice.totalPages, p + 1))
                }
                className="font-medium text-[#9A3412] hover:underline disabled:opacity-40"
              >
                Sonraki makaleler
              </button>
            </div>
          )}

          {!allTargetsDistinct && articleReadiness.length > 1 && (
            <p className="text-sm font-medium text-[#9A3412]">
              Her makaleye farklı etkin Story atanmalıdır.
            </p>
          )}
          {!articleReadiness.every((item) => item.roleStylesConsistent) && (
            <p className="text-sm font-medium text-[#9A3412]">
              Aynı editoryal rol için her makalede tek tutarlı stil eşlemesi kullanın.
            </p>
          )}

          <label className="flex cursor-pointer items-start gap-2 rounded border border-[#E7E2D8] bg-white p-3 text-sm text-[#1C1917]">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 accent-[#9A3412] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
              checked={confirmed}
              onChange={(event) => void handleConfirm(event.target.checked)}
              disabled={!allReady || !modeCountValid || !sourceIdml || disabled || busy || digestPending}
            />
            <span>
              {digestPending
                ? 'Teklif özeti hazırlanıyor…'
                : 'Yukarıdaki tüm kaynakları, kayıp muhasebesi raporlarını ve SHA-256 özetlerini, sıralı blokları, Story ve stil eşlemelerini inceledim; tam teklifi onaylıyorum.'}
            </span>
          </label>

          {proposalDigest && confirmed && (
            <p className="break-all rounded border border-[#E7E2D8] bg-white px-2.5 py-2 text-xs text-[#57534E]">
              Onaylanan teklif SHA-256: <code className="font-mono-tabular">{proposalDigest}</code>
            </p>
          )}

          <button
            type="button"
            onClick={() => void buildProposal()}
            disabled={!canCompose}
            className="flex w-full items-center justify-center gap-2 rounded bg-[#1C1917] px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#292524] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Layers className="h-4 w-4" aria-hidden="true" />
            )}
            {busy
              ? 'Tek yapısal çıktı hazırlanıyor…'
              : mode === 'single'
              ? 'Tek makale taslağı oluştur'
              : 'Tek sayı çıktısı oluştur'}
          </button>

          <div
            role="status"
            aria-live="polite"
            aria-busy={busy}
            className="min-h-6 text-sm [overflow-wrap:anywhere]"
          >
            {status === 'loading' && (
              <span className="text-[#57534E]">Tek işlem ve tek yapısal çıktı hazırlanıyor.</span>
            )}
            {status === 'refused' && (
              <span className="flex gap-2 text-[#9A3412]">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                İşlem reddedildi{statusMessage ? `: ${statusMessage}` : '.'}
              </span>
            )}
            {status === 'error' && (
              <span className="flex gap-2 text-[#9A3412]">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                Oluşturma başarısız{statusMessage ? `: ${statusMessage}` : '.'}
              </span>
            )}
            {statusIsSuccess && (
              <span className="flex gap-2 text-[#15803D]">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                {mode === 'single' ? 'Tek makale yapısal taslağı' : 'Sayı düzeyinde yapısal taslak'} ve QC tamamlandı{statusMessage ? `: ${statusMessage}` : '.'} Native InDesign durumu: doğrulanmadı.
              </span>
            )}
          </div>

          {statusIsSuccess && structuralDownloadUrl && (
            <a
              className="inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
              href={structuralDownloadUrl}
              download
            >
              <Download className="h-4 w-4" />
              Tek IDML çıktısını indir
            </a>
          )}
          {statusIsSuccess && qcDownloadUrl && (
            <a
              className="ml-2 inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
              href={qcDownloadUrl}
              download
            >
              Tek QC raporunu indir
            </a>
          )}
          {statusIsSuccess && nativeDownloadUrl && (
            <a
              className="ml-2 inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
              href={nativeDownloadUrl}
              download
            >
              Native çıktı indir
            </a>
          )}
          {statusIsSuccess && !nativeDownloadUrl && (
            <p className="text-xs text-[#625C56]">
              Native InDesign renderı: NOT TESTED. İndirilebilir dosya yaklaşık yapısal IDML taslağıdır.
            </p>
          )}
        </section>
      </div>
    </section>
  );
};
