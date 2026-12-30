import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, type CompiledManuscriptResponse } from '../lib/api.ts';
import type {
  ContentSegment,
  IdmlStoryRecord,
  IdmlStyleRecord,
  IssueCompositionRequest,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  type ArticleEmphasisOverrideState,
  type BlockDirectEmphasisKey,
  buildIssueCompositionProposal,
  type ComposerBlockStatusFilter,
  type ComposerMapping,
  type ComposerPageSize,
  computeArticleReadiness,
  createEmptyIssueEmphasisPalette,
  type IssueEmphasisPaletteState,
  seedMappingsFromPlan,
  summarizeIssueEmphasisRequirements,
} from '../lib/issue-composer.ts';
import type { EnrichedArticleReadinessItem } from './ComposerReviewColumn.tsx';
import {
  buildArticleCacheKey,
  canExecuteComposition,
  collectCompiledContracts,
  collectLossReportDigests,
  collectRoleStyleDescriptors,
  computeNextBulkRole,
  computeNextBulkStoryId,
  computeNextCopySourceId,
  enrichReadinessItem,
  toggleCharStyleOverrideMap,
  toggleDirectOverrideMap,
  updateCharStyleOverrideMap,
  updateDirectOverrideMap,
} from './composerPanelHelpers.ts';

export interface InspectedSourceBlockState {
  projectId: string;
  sourceIdmlFileId: string;
  articleId: string;
  sourceBlockId: string;
  blockSearch: string;
  roleFilter: string;
  statusFilter: ComposerBlockStatusFilter;
}

interface CompiledFetchResult {
  cacheKey: string;
  compiled: CompiledManuscriptResponse | null;
  error: string | null;
}

