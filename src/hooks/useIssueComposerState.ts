import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  digestIssueCompositionProposal,
  IssueCompositionRequestSchema,
  SCHEMA_VERSION,
  type ContentSegment,
  type IdmlStoryRecord,
  type IdmlStyleRecord,
  type IssueCompositionRequest,
  type StructuredArticle,
  type UploadedFileRecord,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  summarizeArticleStyleGroups,
  type ArticleStyleGroupSummary,
} from '../components/composerModel.ts';
import { api, type CompiledManuscriptResponse } from '../lib/api.ts';

export interface RoleStyleAssignment {
  paragraphStyleId: string;
  characterStyleId: string;
}

export interface ArticleComposerConfig {
  targetStoryId: string;
  roleStyles: Record<string, RoleStyleAssignment>;
}

export interface ArticleMetadata {
  article: StructuredArticle;
  sortedBlocks: ContentSegment[];
  roles: string[];
  rolesNeedingCharStyle: Set<string>;
  blockedCount: number;
  styleGroups: ArticleStyleGroupSummary[];
  ambiguousEmphasisGroups: ArticleStyleGroupSummary[];
  mixedEmphasisGroups: ArticleStyleGroupSummary[];
}

export interface ArticleReadiness {
  article: StructuredArticle;
  sortedBlocks: ContentSegment[];
  roles: string[];
  rolesNeedingCharStyle: Set<string>;
  targetStoryId: string;
  roleStyles: Record<string, RoleStyleAssignment>;
  blockedCount: number;
  ambiguousEmphasisGroupsCount: number;
  missingStory: boolean;
  missingRoles: string[];
  duplicateStory: boolean;
  ready: boolean;
  compiledEntry?: CompiledManuscriptResponse | null;
  compiledError?: string | null;
  lossReportUnsupported?: boolean;
}

export interface UseIssueComposerStateParams {
  projectId: string;
  plan: VersionedIssuePlan;
  idmlSources: UploadedFileRecord[];
  sourceIdmlFileId: string;
  articles: StructuredArticle[];
  activeStories: IdmlStoryRecord[];
  styles: IdmlStyleRecord[];
  status?: 'idle' | 'loading' | 'refused' | 'success' | 'error';
  disabled?: boolean;
  onCompose: (payload: IssueCompositionRequest) => Promise<void> | void;
}

export function blockIsBlocked(block: ContentSegment): boolean {
  return (
    block.preservationStatus !== 'preserved' ||
    block.unsupportedFormattingFlags.length > 0 ||
    block.inlineFormatting.isPartialRunFormatting ||
    block.inlineFormatting.hasLinks ||
    block.inlineFormatting.hasFootnoteRefs ||
    block.role === 'table' ||
    block.role === 'footnote' ||
    block.role === 'endnote' ||
    block.role === 'unsupported' ||
    block.revisions.length > 0
  );
}

export function blockNeedsCharacterStyle(block: ContentSegment): boolean {
  return (
    block.inlineFormatting.hasBold ||
    block.inlineFormatting.hasItalic ||
    block.inlineFormatting.hasUnderline ||
    block.paragraphFormatting?.hasParagraphDefaultBold === true ||
    block.paragraphFormatting?.hasParagraphDefaultItalic === true
  );
}

export function isStorySafeEditable(story: IdmlStoryRecord): boolean {
  return (
    story.isActive &&
    story.editSafety === 'safe-editable' &&
    story.unsupportedConstructs.length === 0
  );
}

