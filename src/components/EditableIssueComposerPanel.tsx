import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, type CompiledManuscriptResponse } from '../lib/api.ts';
import {
  type CompiledManuscriptCompositionContract,
  type ContentSegment,
  type IdmlStoryRecord,
  type IdmlStyleRecord,
  type IssueCompositionRequest,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { buildComposerMappingContextKey } from './composerEmphasisPalette.ts';
import {
  type BlockDirectEmphasisKey,
  blockIsBlocked,
  buildProposalInputsKey,
  clearArticleCharacterStyleOverride,
  clearArticleDirectEmphasisOverride,
  COMPOSER_BLOCKS_PER_PAGE,
  type ComposerArticleMappings,
  computeOtherArticleStoryIds,
  createEmptyIssueEmphasisPalette,
  createSignedIssueCompositionRequest,
  evaluateArticleReadiness,
  filterArticleBlocks,
  getActiveEditableStories,
  type IssueEmphasisPaletteState,
  seedArticleMappings,
  setArticleCharacterStyleOverride,
  setArticleDirectEmphasisOverride,
  summarizeArticleRoles,
  summarizeArticleStyleGroups,
  summarizeIssueEmphasisRequirements,
} from './composerModel.ts';
import { EditableIssueComposerSourceColumn } from './EditableIssueComposerSourceColumn.tsx';
import { EditableIssueComposerMappingColumn } from './EditableIssueComposerMappingColumn.tsx';
import { EditableIssueComposerReviewColumn } from './EditableIssueComposerReviewColumn.tsx';

export interface EditableIssueComposerPanelProps {
  projectId: string;
  plan: VersionedIssuePlan;
  idmlSources: UploadedFileRecord[];
  sourceIdmlFileId: string;
  onSourceIdmlFileIdChange: (fileId: string) => void;
  articles: StructuredArticle[];
  activeStories: IdmlStoryRecord[];
  styles: IdmlStyleRecord[];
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
const panelClass = 'rounded-md border border-[#E7E2D8] bg-[#FBF9F5]';

function getInitialSelectedArticleIds(articles: StructuredArticle[], plan: VersionedIssuePlan): string[] {
  const nonSampleIds = new Set(articles.filter((article) => !article.isSampleData).map((article) => article.articleId));
  const planned = plan.articles
    .filter((item) => !item.reviewRequired && nonSampleIds.has(item.articleId))
    .map((item) => item.articleId);
  if (planned.length > 0) return planned;
  return plan.articles
    .map((item) => item.articleId)
    .filter((id) => nonSampleIds.has(id))
    .slice(0, 1);
}

const EditableIssueComposerPanelInner: React.FC<EditableIssueComposerPanelProps> = (props) => {
  const {
    projectId,
    plan,
    idmlSources,
    sourceIdmlFileId,
    onSourceIdmlFileIdChange,
    articles,
    activeStories,
    styles,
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

  const activeEditableStories = useMemo(() => getActiveEditableStories(activeStories), [activeStories]);
  const activeEditableStoryIds = useMemo(
    () => new Set(activeEditableStories.map((story) => story.storyId)),
    [activeEditableStories]
  );

  const plannedArticleIds = useMemo(
    () => new Set(plan.articles.map((item) => item.articleId)),
    [plan.articles]
  );
  const planByArticleId = useMemo(
    () => new Map(plan.articles.map((item) => [item.articleId, item])),
    [plan.articles]
  );
  const articlesById = useMemo(
    () => new Map(articles.map((article) => [article.articleId, article])),
    [articles]
  );
  const storiesById = useMemo(
    () => new Map(activeStories.map((story) => [story.storyId, story])),
    [activeStories]
  );
  const stylesById = useMemo(
    () => new Map(styles.map((style) => [style.styleId, style])),
    [styles]
  );
  const paragraphStyles = useMemo(
    () => styles.filter((style) => style.kind === 'paragraph'),
    [styles]
  );
  const characterStyles = useMemo(
    () => styles.filter((style) => style.kind === 'character'),
    [styles]
  );
  const plannedNonSampleArticles = useMemo(
    () => articles.filter((article) => !article.isSampleData && plannedArticleIds.has(article.articleId)),
    [articles, plannedArticleIds]
  );

  const [mode, setMode] = useState<'single' | 'issue'>('issue');
  const [selectedArticleIds, setSelectedArticleIds] = useState<string[]>(() =>
    getInitialSelectedArticleIds(articles, plan)
  );
  const [viewArticleId, setViewArticleId] = useState<string>(() => selectedArticleIds[0] ?? '');
  const [articleMappings, setArticleMappings] = useState<ComposerArticleMappings>(() =>
    seedArticleMappings({
      selectedArticleIds,
      plan,
      sourceIdmlFileId,
      activeEditableStoryIds,
    })
  );
  const [issueEmphasisPalette, setIssueEmphasisPalette] = useState<IssueEmphasisPaletteState>(() =>
    createEmptyIssueEmphasisPalette()
  );

  // Column 1 block inspection filters & pagination
  const [blockSearch, setBlockSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [blockedOnly, setBlockedOnly] = useState(false);
  const [visibleBlockCount, setVisibleBlockCount] = useState(COMPOSER_BLOCKS_PER_PAGE);
  const [inspectedSourceBlock, setInspectedSourceBlock] = useState<{
    projectId: string;
    sourceIdmlFileId: string;
    articleId: string;
    sourceBlockId: string;
    blockSearch: string;
    roleFilter: string;
    blockedOnly: boolean;
  } | null>(null);

  // Column 3 collapsible per-article block inspector pagination
  const [expandedArticleBlocks, setExpandedArticleBlocks] = useState<Record<string, number>>({});

  // Proposal confirmation state
  const [proposalDigest, setProposalDigest] = useState('');
  const [confirmedProposal, setConfirmedProposal] = useState<IssueCompositionRequest | null>(null);
  const [confirmedProposalInputsKey, setConfirmedProposalInputsKey] = useState('');
  const [digestPending, setDigestPending] = useState(false);
  const [compiledReportsByKey, setCompiledReportsByKey] = useState<Record<string, CompiledManuscriptResponse>>({});
  const [compiledErrorsByKey, setCompiledErrorsByKey] = useState<Record<string, string>>({});

  const confirmedRef = useRef(confirmed);
  confirmedRef.current = confirmed;
  const mountedRef = useRef(true);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // Keep selectedArticleIds constrained to non-sample planned articles when plan or articles update.
  useEffect(() => {
    const allowed = new Set(plannedNonSampleArticles.map((article) => article.articleId));
    setSelectedArticleIds((previous) => {
      const filtered = previous.filter((articleId) => allowed.has(articleId));
      return filtered.length === previous.length ? previous : filtered;
    });
  }, [plannedNonSampleArticles]);

  // Seed newly selected articles or prune stories that are no longer active/editable.
  useEffect(() => {
    setArticleMappings((previous) => {
      let needsUpdate = false;
      for (const articleId of selectedArticleIds) {
        const entry = previous[articleId];
        if (!entry) {
          needsUpdate = true;
          break;
        }
        if (entry.targetStoryId && !activeEditableStoryIds.has(entry.targetStoryId)) {
          needsUpdate = true;
          break;
        }
      }
      if (!needsUpdate) return previous;
      return seedArticleMappings({
        selectedArticleIds,
        plan,
        sourceIdmlFileId,
        activeEditableStoryIds,
        existingMappings: previous,
      });
    });
  }, [selectedArticleIds, plan, sourceIdmlFileId, activeEditableStoryIds]);

  const sourceIdml = useMemo(
    () => idmlSources.find((file) => file.fileId === sourceIdmlFileId),
    [idmlSources, sourceIdmlFileId]
  );

  const selectedArticles = useMemo(
    () =>
      selectedArticleIds
        .map((id) => articlesById.get(id))
        .filter((article): article is StructuredArticle => Boolean(article)),
    [selectedArticleIds, articlesById]
  );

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
    () => selectedArticles.find((article) => article.articleId === viewArticleId) ?? selectedArticles[0],
    [selectedArticles, viewArticleId]
  );

  const sortedBlocksByArticleId = useMemo(() => {
    const map = new Map<string, ContentSegment[]>();
    for (const article of selectedArticles) {
      map.set(
        article.articleId,
        [...article.segments].sort((a, b) => a.orderIndex - b.orderIndex)
      );
    }
    return map;
  }, [selectedArticles]);

  const roleSummariesByArticleId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof summarizeArticleRoles>>();
    for (const article of selectedArticles) {
      const blocks = sortedBlocksByArticleId.get(article.articleId) ?? [];
      map.set(article.articleId, summarizeArticleRoles(blocks));
    }
    return map;
  }, [selectedArticles, sortedBlocksByArticleId]);

  const styleGroupsByArticleId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof summarizeArticleStyleGroups>>();
    for (const article of selectedArticles) {
      const blocks = sortedBlocksByArticleId.get(article.articleId) ?? [];
      map.set(article.articleId, summarizeArticleStyleGroups(blocks));
    }
    return map;
  }, [selectedArticles, sortedBlocksByArticleId]);

  const currentBlocks = useMemo(
    () => (currentArticle ? sortedBlocksByArticleId.get(currentArticle.articleId) ?? [] : []),
    [currentArticle, sortedBlocksByArticleId]
  );

  const currentRoleSummaries = useMemo(
    () => (currentArticle ? roleSummariesByArticleId.get(currentArticle.articleId) ?? [] : []),
    [currentArticle, roleSummariesByArticleId]
  );

  const currentStyleGroups = useMemo(
    () => (currentArticle ? styleGroupsByArticleId.get(currentArticle.articleId) ?? [] : []),
    [currentArticle, styleGroupsByArticleId]
  );

  const currentBlockedCount = useMemo(
    () => currentRoleSummaries.reduce((sum, item) => sum + item.blockedCount, 0),
    [currentRoleSummaries]
  );

  const filteredCurrentBlocks = useMemo(
    () => filterArticleBlocks(currentBlocks, { searchQuery: blockSearch, roleFilter, blockedOnly }),
    [currentBlocks, blockSearch, roleFilter, blockedOnly]
  );

  const visibleCurrentBlocks = useMemo(
    () => filteredCurrentBlocks.slice(0, visibleBlockCount),
    [filteredCurrentBlocks, visibleBlockCount]
  );

  const inspectedBlock =
    inspectedSourceBlock?.projectId === projectId &&
    inspectedSourceBlock.sourceIdmlFileId === sourceIdmlFileId &&
    inspectedSourceBlock.articleId === currentArticle?.articleId &&
    inspectedSourceBlock.blockSearch === blockSearch &&
    inspectedSourceBlock.roleFilter === roleFilter &&
    inspectedSourceBlock.blockedOnly === blockedOnly
      ? filteredCurrentBlocks.find((block) => block.sourceBlockId === inspectedSourceBlock.sourceBlockId) ?? null
      : null;

  const openBlockForInspection = (sourceBlockId: string) => {
    setInspectedSourceBlock({
      projectId,
      sourceIdmlFileId,
      articleId: currentArticle!.articleId,
      sourceBlockId,
      blockSearch,
      roleFilter,
      blockedOnly,
    });
  };

  const handleDetailScrollKeys = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    const pageStep = Math.max(1, element.clientHeight - 32);
    if (event.key === 'PageDown' || event.key === 'PageUp' || event.key === 'Home' || event.key === 'End' || event.key === ' ') {
      event.preventDefault();
      if (event.key === 'Home') element.scrollTop = 0;
      else if (event.key === 'End') element.scrollTop = element.scrollHeight;
      else {
        const direction = event.key === 'PageUp' || (event.key === ' ' && event.shiftKey) ? -1 : 1;
        element.scrollTop += direction * pageStep;
      }
    }
  };

  // Reset pagination when switching active article or changing Column 1 filters.
  useEffect(() => {
    setVisibleBlockCount(COMPOSER_BLOCKS_PER_PAGE);
  }, [currentArticle?.articleId, blockSearch, roleFilter, blockedOnly]);

  // Reset roleFilter if the active article does not contain the currently selected role.
  useEffect(() => {
    if (roleFilter !== 'all' && !currentRoleSummaries.some((summary) => summary.role === roleFilter)) {
      setRoleFilter('all');
    }
  }, [currentRoleSummaries, roleFilter]);

  const otherArticleStoryIds = useMemo(
    () => computeOtherArticleStoryIds(selectedArticleIds, currentArticle?.articleId, articleMappings),
    [selectedArticleIds, currentArticle?.articleId, articleMappings]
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

  const issueEmphasisRequirements = useMemo(
    () =>
      summarizeIssueEmphasisRequirements({
        selectedArticles,
        sortedBlocksByArticleId,
        styleGroupsByArticleId,
        compiledContractsByArticleId,
      }),
    [selectedArticles, sortedBlocksByArticleId, styleGroupsByArticleId, compiledContractsByArticleId]
  );

  const articleReadiness = useMemo(
    () =>
      evaluateArticleReadiness({
        selectedArticles,
        sortedBlocksByArticleId,
        roleSummariesByArticleId,
        styleGroupsByArticleId,
        compiledContractsByArticleId,
        issueEmphasisPalette,
        articleMappings,
        activeEditableStoryIds,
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
      sortedBlocksByArticleId,
      roleSummariesByArticleId,
      styleGroupsByArticleId,
      compiledContractsByArticleId,
      issueEmphasisPalette,
      articleMappings,
      activeEditableStoryIds,
      projectId,
      compiledReportsByKey,
      compiledErrorsByKey,
    ]
  );

  const totalSelectedBlocks = useMemo(
    () => articleReadiness.reduce((sum, item) => sum + item.blocks.length, 0),
    [articleReadiness]
  );

  const readyArticleCount = useMemo(
    () => articleReadiness.filter((item) => item.ready).length,
    [articleReadiness]
  );

  const allTargetsDistinct = useMemo(
    () => new Set(articleReadiness.map((item) => item.targetStoryId).filter(Boolean)).size === articleReadiness.length,
    [articleReadiness]
  );

  const modeCountValid = mode === 'single' ? selectedArticles.length === 1 : selectedArticles.length >= 2;
  const allLossReportsLoaded =
    articleReadiness.length > 0 && articleReadiness.every((item) => Boolean(item.compiledEntry));
  const allReady =
    articleReadiness.length > 0 &&
    readyArticleCount === articleReadiness.length &&
    allTargetsDistinct &&
    allLossReportsLoaded;
  const busy = status === 'loading';

  const proposalInputsKey = useMemo(
    () =>
      buildProposalInputsKey({
        mode,
        selectedArticleIds,
        sourceIdmlFileId,
        sourceHash: sourceIdml?.sha256,
        projectId,
        planId: plan.planId,
        planVersion: plan.version,
        articles: articleReadiness.map(
          ({ article, compiledEntry, blocks, styleGroups, targetStoryId, resolvedEmphasis }) => ({
            article,
            lossReportDigest: compiledEntry?.lossReportDigest ?? null,
            blocks,
            styleGroups,
            targetStoryId,
            resolvedEmphasis,
          })
        ),
        articleMappings,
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
      articleMappings,
    ]
  );

  useEffect(() => {
    setProposalDigest('');
    setConfirmedProposal(null);
    setConfirmedProposalInputsKey('');
    if (confirmedRef.current) {
      onConfirmationChange(false);
    }
  }, [proposalInputsKey, onConfirmationChange]);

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

  const updateArticleStory = (articleId: string, targetStoryId: string) => {
    const planStoryId = planByArticleId.get(articleId)?.targetStoryId ?? '';
    setArticleMappings((previous) => {
      const current = previous[articleId];
      return {
        ...previous,
        [articleId]: {
          targetStoryId,
          seededFromPlan: Boolean(targetStoryId && targetStoryId === planStoryId && current?.seededFromPlan),
          roleStyles: current?.roleStyles ?? {},
          ...(current?.emphasisOverrides ? { emphasisOverrides: current.emphasisOverrides } : {}),
          ...(current?.emphasisStyleMappings ? { emphasisStyleMappings: current.emphasisStyleMappings } : {}),
        },
      };
    });
  };

  const updateIssueDirectEmphasis = (key: BlockDirectEmphasisKey, value: string) => {
    setIssueEmphasisPalette((previous) => ({
      ...previous,
      direct: {
        ...previous.direct,
        [key]: value || null,
      },
    }));
  };

  const updateIssueCharacterStyleEmphasis = (styleName: string, value: string) => {
    setIssueEmphasisPalette((previous) => ({
      ...previous,
      characterStyles: {
        ...previous.characterStyles,
        [styleName]: value || null,
      },
    }));
  };

  const toggleArticleDirectEmphasisOverride = (
    articleId: string,
    key: BlockDirectEmphasisKey,
    enabled: boolean
  ) => {
    setArticleMappings((previous) =>
      enabled
        ? setArticleDirectEmphasisOverride(previous, articleId, key, issueEmphasisPalette.direct[key] ?? null)
        : clearArticleDirectEmphasisOverride(previous, articleId, key)
    );
  };

  const updateArticleDirectEmphasisOverride = (
    articleId: string,
    key: BlockDirectEmphasisKey,
    value: string
  ) => {
    setArticleMappings((previous) =>
      setArticleDirectEmphasisOverride(previous, articleId, key, value || null)
    );
  };

  const toggleArticleCharacterStyleOverride = (
    articleId: string,
    styleName: string,
    enabled: boolean
  ) => {
    setArticleMappings((previous) =>
      enabled
        ? setArticleCharacterStyleOverride(
            previous,
            articleId,
            styleName,
            issueEmphasisPalette.characterStyles[styleName] ?? null
          )
        : clearArticleCharacterStyleOverride(previous, articleId, styleName)
    );
  };

  const updateArticleCharacterStyleOverride = (
    articleId: string,
    styleName: string,
    value: string
  ) => {
    setArticleMappings((previous) =>
      setArticleCharacterStyleOverride(previous, articleId, styleName, value || null)
    );
  };

  const updateRoleStyle = (
    articleId: string,
    role: string,
    field: 'paragraphStyleId' | 'characterStyleId',
    value: string
  ) => {
    setArticleMappings((previous) => {
      const current = previous[articleId] ?? {
        targetStoryId: '',
        seededFromPlan: false,
        roleStyles: {},
      };
      const currentRole = current.roleStyles[role] ?? {
        paragraphStyleId: null,
        characterStyleId: null,
      };
      return {
        ...previous,
        [articleId]: {
          ...current,
          roleStyles: {
            ...current.roleStyles,
            [role]: {
              ...currentRole,
              [field]: value || null,
            },
          },
        },
      };
    });
  };

  const toggleArticle = (articleId: string, checked: boolean) => {
    const next = checked
      ? selectedArticleIds.includes(articleId)
        ? selectedArticleIds
        : [...selectedArticleIds, articleId]
      : selectedArticleIds.filter((id) => id !== articleId);
    setSelectedArticleIds(next);
    if (!next.includes(viewArticleId)) {
      setViewArticleId(next[0] ?? '');
    }
  };

  const toggleExpandedArticleBlocks = (articleId: string) => {
    setExpandedArticleBlocks((previous) => {
      if (previous[articleId]) {
        const next = { ...previous };
        delete next[articleId];
        return next;
      }
      return {
        ...previous,
        [articleId]: COMPOSER_BLOCKS_PER_PAGE,
      };
    });
  };

  const loadMoreExpandedArticleBlocks = (articleId: string) => {
    setExpandedArticleBlocks((previous) => ({
      ...previous,
      [articleId]: (previous[articleId] ?? COMPOSER_BLOCKS_PER_PAGE) + COMPOSER_BLOCKS_PER_PAGE,
    }));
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
      const created = await createSignedIssueCompositionRequest({
        projectId,
        sourceIdml,
        plan,
        mode,
        articleReadiness,
        articleMappings,
        issueEmphasisPalette,
        compiledContractsByArticleId,
        lossReportDigestsByArticleId,
      });
      if (!mountedRef.current) return;
      setConfirmedProposal(created.request);
      setConfirmedProposalInputsKey(proposalInputsKey);
      setProposalDigest(created.digest);
      onConfirmationChange(true);
    } catch {
      if (!mountedRef.current) return;
      setProposalDigest('');
      setConfirmedProposal(null);
      setConfirmedProposalInputsKey('');
      onConfirmationChange(false);
    } finally {
      if (mountedRef.current) setDigestPending(false);
    }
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

  const currentArticleMapping = currentArticle ? articleMappings[currentArticle.articleId] : undefined;
  const currentArticleReadiness = useMemo(
    () =>
      currentArticle
        ? articleReadiness.find((item) => item.article.articleId === currentArticle.articleId)
        : undefined,
    [articleReadiness, currentArticle]
  );
  const currentArticleEmphasisRequirements = currentArticle
    ? issueEmphasisRequirements.byArticleId.get(currentArticle.articleId)
    : undefined;
  const hasIssueEmphasisRequirements =
    issueEmphasisRequirements.directEmphasisKeys.length > 0 ||
    issueEmphasisRequirements.characterStyles.length > 0;
  const currentTargetStoryId =
    currentArticleMapping?.targetStoryId && activeEditableStoryIds.has(currentArticleMapping.targetStoryId)
      ? currentArticleMapping.targetStoryId
      : '';

  return (
    <section className="space-y-4" aria-labelledby="editable-composer-title">
      <header className="flex flex-col gap-2 border-b border-[#E7E2D8] pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="mb-1 text-xs uppercase tracking-widest text-[#625C56]">Düzenlenebilir sayı oluşturucu</p>
          <h2 id="editable-composer-title" className="font-serif-editorial text-xl font-semibold text-[#1C1917]">
            Tek kaynak IDML içinde çoklu makale eşlemesi
          </h2>
          <p className="mt-1 max-w-3xl text-sm text-[#57534E]">
            Özgün IDML ve DOCX dosyaları değişmeden kalır. Her makale ayrı etkin Story&apos;ye atanır; her editoryal rol tek kez stillendirilir.
          </p>
        </div>
        <div className="flex flex-wrap gap-2 text-xs">
          <span className="rounded border border-[#E7E2D8] bg-white px-2.5 py-1.5 font-medium text-[#57534E]">
            Yaklaşık yapısal IDML · Adobe InDesign renderı değildir
          </span>
          <span className="rounded border border-[#F59E0B] bg-[#FFFBEB] px-2.5 py-1.5 font-mono-tabular font-medium text-[#92400E]">
            Native InDesign: {nativeDownloadUrl ? 'çıktı mevcut; doğrulanmış render değil' : 'NOT TESTED'}
          </span>
        </div>
      </header>

      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-3">
        <EditableIssueComposerSourceColumn
          panelClass={panelClass}
          inputClass={inputClass}
          busy={busy}
          disabled={disabled}
          idmlSources={idmlSources}
          sourceIdmlFileId={sourceIdmlFileId}
          sourceIdml={sourceIdml}
          onSourceIdmlFileIdChange={onSourceIdmlFileIdChange}
          mode={mode}
          onModeChange={(nextMode) => {
            setMode(nextMode);
            if (nextMode === 'single') {
              setSelectedArticleIds((ids) => ids.slice(0, 1));
            }
          }}
          plannedNonSampleArticles={plannedNonSampleArticles}
          selectedArticleIds={selectedArticleIds}
          selectedArticles={selectedArticles}
          totalSelectedBlocks={totalSelectedBlocks}
          articleMappings={articleMappings}
          planByArticleId={planByArticleId}
          onToggleArticle={toggleArticle}
          modeCountValid={modeCountValid}
          currentArticle={currentArticle}
          onViewArticleIdChange={setViewArticleId}
          blockSearch={blockSearch}
          onBlockSearchChange={setBlockSearch}
          roleFilter={roleFilter}
          onRoleFilterChange={setRoleFilter}
          currentRoleSummaries={currentRoleSummaries}
          blockedOnly={blockedOnly}
          onBlockedOnlyChange={setBlockedOnly}
          currentBlockedCount={currentBlockedCount}
          visibleCurrentBlocks={visibleCurrentBlocks}
          filteredCurrentBlocks={filteredCurrentBlocks}
          inspectedBlock={inspectedBlock}
          onOpenBlockForInspection={openBlockForInspection}
          onCloseInspectedBlock={() => setInspectedSourceBlock(null)}
          onDetailScrollKeys={handleDetailScrollKeys}
          onLoadMoreBlocks={() => setVisibleBlockCount((count) => count + COMPOSER_BLOCKS_PER_PAGE)}
        />

        <EditableIssueComposerMappingColumn
          panelClass={panelClass}
          inputClass={inputClass}
          busy={busy}
          disabled={disabled}
          currentArticle={currentArticle}
          currentArticleMapping={currentArticleMapping}
          currentArticleReadiness={currentArticleReadiness}
          currentArticleEmphasisRequirements={currentArticleEmphasisRequirements}
          hasIssueEmphasisRequirements={hasIssueEmphasisRequirements}
          issueEmphasisRequirements={issueEmphasisRequirements}
          issueEmphasisPalette={issueEmphasisPalette}
          paragraphStyles={paragraphStyles}
          characterStyles={characterStyles}
          stylesById={stylesById}
          currentTargetStoryId={currentTargetStoryId}
          availableStoriesForCurrentArticle={availableStoriesForCurrentArticle}
          activeEditableStories={activeEditableStories}
          currentStyleGroups={currentStyleGroups}
          currentRoleSummaries={currentRoleSummaries}
          currentBlocks={currentBlocks}
          onUpdateIssueDirectEmphasis={updateIssueDirectEmphasis}
          onUpdateIssueCharacterStyleEmphasis={updateIssueCharacterStyleEmphasis}
          onToggleArticleDirectEmphasisOverride={toggleArticleDirectEmphasisOverride}
          onUpdateArticleDirectEmphasisOverride={updateArticleDirectEmphasisOverride}
          onToggleArticleCharacterStyleOverride={toggleArticleCharacterStyleOverride}
          onUpdateArticleCharacterStyleOverride={updateArticleCharacterStyleOverride}
          onUpdateArticleStory={updateArticleStory}
          onUpdateRoleStyle={updateRoleStyle}
        />

        <EditableIssueComposerReviewColumn
          panelClass={panelClass}
          mode={mode}
          plan={plan}
          selectedArticles={selectedArticles}
          articleReadiness={articleReadiness}
          readyArticleCount={readyArticleCount}
          allReady={allReady}
          allTargetsDistinct={allTargetsDistinct}
          storiesById={storiesById}
          stylesById={stylesById}
          articleMappings={articleMappings}
          expandedArticleBlocks={expandedArticleBlocks}
          onToggleExpandedArticleBlocks={toggleExpandedArticleBlocks}
          onLoadMoreExpandedArticleBlocks={loadMoreExpandedArticleBlocks}
          confirmed={confirmed}
          onConfirm={(checked) => void handleConfirm(checked)}
          modeCountValid={modeCountValid}
          sourceIdml={sourceIdml}
          disabled={disabled}
          busy={busy}
          digestPending={digestPending}
          proposalDigest={proposalDigest}
          canCompose={canCompose}
          onBuildProposal={() => void buildProposal()}
          status={status}
          statusMessage={statusMessage}
          structuralDownloadUrl={structuralDownloadUrl}
          qcDownloadUrl={qcDownloadUrl}
          nativeDownloadUrl={nativeDownloadUrl}
        />
      </div>
    </section>
  );
};

const EditableIssueComposerPanelContext: React.FC<EditableIssueComposerPanelProps> = (props) => (
  <EditableIssueComposerPanelInner
    key={buildComposerMappingContextKey(props.projectId, props.plan.planId, props.sourceIdmlFileId)}
    {...props}
  />
);

export const EditableIssueComposerPanel = React.memo(EditableIssueComposerPanelContext);