async function fetchCompiledReport(
  projectId: string,
  article: StructuredArticle
): Promise<CompiledFetchResult> {
  const cacheKey = buildArticleCacheKey(projectId, article);
  try {
    const compiled = await api.getCompiledManuscript(projectId, article.articleId);
    return { cacheKey, compiled, error: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Kayıp muhasebesi raporu alınamadı.';
    return { cacheKey, compiled: null, error: message };
  }
}

function mergeCompiledReports(
  previous: Record<string, CompiledManuscriptResponse>,
  results: CompiledFetchResult[]
): Record<string, CompiledManuscriptResponse> {
  let changed = false;
  const next = { ...previous };
  for (const item of results) {
    if (!item.compiled) continue;
    next[item.cacheKey] = item.compiled;
    changed = true;
  }
  return changed ? next : previous;
}

function mergeCompiledErrors(
  previous: Record<string, string>,
  results: CompiledFetchResult[]
): Record<string, string> {
  const next = { ...previous };
  for (const item of results) {
    if (item.compiled) delete next[item.cacheKey];
    else if (item.error) next[item.cacheKey] = item.error;
  }
  return next;
}

export function useCompiledManuscriptReports(
  projectId: string,
  selectedArticles: StructuredArticle[]
) {
  const [compiledReportsByKey, setCompiledReportsByKey] = useState<
    Record<string, CompiledManuscriptResponse>
  >({});
  const [compiledErrorsByKey, setCompiledErrorsByKey] = useState<Record<string, string>>({});

  const selectedArticleKeys = useMemo(
    () => selectedArticles.map((article) => buildArticleCacheKey(projectId, article)).join('|'),
    [projectId, selectedArticles]
  );

  useEffect(() => {
    let cancelled = false;
    const missing = selectedArticles.filter(
      (article) => !compiledReportsByKey[buildArticleCacheKey(projectId, article)]
    );
    if (missing.length === 0) return;

    void Promise.all(missing.map((article) => fetchCompiledReport(projectId, article))).then(
      (results) => {
        if (cancelled) return;
        setCompiledReportsByKey((previous) => mergeCompiledReports(previous, results));
        setCompiledErrorsByKey((previous) => mergeCompiledErrors(previous, results));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [projectId, selectedArticleKeys]);

  return { compiledReportsByKey, compiledErrorsByKey };
}

export function useEmphasisPaletteState() {
  const [issueEmphasisPalette, setIssueEmphasisPalette] = useState<IssueEmphasisPaletteState>(() =>
    createEmptyIssueEmphasisPalette()
  );
  const [emphasisOverridesByArticleId, setEmphasisOverridesByArticleId] = useState<
    Record<string, ArticleEmphasisOverrideState>
  >({});

  const updateIssueDirectEmphasis = (key: BlockDirectEmphasisKey, value: string) => {
    setIssueEmphasisPalette((previous) => ({
      ...previous,
      direct: { ...previous.direct, [key]: value || null },
    }));
  };

  const updateIssueCharacterStyleEmphasis = (styleName: string, value: string) => {
    setIssueEmphasisPalette((previous) => ({
      ...previous,
      characterStyles: { ...previous.characterStyles, [styleName]: value || null },
    }));
  };

  const toggleArticleDirectEmphasisOverride = (
    articleId: string,
    key: BlockDirectEmphasisKey,
    enabled: boolean
  ) => {
    setEmphasisOverridesByArticleId((previous) =>
      toggleDirectOverrideMap({ previous, articleId, key, enabled, issueEmphasisPalette })
    );
  };

  const updateArticleDirectEmphasisOverride = (
    articleId: string,
    key: BlockDirectEmphasisKey,
    value: string
  ) => {
    setEmphasisOverridesByArticleId((previous) =>
      updateDirectOverrideMap(previous, articleId, key, value)
    );
  };

  const toggleArticleCharacterStyleOverride = (
    articleId: string,
    styleName: string,
    enabled: boolean
  ) => {
    setEmphasisOverridesByArticleId((previous) =>
      toggleCharStyleOverrideMap({ previous, articleId, styleName, enabled, issueEmphasisPalette })
    );
  };

  const updateArticleCharacterStyleOverride = (
    articleId: string,
    styleName: string,
    value: string
  ) => {
    setEmphasisOverridesByArticleId((previous) =>
      updateCharStyleOverrideMap(previous, articleId, styleName, value)
    );
  };

  return {
    issueEmphasisPalette,
    emphasisOverridesByArticleId,
    updateIssueDirectEmphasis,
    updateIssueCharacterStyleEmphasis,
    toggleArticleDirectEmphasisOverride,
    updateArticleDirectEmphasisOverride,
    toggleArticleCharacterStyleOverride,
    updateArticleCharacterStyleOverride,
  };
}

export function useBulkToolbarState(params: {
  currentArticle: StructuredArticle | undefined;
  existingStory: string;
  availableStoriesForCurrentArticle: IdmlStoryRecord[];
  currentRoles: string[];
  paragraphStyles: IdmlStyleRecord[];
  copyableSourceArticles: StructuredArticle[];
}) {
  const [autoSyncSiblings, setAutoSyncSiblings] = useState(true);
  const [bulkStoryId, setBulkStoryId] = useState('');
  const [bulkRole, setBulkRole] = useState('');
  const [bulkParagraphStyleId, setBulkParagraphStyleId] = useState('');
  const [bulkCharacterStyleId, setBulkCharacterStyleId] = useState('');
  const [copySourceArticleId, setCopySourceArticleId] = useState('');
  const [bulkFeedback, setBulkFeedback] = useState('');

  useEffect(() => {
    setBulkStoryId((prev) =>
      params.currentArticle
        ? computeNextBulkStoryId(prev, params.existingStory, params.availableStoriesForCurrentArticle)
        : ''
    );
  }, [params.availableStoriesForCurrentArticle, params.currentArticle, params.existingStory]);

  useEffect(() => {
    setBulkRole((prev) =>
      params.currentArticle ? computeNextBulkRole(prev, params.currentRoles) : ''
    );
  }, [params.currentArticle, params.currentRoles]);

  useEffect(() => {
    const firstId = params.paragraphStyles[0]?.styleId ?? '';
    setBulkParagraphStyleId((prev) =>
      params.paragraphStyles.some((s) => s.styleId === prev) ? prev : firstId
    );
  }, [params.paragraphStyles]);

  useEffect(() => {
    setCopySourceArticleId((prev) => computeNextCopySourceId(prev, params.copyableSourceArticles));
  }, [params.copyableSourceArticles]);

  return {
    autoSyncSiblings,
    setAutoSyncSiblings,
    bulkStoryId,
    setBulkStoryId,
    bulkRole,
    setBulkRole,
    bulkParagraphStyleId,
    setBulkParagraphStyleId,
    bulkCharacterStyleId,
    setBulkCharacterStyleId,
    copySourceArticleId,
    setCopySourceArticleId,
    bulkFeedback,
    setBulkFeedback,
  };
}

function shouldRunAutoSeed(
  lastSeededKey: string,
  seedContextKey: string,
  storiesCount: number,
  articlesCount: number
): boolean {
  if (lastSeededKey === seedContextKey) return false;
  if (storiesCount === 0) return false;
  return articlesCount > 0;
}

export function useAutoPlanSeeding(params: {
  seedContextKey: string;
  mappingsLength: number;
  activeEditableStories: IdmlStoryRecord[];
  plannedRealArticles: StructuredArticle[];
  plan: VersionedIssuePlan;
  onMappingsChange: (next: ComposerMapping[]) => void;
}) {
  const autoSeededKeyRef = useRef<string>('');
  useEffect(() => {
    if (params.mappingsLength > 0) {
      autoSeededKeyRef.current = params.seedContextKey;
      return;
    }
    const canSeed = shouldRunAutoSeed(
      autoSeededKeyRef.current,
      params.seedContextKey,
      params.activeEditableStories.length,
      params.plannedRealArticles.length
    );
    if (!canSeed) return;
    autoSeededKeyRef.current = params.seedContextKey;
    const seeded = seedMappingsFromPlan({
      plan: params.plan,
      articles: params.plannedRealArticles,
      activeEditableStories: params.activeEditableStories,
      existingMappings: [],
    });
    if (seeded.length > 0) params.onMappingsChange(seeded);
  }, [
    params.activeEditableStories,
    params.mappingsLength,
    params.onMappingsChange,
    params.plan,
    params.plannedRealArticles,
    params.seedContextKey,
  ]);
}

async function createProposalWithDigests(params: {
  projectId: string;
  plan: VersionedIssuePlan;
  sourceIdml: UploadedFileRecord;
  mode: 'single' | 'issue';
  articleReadiness: EnrichedArticleReadinessItem[];
  issueEmphasisPalette: IssueEmphasisPaletteState;
  emphasisOverridesByArticleId: Record<string, ArticleEmphasisOverrideState>;
}) {
  const lossReportDigestsByArticleId = collectLossReportDigests(params.articleReadiness);
  return buildIssueCompositionProposal({
    projectId: params.projectId,
    plan: params.plan,
    sourceIdml: params.sourceIdml,
    mode: params.mode,
    articleReadiness: params.articleReadiness,
    lossReportDigestsByArticleId,
    issueEmphasisPalette: params.issueEmphasisPalette,
    emphasisOverridesByArticleId: params.emphasisOverridesByArticleId,
  });
}

async function runProposalConfirmation(params: {
  projectId: string;
  plan: VersionedIssuePlan;
  sourceIdml: UploadedFileRecord;
  mode: 'single' | 'issue';
  articleReadiness: EnrichedArticleReadinessItem[];
  issueEmphasisPalette: IssueEmphasisPaletteState;
  emphasisOverridesByArticleId: Record<string, ArticleEmphasisOverrideState>;
  proposalInputsKey: string;
  mountedRef: React.MutableRefObject<boolean>;
  onSuccess: (request: IssueCompositionRequest, inputsKey: string, digest: string) => void;
  onFailure: () => void;
  onDone: () => void;
}): Promise<void> {
  try {
    const created = await createProposalWithDigests(params);
    if (!params.mountedRef.current) return;
    params.onSuccess(created.request, params.proposalInputsKey, created.digest);
  } catch {
    if (params.mountedRef.current) params.onFailure();
  } finally {
    if (params.mountedRef.current) params.onDone();
  }
}

function useMountedRef() {
  const mountedRef = useRef(true);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  return mountedRef;
}

function isProposalSubmittable(
  canCompose: boolean,
  confirmedProposal: IssueCompositionRequest | null,
  proposalDigest: string
): confirmedProposal is IssueCompositionRequest {
  if (!canCompose || !confirmedProposal) return false;
  return confirmedProposal.proposalDigest === proposalDigest;
}

function resolveConfirmableSourceIdml(
  sourceIdml: UploadedFileRecord | undefined,
  modeCountValid: boolean,
  allReady: boolean
): UploadedFileRecord | null {
  if (!sourceIdml || !modeCountValid) return null;
  return allReady ? sourceIdml : null;
}

async function executeProposalConfirmationToggle(params: {
  checked: boolean;
  resetConfirmation: () => void;
  sourceIdml: UploadedFileRecord | undefined;
  modeCountValid: boolean;
  allReady: boolean;
  projectId: string;
  plan: VersionedIssuePlan;
  mode: 'single' | 'issue';
  articleReadiness: EnrichedArticleReadinessItem[];
  issueEmphasisPalette: IssueEmphasisPaletteState;
  emphasisOverridesByArticleId: Record<string, ArticleEmphasisOverrideState>;
  proposalInputsKey: string;
  mountedRef: React.MutableRefObject<boolean>;
  setDigestPending: (pending: boolean) => void;
  onSuccess: (request: IssueCompositionRequest, inputsKey: string, digest: string) => void;
}): Promise<void> {
  if (!params.checked) {
    params.resetConfirmation();
    return;
  }
  const sourceIdml = resolveConfirmableSourceIdml(
    params.sourceIdml,
    params.modeCountValid,
    params.allReady
  );
  if (!sourceIdml) return;
  params.setDigestPending(true);
  await runProposalConfirmation({
    ...params,
    sourceIdml,
    onFailure: params.resetConfirmation,
    onDone: () => params.setDigestPending(false),
  });
}

export function useProposalConfirmation(params: {
  projectId: string;
  plan: VersionedIssuePlan;
  sourceIdml: UploadedFileRecord | undefined;
  mode: 'single' | 'issue';
  articleReadiness: EnrichedArticleReadinessItem[];
  issueEmphasisPalette: IssueEmphasisPaletteState;
  emphasisOverridesByArticleId: Record<string, ArticleEmphasisOverrideState>;
  proposalInputsKey: string;
  modeCountValid: boolean;
  allReady: boolean;
  confirmed: boolean;
  busy: boolean;
  disabled: boolean;
  onConfirmationChange: (confirmed: boolean) => void;
  onCompose: (payload: IssueCompositionRequest) => Promise<void> | void;
}) {
  const [proposalDigest, setProposalDigest] = useState('');
  const [confirmedProposal, setConfirmedProposal] = useState<IssueCompositionRequest | null>(null);
  const [confirmedProposalInputsKey, setConfirmedProposalInputsKey] = useState('');
  const [digestPending, setDigestPending] = useState(false);
  const mountedRef = useMountedRef();

  const resetConfirmation = useCallback(() => {
    setProposalDigest('');
    setConfirmedProposal(null);
    setConfirmedProposalInputsKey('');
    params.onConfirmationChange(false);
  }, [params.onConfirmationChange]);

  useEffect(() => {
    resetConfirmation();
  }, [params.proposalInputsKey, resetConfirmation]);

  const canCompose = canExecuteComposition({
    hasSourceIdml: Boolean(params.sourceIdml),
    modeCountValid: params.modeCountValid,
    allReady: params.allReady,
    confirmed: params.confirmed,
    hasDigest: Boolean(proposalDigest),
    inputsMatched: confirmedProposalInputsKey === params.proposalInputsKey,
    digestPending,
    busy: params.busy,
    disabled: params.disabled,
  });

  const buildProposal = async () => {
    if (isProposalSubmittable(canCompose, confirmedProposal, proposalDigest)) {
      await params.onCompose(confirmedProposal);
    }
  };

  const handleConfirm = async (checked: boolean) => {
    await executeProposalConfirmationToggle({
      ...params,
      checked,
      resetConfirmation,
      mountedRef,
      setDigestPending,
      onSuccess: (request, inputsKey, digest) => {
        setConfirmedProposal(request);
        setConfirmedProposalInputsKey(inputsKey);
        setProposalDigest(digest);
        params.onConfirmationChange(true);
      },
    });
  };

  return { proposalDigest, digestPending, canCompose, buildProposal, handleConfirm };
}

export function matchesInspectedBlockContext(
  inspected: InspectedSourceBlockState | null,
  context: Omit<InspectedSourceBlockState, 'sourceBlockId'>
): boolean {
  if (!inspected) return false;
  if (inspected.projectId !== context.projectId) return false;
  if (inspected.sourceIdmlFileId !== context.sourceIdmlFileId) return false;
  if (inspected.articleId !== context.articleId) return false;
  if (inspected.blockSearch !== context.blockSearch) return false;
  if (inspected.roleFilter !== context.roleFilter) return false;
  return inspected.statusFilter === context.statusFilter;
}

export function useComposerFilterPagination(
  projectId: string,
  sourceIdmlFileId: string,
  currentArticle: StructuredArticle | undefined
) {
  const [blockSearch, setBlockSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<ComposerBlockStatusFilter>('all');
  const [pageSize, setPageSize] = useState<ComposerPageSize>(25);
  const [col1Page, setCol1Page] = useState(1);
  const [col2Page, setCol2Page] = useState(1);
  const [inspectedSourceBlock, setInspectedSourceBlock] =
    useState<InspectedSourceBlockState | null>(null);

  const [reviewSearch, setReviewSearch] = useState('');
  const [reviewRoleFilter, setReviewRoleFilter] = useState('all');
  const [reviewStatusFilter, setReviewStatusFilter] = useState<ComposerBlockStatusFilter>('all');
  const [reviewPageSize, setReviewPageSize] = useState<ComposerPageSize>(25);
  const [reviewArticlePage, setReviewArticlePage] = useState(1);
  const [expandedReviewArticles, setExpandedReviewArticles] = useState<Record<string, boolean>>({});
  const [reviewBlockPages, setReviewBlockPages] = useState<Record<string, number>>({});

  useEffect(() => {
    setInspectedSourceBlock(null);
  }, [projectId, sourceIdmlFileId, currentArticle?.articleId]);

  useEffect(() => {
    setCol1Page(1);
    setCol2Page(1);
  }, [currentArticle?.articleId, blockSearch, roleFilter, statusFilter, pageSize]);

  useEffect(() => {
    setReviewBlockPages({});
  }, [reviewSearch, reviewRoleFilter, reviewStatusFilter, reviewPageSize]);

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

  return {
    blockSearch,
    setBlockSearch,
    roleFilter,
    setRoleFilter,
    statusFilter,
    setStatusFilter,
    pageSize,
    setPageSize,
    col1Page,
    setCol1Page,
    col2Page,
    setCol2Page,
    inspectedSourceBlock,
    setInspectedSourceBlock,
    openBlockForInspection,
    reviewSearch,
    setReviewSearch,
    reviewRoleFilter,
    setReviewRoleFilter,
    reviewStatusFilter,
    setReviewStatusFilter,
    reviewPageSize,
    setReviewPageSize,
    reviewArticlePage,
    setReviewArticlePage,
    expandedReviewArticles,
    setExpandedReviewArticles,
    reviewBlockPages,
    setReviewBlockPages,
  };
}

export function useComposerReadinessData(params: {
  projectId: string;
  selectedArticles: StructuredArticle[];
  mappingsByArticleAndBlock: Map<string, ComposerMapping>;
  issueEmphasisPalette: IssueEmphasisPaletteState;
  emphasisOverridesByArticleId: Record<string, ArticleEmphasisOverrideState>;
  compiledReportsByKey: Record<string, CompiledManuscriptResponse>;
  compiledErrorsByKey: Record<string, string>;
}) {
  const compiledContractsByArticleId = useMemo(
    () =>
      collectCompiledContracts(
        params.selectedArticles,
        params.projectId,
        params.compiledReportsByKey
      ),
    [params.selectedArticles, params.projectId, params.compiledReportsByKey]
  );

  const articleReadiness: EnrichedArticleReadinessItem[] = useMemo(
    () =>
      computeArticleReadiness(params.selectedArticles, params.mappingsByArticleAndBlock, {
        compiledContractsByArticleId,
        issueEmphasisPalette: params.issueEmphasisPalette,
        emphasisOverridesByArticleId: params.emphasisOverridesByArticleId,
      }).map((item) =>
        enrichReadinessItem(
          item,
          params.projectId,
          params.compiledReportsByKey,
          params.compiledErrorsByKey
        )
      ),
    [
      params.selectedArticles,
      params.mappingsByArticleAndBlock,
      compiledContractsByArticleId,
      params.issueEmphasisPalette,
      params.emphasisOverridesByArticleId,
      params.projectId,
      params.compiledReportsByKey,
      params.compiledErrorsByKey,
    ]
  );

  const sortedBlocksByArticleId = useMemo(() => {
    const map = new Map<string, ContentSegment[]>();
    for (const item of articleReadiness) map.set(item.article.articleId, item.blocks);
    return map;
  }, [articleReadiness]);

  const roleStyleDescriptorsByArticleId = useMemo(
    () => collectRoleStyleDescriptors(articleReadiness),
    [articleReadiness]
  );

  const issueEmphasisRequirements = useMemo(
    () =>
      summarizeIssueEmphasisRequirements({
        selectedArticles: params.selectedArticles,
        sortedBlocksByArticleId,
        styleGroupsByArticleId: roleStyleDescriptorsByArticleId,
        compiledContractsByArticleId,
      }),
    [
      params.selectedArticles,
      sortedBlocksByArticleId,
      roleStyleDescriptorsByArticleId,
      compiledContractsByArticleId,
    ]
  );

  const readinessByArticleId = useMemo(() => {
    const map = new Map<string, EnrichedArticleReadinessItem>();
    for (const item of articleReadiness) map.set(item.article.articleId, item);
    return map;
  }, [articleReadiness]);

  return { articleReadiness, issueEmphasisRequirements, readinessByArticleId };
}