export function computeArticleMetadata(article: StructuredArticle): ArticleMetadata {
  const sortedBlocks = [...article.segments].sort((a, b) => a.orderIndex - b.orderIndex);
  const roleSet = new Set<string>();
  const rolesNeedingCharStyle = new Set<string>();
  let blockedCount = 0;

  for (const block of sortedBlocks) {
    roleSet.add(block.role);
    if (blockNeedsCharacterStyle(block)) {
      rolesNeedingCharStyle.add(block.role);
    }
    if (blockIsBlocked(block)) {
      blockedCount += 1;
    }
  }

  const styleGroups = summarizeArticleStyleGroups(sortedBlocks);
  const ambiguousEmphasisGroups = styleGroups.filter((group) => group.hasAmbiguousDirectEmphasis);
  const mixedEmphasisGroups = styleGroups.filter(
    (group) => group.mixedCharacterStyleBlocks && !group.hasAmbiguousDirectEmphasis,
  );

  return {
    article,
    sortedBlocks,
    roles: [...roleSet],
    rolesNeedingCharStyle,
    blockedCount,
    styleGroups,
    ambiguousEmphasisGroups,
    mixedEmphasisGroups,
  };
}

export function resolveDefaultSelectedArticleIds(
  plan: VersionedIssuePlan,
  articlesById: ReadonlyMap<string, StructuredArticle>,
): string[] {
  const readyPlanned: string[] = [];
  const allPlanned: string[] = [];

  for (const item of plan.articles) {
    const article = articlesById.get(item.articleId);
    if (!article || article.isSampleData) continue;
    allPlanned.push(item.articleId);
    if (!item.reviewRequired) {
      readyPlanned.push(item.articleId);
    }
  }

  if (readyPlanned.length > 0) return readyPlanned;
  return allPlanned.slice(0, 1);
}

export function seedInitialArticleConfigs(
  plan: VersionedIssuePlan,
  articlesById: ReadonlyMap<string, StructuredArticle>,
  activeEditableStoryIds: ReadonlySet<string>,
  existingConfigs?: Readonly<Record<string, ArticleComposerConfig>>,
): Record<string, ArticleComposerConfig> {
  const next: Record<string, ArticleComposerConfig> = {};
  const claimedStories = new Set<string>();

  // First pass: preserve valid existing configs and claim their stories
  if (existingConfigs) {
    for (const item of plan.articles) {
      const article = articlesById.get(item.articleId);
      if (!article || article.isSampleData) continue;
      const existing = existingConfigs[item.articleId];
      if (!existing) continue;
      const validStory =
        existing.targetStoryId &&
        activeEditableStoryIds.has(existing.targetStoryId) &&
        !claimedStories.has(existing.targetStoryId)
          ? existing.targetStoryId
          : '';
      if (validStory) claimedStories.add(validStory);
      next[item.articleId] = {
        targetStoryId: validStory,
        roleStyles: { ...existing.roleStyles },
      };
    }
  }

  // Second pass: seed new articles from plan.articles[].targetStoryId if valid, active, safe-editable, and distinct
  for (const item of plan.articles) {
    const article = articlesById.get(item.articleId);
    if (!article || article.isSampleData) continue;
    if (next[item.articleId]) continue;

    const candidateStoryId = item.targetStoryId ?? '';
    const seededStoryId =
      candidateStoryId &&
      activeEditableStoryIds.has(candidateStoryId) &&
      !claimedStories.has(candidateStoryId)
        ? candidateStoryId
        : '';

    if (seededStoryId) {
      claimedStories.add(seededStoryId);
    }

    next[item.articleId] = {
      targetStoryId: seededStoryId,
      roleStyles: {},
    };
  }

  return next;
}

export function setArticleStoryWithDeduplication(
  configs: Readonly<Record<string, ArticleComposerConfig>>,
  selectedArticleIds: readonly string[],
  articleId: string,
  storyId: string,
  activeEditableStoryIds: ReadonlySet<string>,
): Record<string, ArticleComposerConfig> {
  const current = configs[articleId] ?? { targetStoryId: '', roleStyles: {} };
  if (storyId === '') {
    return {
      ...configs,
      [articleId]: { ...current, targetStoryId: '' },
    };
  }

  if (!activeEditableStoryIds.has(storyId)) {
    return { ...configs };
  }

  const selectedSet = new Set(selectedArticleIds);
  for (const [otherId, otherConfig] of Object.entries(configs)) {
    if (otherId !== articleId && selectedSet.has(otherId) && otherConfig.targetStoryId === storyId) {
      // Duplicate Story prevention across selected articles
      return { ...configs };
    }
  }

  return {
    ...configs,
    [articleId]: { ...current, targetStoryId: storyId },
  };
}

export function setArticleRoleStyleOverride(
  configs: Readonly<Record<string, ArticleComposerConfig>>,
  articleId: string,
  role: string,
  field: 'paragraphStyleId' | 'characterStyleId',
  value: string,
): Record<string, ArticleComposerConfig> {
  const current = configs[articleId] ?? { targetStoryId: '', roleStyles: {} };
  const currentRole = current.roleStyles[role] ?? { paragraphStyleId: '', characterStyleId: '' };
  return {
    ...configs,
    [articleId]: {
      ...current,
      roleStyles: {
        ...current.roleStyles,
        [role]: {
          ...currentRole,
          [field]: value,
        },
      },
    },
  };
}

export function applyDefaultsToSelectedArticles(
  configs: Readonly<Record<string, ArticleComposerConfig>>,
  selectedArticleIds: readonly string[],
  issueRoleDefaults: Readonly<Record<string, RoleStyleAssignment>>,
  articleMetadataById: ReadonlyMap<string, ArticleMetadata>,
): Record<string, ArticleComposerConfig> {
  const next: Record<string, ArticleComposerConfig> = { ...configs };

  for (const articleId of selectedArticleIds) {
    const meta = articleMetadataById.get(articleId);
    if (!meta) continue;
    const current = next[articleId] ?? { targetStoryId: '', roleStyles: {} };
    const updatedRoleStyles: Record<string, RoleStyleAssignment> = { ...current.roleStyles };

    for (const role of meta.roles) {
      const defaultStyle = issueRoleDefaults[role];
      if (!defaultStyle) continue;
      const existing = updatedRoleStyles[role] ?? { paragraphStyleId: '', characterStyleId: '' };
      updatedRoleStyles[role] = {
        paragraphStyleId: defaultStyle.paragraphStyleId || existing.paragraphStyleId,
        characterStyleId: meta.rolesNeedingCharStyle.has(role)
          ? defaultStyle.characterStyleId || existing.characterStyleId
          : '',
      };
    }

    next[articleId] = {
      ...current,
      roleStyles: updatedRoleStyles,
    };
  }

  return next;
}

export function evaluateArticleReadiness(
  selectedArticleIds: readonly string[],
  articleMetadataById: ReadonlyMap<string, ArticleMetadata>,
  configs: Readonly<Record<string, ArticleComposerConfig>>,
  activeEditableStoryIds: ReadonlySet<string>,
  paragraphStyleIds: ReadonlySet<string>,
  characterStyleIds: ReadonlySet<string>,
): {
  readinessList: ArticleReadiness[];
  readinessById: Map<string, ArticleReadiness>;
  allTargetsDistinct: boolean;
  allReady: boolean;
} {
  const storyCounts = new Map<string, number>();
  for (const articleId of selectedArticleIds) {
    const storyId = configs[articleId]?.targetStoryId ?? '';
    if (storyId) {
      storyCounts.set(storyId, (storyCounts.get(storyId) ?? 0) + 1);
    }
  }

  const readinessList: ArticleReadiness[] = [];
  const readinessById = new Map<string, ArticleReadiness>();
  let allTargetsDistinct = true;
  let allReady = true;

  for (const articleId of selectedArticleIds) {
    const meta = articleMetadataById.get(articleId);
    if (!meta) continue;
    const config = configs[articleId] ?? { targetStoryId: '', roleStyles: {} };
    const targetStoryId =
      config.targetStoryId && activeEditableStoryIds.has(config.targetStoryId)
        ? config.targetStoryId
        : '';
    const missingStory = !targetStoryId;
    const duplicateStory = Boolean(targetStoryId && (storyCounts.get(targetStoryId) ?? 0) > 1);
    if (duplicateStory) allTargetsDistinct = false;

    const missingRoles: string[] = [];
    for (const role of meta.roles) {
      const assigned = config.roleStyles[role];
      const hasValidPara = Boolean(assigned?.paragraphStyleId && paragraphStyleIds.has(assigned.paragraphStyleId));
      const needsChar = meta.rolesNeedingCharStyle.has(role);
      const hasValidChar = !needsChar || Boolean(assigned?.characterStyleId && characterStyleIds.has(assigned.characterStyleId));
      if (!hasValidPara || !hasValidChar) {
        missingRoles.push(role);
      }
    }

    const ambiguousEmphasisGroupsCount = meta.ambiguousEmphasisGroups.length;
    const ready =
      meta.sortedBlocks.length > 0 &&
      meta.blockedCount === 0 &&
      ambiguousEmphasisGroupsCount === 0 &&
      !missingStory &&
      !duplicateStory &&
      missingRoles.length === 0;

    if (!ready) allReady = false;

    const item: ArticleReadiness = {
      article: meta.article,
      sortedBlocks: meta.sortedBlocks,
      roles: meta.roles,
      rolesNeedingCharStyle: meta.rolesNeedingCharStyle,
      targetStoryId,
      roleStyles: config.roleStyles,
      blockedCount: meta.blockedCount,
      ambiguousEmphasisGroupsCount,
      missingStory,
      missingRoles,
      duplicateStory,
      ready,
    };

    readinessList.push(item);
    readinessById.set(articleId, item);
  }

  if (readinessList.length === 0) {
    allReady = false;
  }

  return { readinessList, readinessById, allTargetsDistinct, allReady };
}

export async function buildIssueCompositionProposal(params: {
  projectId: string;
  plan: VersionedIssuePlan;
  sourceIdml: UploadedFileRecord;
  mode: 'single' | 'issue';
  readinessList: readonly ArticleReadiness[];
  lossReportDigestsByArticleId?: ReadonlyMap<string, string>;
  idempotencyKey?: string;
}): Promise<{ digest: string; request: IssueCompositionRequest }> {
  const { projectId, plan, sourceIdml, mode, readinessList, lossReportDigestsByArticleId } = params;
  const idempotencyKey =
    params.idempotencyKey ??
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(16).slice(2)}`;

  const proposal = {
    schemaVersion: SCHEMA_VERSION,
    projectId,
    idmlSourceFileId: sourceIdml.fileId,
    idmlSourceSha256: sourceIdml.sha256,
    planId: plan.planId,
    planVersion: plan.version,
    mode,
    articles: readinessList.map((item) => {
      const { article, sortedBlocks, roles, rolesNeedingCharStyle, targetStoryId, roleStyles } = item;
      if (item.ambiguousEmphasisGroupsCount > 0) {
        throw new Error(`COMPOSITION_CHARACTER_STYLE_MAPPING_AMBIGUOUS:${article.articleId}`);
      }
      const lossReportDigest =
        lossReportDigestsByArticleId?.get(article.articleId) ??
        item.compiledEntry?.lossReportDigest;
      return {
        articleId: article.articleId,
        docxFileId: article.sourceFileId,
        docxSha256: article.sourceSha256,
        targetStoryId,
        ...(lossReportDigest ? { lossReportDigest } : {}),
        roleStyleMappings: roles.map((role) => {
          const assigned = roleStyles[role]!;
          const needsChar = rolesNeedingCharStyle.has(role);
          return {
            role,
            paragraphStyleId: assigned.paragraphStyleId,
            ...(needsChar && assigned.characterStyleId ? { characterStyleId: assigned.characterStyleId } : {}),
          };
        }),
        blocks: sortedBlocks.map((block) => ({
          sourceBlockId: block.sourceBlockId,
          orderIndex: block.orderIndex,
          role: block.role,
          preservationStatus: block.preservationStatus,
        })),
      };
    }),
    idempotencyKey,
  };

  const digest = await digestIssueCompositionProposal(proposal);
  const request = IssueCompositionRequestSchema.parse({
    ...proposal,
    proposalDigest: digest,
  }) as IssueCompositionRequest;

  return { digest, request };
}

export function useIssueComposerState(params: UseIssueComposerStateParams) {
  const {
    projectId,
    plan,
    idmlSources,
    sourceIdmlFileId,
    articles,
    activeStories,
    styles,
    status = 'idle',
    disabled = false,
    onCompose,
  } = params;

  // O(N) memoized indexes
  const idmlSourcesById = useMemo(
    () => new Map(idmlSources.map((file) => [file.fileId, file])),
    [idmlSources],
  );
  const sourceIdml = idmlSourcesById.get(sourceIdmlFileId);

  const articlesById = useMemo(
    () => new Map(articles.map((article) => [article.articleId, article])),
    [articles],
  );

  const plannedArticles = useMemo(() => {
    const result: StructuredArticle[] = [];
    const seen = new Set<string>();
    for (const item of plan.articles) {
      if (seen.has(item.articleId)) continue;
      const article = articlesById.get(item.articleId);
      if (article && !article.isSampleData) {
        seen.add(item.articleId);
        result.push(article);
      }
    }
    return result;
  }, [plan.articles, articlesById]);

  const plannedArticleIds = useMemo(
    () => new Set(plannedArticles.map((article) => article.articleId)),
    [plannedArticles],
  );

  const articleMetadataById = useMemo(() => {
    const map = new Map<string, ArticleMetadata>();
    for (const article of plannedArticles) {
      map.set(article.articleId, computeArticleMetadata(article));
    }
    return map;
  }, [plannedArticles]);

  const { issueRoles, issueRolesNeedingCharStyle, totalBlocks, totalBlockedBlocks } = useMemo(() => {
    const roleSet = new Set<string>();
    const charRoleSet = new Set<string>();
    let blocks = 0;
    let blocked = 0;
    for (const meta of articleMetadataById.values()) {
      blocks += meta.sortedBlocks.length;
      blocked += meta.blockedCount;
      for (const role of meta.roles) roleSet.add(role);
      for (const role of meta.rolesNeedingCharStyle) charRoleSet.add(role);
    }
    return {
      issueRoles: [...roleSet],
      issueRolesNeedingCharStyle: charRoleSet,
      totalBlocks: blocks,
      totalBlockedBlocks: blocked,
    };
  }, [articleMetadataById]);

  const activeEditableStories = useMemo(
    () => activeStories.filter(isStorySafeEditable),
    [activeStories],
  );

  const activeEditableStoryIds = useMemo(
    () => new Set(activeEditableStories.map((story) => story.storyId)),
    [activeEditableStories],
  );

  const storiesById = useMemo(
    () => new Map(activeStories.map((story) => [story.storyId, story])),
    [activeStories],
  );

  const { paragraphStyles, characterStyles, paragraphStyleIds, characterStyleIds, stylesById } = useMemo(() => {
    const para: IdmlStyleRecord[] = [];
    const char: IdmlStyleRecord[] = [];
    const paraIds = new Set<string>();
    const charIds = new Set<string>();
    const byId = new Map<string, IdmlStyleRecord>();
    for (const style of styles) {
      byId.set(style.styleId, style);
      if (style.kind === 'paragraph') {
        para.push(style);
        paraIds.add(style.styleId);
      } else if (style.kind === 'character') {
        char.push(style);
        charIds.add(style.styleId);
      }
    }
    return {
      paragraphStyles: para,
      characterStyles: char,
      paragraphStyleIds: paraIds,
      characterStyleIds: charIds,
      stylesById: byId,
    };
  }, [styles]);

  // Isolated composer state
  const [mode, setModeState] = useState<'single' | 'issue'>('issue');
  const [selectedArticleIds, setSelectedArticleIds] = useState<string[]>(() =>
    resolveDefaultSelectedArticleIds(plan, articlesById),
  );
  const [issueRoleDefaults, setIssueRoleDefaults] = useState<Record<string, RoleStyleAssignment>>({});
  const [articleConfigs, setArticleConfigs] = useState<Record<string, ArticleComposerConfig>>(() =>
    seedInitialArticleConfigs(plan, articlesById, activeEditableStoryIds),
  );
  const [inspectedArticleId, setInspectedArticleId] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [proposalDigest, setProposalDigest] = useState('');
  const [confirmedProposal, setConfirmedProposal] = useState<IssueCompositionRequest | null>(null);
  const [confirmedProposalInputsKey, setConfirmedProposalInputsKey] = useState('');
  const [digestPending, setDigestPending] = useState(false);
  const [compiledReportsByKey, setCompiledReportsByKey] = useState<Record<string, CompiledManuscriptResponse>>({});
  const [compiledErrorsByKey, setCompiledErrorsByKey] = useState<Record<string, string>>({});

  // Clean reset on (projectId, sourceIdmlFileId) changes
  const contextKey = `${projectId}::${sourceIdmlFileId}`;
  const previousContextKeyRef = useRef(contextKey);
  useEffect(() => {
    if (previousContextKeyRef.current === contextKey) return;
    previousContextKeyRef.current = contextKey;
    setModeState('issue');
    setSelectedArticleIds(resolveDefaultSelectedArticleIds(plan, articlesById));
    setIssueRoleDefaults({});
    setArticleConfigs(seedInitialArticleConfigs(plan, articlesById, activeEditableStoryIds));
    setInspectedArticleId(null);
    setConfirmed(false);
    setProposalDigest('');
    setConfirmedProposal(null);
    setConfirmedProposalInputsKey('');
    setDigestPending(false);
  }, [contextKey, plan, articlesById, activeEditableStoryIds]);

  // Keep selectedArticleIds and articleConfigs synced if plan or articles change within the same context
  useEffect(() => {
    setSelectedArticleIds((previous) => previous.filter((id) => plannedArticleIds.has(id)));
    setArticleConfigs((previous) =>
      seedInitialArticleConfigs(plan, articlesById, activeEditableStoryIds, previous),
    );
    setInspectedArticleId((previous) => (previous && plannedArticleIds.has(previous) ? previous : null));
  }, [plan, articlesById, plannedArticleIds, activeEditableStoryIds]);

  const selectedArticleIdSet = useMemo(() => new Set(selectedArticleIds), [selectedArticleIds]);

  const selectedArticles = useMemo(
    () =>
      selectedArticleIds
        .map((articleId) => articlesById.get(articleId))
        .filter((article): article is StructuredArticle => Boolean(article)),
    [selectedArticleIds, articlesById],
  );

  const selectedArticleKeys = useMemo(
    () =>
      selectedArticles
        .map((article) => `${projectId}:${article.articleId}:${article.sourceSha256}`)
        .join('|'),
    [projectId, selectedArticles],
  );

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
    return () => {
      cancelled = true;
    };
  }, [projectId, selectedArticleKeys]);

  const { readinessList, readinessById, allTargetsDistinct, allReady } = useMemo(() => {
    const base = evaluateArticleReadiness(
      selectedArticleIds,
      articleMetadataById,
      articleConfigs,
      activeEditableStoryIds,
      paragraphStyleIds,
      characterStyleIds,
    );
    const augmentedList: ArticleReadiness[] = [];
    const augmentedById = new Map<string, ArticleReadiness>();
    let augmentedAllReady = base.allReady && base.readinessList.length > 0;

    for (const item of base.readinessList) {
      const cacheKey = `${projectId}:${item.article.articleId}:${item.article.sourceSha256}`;
      const compiledEntry = compiledReportsByKey[cacheKey] ?? null;
      const compiledError = compiledErrorsByKey[cacheKey] ?? null;
      const lossReportUnsupported = compiledEntry?.lossReport.overallDisposition === 'unsupported';
      const ready = item.ready && !lossReportUnsupported && Boolean(compiledEntry);
      if (!ready) augmentedAllReady = false;
      const augmented: ArticleReadiness = {
        ...item,
        compiledEntry,
        compiledError,
        lossReportUnsupported,
        ready,
      };
      augmentedList.push(augmented);
      augmentedById.set(item.article.articleId, augmented);
    }

    return {
      readinessList: augmentedList,
      readinessById: augmentedById,
      allTargetsDistinct: base.allTargetsDistinct,
      allReady: augmentedAllReady,
    };
  }, [
    selectedArticleIds,
    articleMetadataById,
    articleConfigs,
    activeEditableStoryIds,
    paragraphStyleIds,
    characterStyleIds,
    projectId,
    compiledReportsByKey,
    compiledErrorsByKey,
  ]);

  // Selected story lookup map for O(1) duplicate filtering per row
  const claimedStoryOwnerByStoryId = useMemo(() => {
    const map = new Map<string, string>();
    for (const articleId of selectedArticleIds) {
      const storyId = articleConfigs[articleId]?.targetStoryId;
      if (storyId) {
        map.set(storyId, articleId);
      }
    }
    return map;
  }, [selectedArticleIds, articleConfigs]);

  const proposalInputsKey = useMemo(
    () =>
      JSON.stringify({
        mode,
        selectedArticleIds,
        sourceIdmlFileId,
        sourceHash: sourceIdml?.sha256 ?? '',
        projectId,
        planId: plan.planId,
        planVersion: plan.version,
        articles: readinessList.map((item) => ({
          id: item.article.articleId,
          docxId: item.article.sourceFileId,
          hash: item.article.sourceSha256,
          lossReportDigest: item.compiledEntry?.lossReportDigest ?? null,
          targetStoryId: item.targetStoryId,
          roles: item.roles.map((role) => ({
            role,
            p: item.roleStyles[role]?.paragraphStyleId ?? '',
            c: item.rolesNeedingCharStyle.has(role) ? item.roleStyles[role]?.characterStyleId ?? '' : '',
          })),
          blocks: item.sortedBlocks.map((block) => block.sourceBlockId),
        })),
      }),
    [mode, selectedArticleIds, sourceIdmlFileId, sourceIdml?.sha256, projectId, plan.planId, plan.version, readinessList],
  );

  // Invalidate confirmation whenever proposal inputs change
  useEffect(() => {
    setConfirmed(false);
    setProposalDigest('');
    setConfirmedProposal(null);
    setConfirmedProposalInputsKey('');
  }, [proposalInputsKey]);

  // Also reset confirmation if server refused
  useEffect(() => {
    if (status === 'refused') {
      setConfirmed(false);
    }
  }, [status]);

  const modeCountValid = mode === 'single' ? readinessList.length === 1 : readinessList.length >= 2;
  const busy = status === 'loading';
  const canCompose = Boolean(
    sourceIdml &&
      modeCountValid &&
      allReady &&
      allTargetsDistinct &&
      confirmed &&
      proposalDigest &&
      confirmedProposalInputsKey === proposalInputsKey &&
      !digestPending &&
      !busy &&
      !disabled,
  );

  const setMode = useCallback((nextMode: 'single' | 'issue') => {
    setModeState(nextMode);
    if (nextMode === 'single') {
      setSelectedArticleIds((prev) => prev.slice(0, 1));
    }
  }, []);

  const toggleArticle = useCallback((articleId: string, checked: boolean) => {
    setSelectedArticleIds((prev) => {
      if (checked) {
        if (prev.includes(articleId)) return prev;
        if (mode === 'single') return [articleId];
        return [...prev, articleId];
      }
      return prev.filter((id) => id !== articleId);
    });
  }, [mode]);

  const setIssueRoleDefault = useCallback(
    (role: string, field: 'paragraphStyleId' | 'characterStyleId', value: string) => {
      setIssueRoleDefaults((prev) => ({
        ...prev,
        [role]: {
          paragraphStyleId: prev[role]?.paragraphStyleId ?? '',
          characterStyleId: prev[role]?.characterStyleId ?? '',
          [field]: value,
        },
      }));
    },
    [],
  );

  const applyDefaultsToSelected = useCallback(() => {
    setArticleConfigs((prev) =>
      applyDefaultsToSelectedArticles(prev, selectedArticleIds, issueRoleDefaults, articleMetadataById),
    );
  }, [selectedArticleIds, issueRoleDefaults, articleMetadataById]);

  const setArticleStory = useCallback(
    (articleId: string, storyId: string) => {
      setArticleConfigs((prev) =>
        setArticleStoryWithDeduplication(prev, selectedArticleIds, articleId, storyId, activeEditableStoryIds),
      );
    },
    [selectedArticleIds, activeEditableStoryIds],
  );

  const setArticleRoleStyle = useCallback(
    (articleId: string, role: string, field: 'paragraphStyleId' | 'characterStyleId', value: string) => {
      setArticleConfigs((prev) => setArticleRoleStyleOverride(prev, articleId, role, field, value));
    },
    [],
  );

  const handleConfirm = useCallback(
    async (checked: boolean) => {
      if (!checked) {
        setConfirmed(false);
        setProposalDigest('');
        setConfirmedProposal(null);
        setConfirmedProposalInputsKey('');
        return;
      }
      if (!sourceIdml || !modeCountValid || !allReady || !allTargetsDistinct) return;
      setDigestPending(true);
      try {
        // Bind strictly to the exact lossReportDigest already displayed for user review;
        // never silently fetch an unseen digest during confirmation.
        const lossReportDigestsByArticleId = new Map<string, string>();
        for (const item of readinessList) {
          if (!item.compiledEntry?.lossReportDigest) {
            throw new Error('Kayıp muhasebesi raporu görüntülenmeden onaylanamaz.');
          }
          lossReportDigestsByArticleId.set(item.article.articleId, item.compiledEntry.lossReportDigest);
        }
        const created = await buildIssueCompositionProposal({
          projectId,
          plan,
          sourceIdml,
          mode,
          readinessList,
          lossReportDigestsByArticleId,
        });
        setConfirmedProposal(created.request);
        setConfirmedProposalInputsKey(proposalInputsKey);
        setProposalDigest(created.digest);
        setConfirmed(true);
      } catch {
        setConfirmed(false);
        setProposalDigest('');
        setConfirmedProposal(null);
        setConfirmedProposalInputsKey('');
      } finally {
        setDigestPending(false);
      }
    },
    [sourceIdml, modeCountValid, allReady, allTargetsDistinct, projectId, plan, mode, readinessList, proposalInputsKey],
  );

  const submitProposal = useCallback(async () => {
    if (
      !canCompose ||
      !confirmedProposal ||
      confirmedProposal.proposalDigest !== proposalDigest ||
      confirmedProposalInputsKey !== proposalInputsKey
    ) {
      return;
    }
    await onCompose(confirmedProposal);
  }, [canCompose, confirmedProposal, proposalDigest, confirmedProposalInputsKey, proposalInputsKey, onCompose]);

  const inspectedArticleMeta = inspectedArticleId ? articleMetadataById.get(inspectedArticleId) ?? null : null;
  const inspectedArticleConfig = inspectedArticleId ? articleConfigs[inspectedArticleId] ?? null : null;

  return {
    // Indexed domain data
    sourceIdml,
    plannedArticles,
    articleMetadataById,
    issueRoles,
    issueRolesNeedingCharStyle,
    totalBlocks,
    totalBlockedBlocks,
    activeEditableStories,
    storiesById,
    paragraphStyles,
    characterStyles,
    stylesById,
    claimedStoryOwnerByStoryId,

    // State
    mode,
    selectedArticleIds,
    selectedArticleIdSet,
    issueRoleDefaults,
    articleConfigs,
    inspectedArticleId,
    inspectedArticleMeta,
    inspectedArticleConfig,
    readinessList,
    readinessById,
    allTargetsDistinct,
    allReady,
    modeCountValid,
    confirmed,
    proposalDigest,
    digestPending,
    busy,
    canCompose,

    // Actions
    setMode,
    toggleArticle,
    setIssueRoleDefault,
    applyDefaultsToSelected,
    setArticleStory,
    setArticleRoleStyle,
    setInspectedArticleId,
    handleConfirm,
    submitProposal,
  };
}
