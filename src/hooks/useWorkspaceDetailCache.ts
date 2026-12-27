import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ArticleSummary,
  IdmlInspectionReport,
  IdmlInspectionReportSummary,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import type { api, WorkspaceSummary } from '../lib/api.ts';
import type { DesignerWorkspaceSelection } from '../components/DesignerContextSummary.tsx';
import type {
  NavSectionId,
  StatusBannerState,
  WorkspaceSessionController,
} from './useFolioWeaveWorkbench.ts';

export const MAX_CACHED_ARTICLE_DETAILS = 6;
export const MAX_CACHED_IDML_REPORT_DETAILS = 4;

export function makeDetailCacheKey(projectId: string, id: string, sha256: string): string {
  return `${projectId}:${id}:${sha256}`;
}

export function pruneDetailCacheForProject<T>(
  cache: Record<string, T>,
  activeProjectId: string,
  maxEntries: number,
  allowedKeys?: ReadonlySet<string>
): Record<string, T> {
  if (!activeProjectId || maxEntries <= 0) return {};
  const prefix = `${activeProjectId}:`;
  const matchingEntries = Object.entries(cache).filter(
    ([key]) => key.startsWith(prefix) && (!allowedKeys || allowedKeys.has(key))
  );
  const bounded =
    matchingEntries.length > maxEntries
      ? matchingEntries.slice(matchingEntries.length - maxEntries)
      : matchingEntries;
  return Object.fromEntries(bounded);
}

export function upsertBoundedDetailCache<T>(
  cache: Record<string, T>,
  key: string,
  value: T,
  activeProjectId: string,
  maxEntries: number
): Record<string, T> {
  if (!activeProjectId || maxEntries <= 0) return {};
  const prefix = `${activeProjectId}:`;
  if (!key.startsWith(prefix)) {
    return pruneDetailCacheForProject(cache, activeProjectId, maxEntries);
  }
  const entries = Object.entries(cache).filter(
    ([existingKey]) => existingKey.startsWith(prefix) && existingKey !== key
  );
  entries.push([key, value]);
  const bounded = entries.length > maxEntries ? entries.slice(entries.length - maxEntries) : entries;
  return Object.fromEntries(bounded);
}

export async function loadSessionSafeIdmlReportDetail(input: {
  projectId: string;
  fileId: string;
  sha256: string;
  sessionController: WorkspaceSessionController;
  signal?: AbortSignal;
  getCached: (key: string) => IdmlInspectionReport | undefined;
  fetchReport: (
    projectId: string,
    fileId: string,
    signal?: AbortSignal
  ) => Promise<IdmlInspectionReport>;
  onLoaded: (key: string, report: IdmlInspectionReport) => void;
}): Promise<IdmlInspectionReport | null> {
  const session = input.sessionController.getCurrentSession();
  if (session.projectId !== input.projectId || input.signal?.aborted) {
    return null;
  }
  const cacheKey = makeDetailCacheKey(input.projectId, input.fileId, input.sha256);
  const cached = input.getCached(cacheKey);
  if (cached) {
    return cached;
  }
  try {
    const full = await input.fetchReport(input.projectId, input.fileId, input.signal);
    if (input.signal?.aborted || !input.sessionController.isSessionCurrent(session)) {
      return null;
    }
    const resolvedKey = makeDetailCacheKey(input.projectId, full.fileId, full.sha256);
    input.onLoaded(resolvedKey, full);
    return full;
  } catch (err) {
    if (
      input.signal?.aborted ||
      !input.sessionController.isSessionCurrent(session) ||
      (err instanceof Error && err.name === 'AbortError')
    ) {
      return null;
    }
    throw err;
  }
}

export function resolveRequiredDetailTargets(input: {
  activeNav: NavSectionId;
  summary: WorkspaceSummary | null;
  selectedFileId: string | null;
  selectedIdmlFileId: string;
  selectedArticleId: string | null;
  designerSelection: DesignerWorkspaceSelection | null;
}): { articleIds: string[]; idmlFileIds: string[] } {
  const { activeNav, summary, selectedFileId, selectedIdmlFileId, selectedArticleId, designerSelection } = input;
  if (!summary) return { articleIds: [], idmlFileIds: [] };

  const idmlReportIds = Object.keys(summary.idmlReports);
  const articleIdSet = new Set(summary.articles.map((article) => article.articleId));
  const idmlSet = new Set(idmlReportIds);
  const activePlan = summary.issuePlans[0] ?? null;

  const uniqueValid = (candidates: Array<string | null | undefined>, allowed: ReadonlySet<string>): string[] => {
    const result: string[] = [];
    const seen = new Set<string>();
    for (const id of candidates) {
      if (!id || seen.has(id) || !allowed.has(id)) continue;
      seen.add(id);
      result.push(id);
    }
    return result;
  };

  switch (activeNav) {
    case 'dergi-arsivi': {
      const targetIdmlId =
        (selectedFileId && idmlSet.has(selectedFileId) ? selectedFileId : null) ??
        (selectedIdmlFileId && idmlSet.has(selectedIdmlFileId) ? selectedIdmlFileId : null) ??
        idmlReportIds[0] ??
        null;
      return {
        articleIds: [],
        idmlFileIds: targetIdmlId ? [targetIdmlId] : [],
      };
    }
    case 'icerik-kutuphanesi': {
      const targetArticleId =
        (selectedArticleId && articleIdSet.has(selectedArticleId) ? selectedArticleId : null) ??
        summary.articles[0]?.articleId ??
        null;
      return {
        articleIds: targetArticleId ? [targetArticleId] : [],
        idmlFileIds: [],
      };
    }
    case 'sayi-planlayici': {
      const planIdmlIds = (activePlan?.articles ?? []).map((item) => item.targetIssueFileId);
      return {
        articleIds: [],
        idmlFileIds: uniqueValid([...planIdmlIds, selectedIdmlFileId], idmlSet),
      };
    }
    case 'mizanpaj-calisma-alani': {
      const targetIdmlId =
        (designerSelection?.fileId && idmlSet.has(designerSelection.fileId) ? designerSelection.fileId : null) ??
        (selectedIdmlFileId && idmlSet.has(selectedIdmlFileId) ? selectedIdmlFileId : null) ??
        idmlReportIds[0] ??
        null;
      const planArticleIds = (activePlan?.articles ?? []).map((item) => item.articleId);
      return {
        articleIds: uniqueValid([designerSelection?.articleId, selectedArticleId, ...planArticleIds], articleIdSet),
        idmlFileIds: targetIdmlId ? [targetIdmlId] : [],
      };
    }
    case 'kalite-kontrol': {
      const reportsWithFindings = idmlReportIds.filter(
        (fileId) => (summary.idmlReports[fileId]?.findings.length ?? 0) > 0
      );
      return {
        articleIds: [],
        idmlFileIds: reportsWithFindings,
      };
    }
    default:
      return { articleIds: [], idmlFileIds: [] };
  }
}

export function useWorkspaceDetailCache(params: {
  apiClient: typeof api;
  activeNav: NavSectionId;
  activeSummary: WorkspaceSummary | null;
  selectedFileId: string | null;
  selectedIdmlFileId: string;
  selectedArticleId: string | null;
  designerSelection: DesignerWorkspaceSelection | null;
  sessionController: WorkspaceSessionController;
  setStatusBanner: (banner: StatusBannerState | null) => void;
}) {
  const {
    apiClient,
    activeNav,
    activeSummary,
    selectedFileId,
    selectedIdmlFileId,
    selectedArticleId,
    designerSelection,
    sessionController,
    setStatusBanner,
  } = params;

  const [articleDetailCache, setArticleDetailCache] = useState<Record<string, StructuredArticle>>({});
  const [idmlReportDetailCache, setIdmlReportDetailCache] = useState<Record<string, IdmlInspectionReport>>({});
  const idmlReportDetailCacheRef = useRef<Record<string, IdmlInspectionReport>>(idmlReportDetailCache);
  idmlReportDetailCacheRef.current = idmlReportDetailCache;
  const [isArticleDetailLoading, setIsArticleDetailLoading] = useState<boolean>(false);
  const [isIdmlDetailLoading, setIsIdmlDetailLoading] = useState<boolean>(false);
  const projectAbortControllerRef = useRef<AbortController>(new AbortController());

  useEffect(() => {
    return () => {
      projectAbortControllerRef.current.abort();
    };
  }, []);

  const resetForProjectSwitch = useCallback(() => {
    projectAbortControllerRef.current.abort();
    projectAbortControllerRef.current = new AbortController();
    idmlReportDetailCacheRef.current = {};
    setArticleDetailCache({});
    setIdmlReportDetailCache({});
  }, []);

  const pruneForSummary = useCallback((nextSummary: WorkspaceSummary) => {
    const allowedArticleKeys = new Set(
      nextSummary.articles.map((article) =>
        makeDetailCacheKey(nextSummary.project.projectId, article.articleId, article.sourceSha256)
      )
    );
    const allowedIdmlKeys = new Set(
      Object.values(nextSummary.idmlReports).map((report) =>
        makeDetailCacheKey(nextSummary.project.projectId, report.fileId, report.sha256)
      )
    );
    setArticleDetailCache((prev) =>
      pruneDetailCacheForProject(
        prev,
        nextSummary.project.projectId,
        MAX_CACHED_ARTICLE_DETAILS,
        allowedArticleKeys
      )
    );
    setIdmlReportDetailCache((prev) => {
      const pruned = pruneDetailCacheForProject(
        prev,
        nextSummary.project.projectId,
        MAX_CACHED_IDML_REPORT_DETAILS,
        allowedIdmlKeys
      );
      idmlReportDetailCacheRef.current = pruned;
      return pruned;
    });
  }, []);

  const seedIngestedDetails = useCallback(
    (projectId: string, article?: StructuredArticle, idmlReport?: IdmlInspectionReport) => {
      if (article) {
        const key = makeDetailCacheKey(projectId, article.articleId, article.sourceSha256);
        setArticleDetailCache((prev) =>
          upsertBoundedDetailCache(prev, key, article, projectId, MAX_CACHED_ARTICLE_DETAILS)
        );
      }
      if (idmlReport) {
        const key = makeDetailCacheKey(projectId, idmlReport.fileId, idmlReport.sha256);
        setIdmlReportDetailCache((prev) => {
          const next = upsertBoundedDetailCache(
            prev,
            key,
            idmlReport,
            projectId,
            MAX_CACHED_IDML_REPORT_DETAILS
          );
          idmlReportDetailCacheRef.current = next;
          return next;
        });
      }
    },
    []
  );

  const getCachedIdmlReport = useCallback(
    (projectId: string, fileId: string, sha256: string): IdmlInspectionReport | undefined =>
      idmlReportDetailCacheRef.current[makeDetailCacheKey(projectId, fileId, sha256)],
    []
  );

  const loadedIdmlReports = useMemo(() => {
    if (!activeSummary) return {} as Record<string, IdmlInspectionReport>;
    const result: Record<string, IdmlInspectionReport> = {};
    for (const [fileId, reportSummary] of Object.entries(activeSummary.idmlReports)) {
      const key = makeDetailCacheKey(activeSummary.project.projectId, fileId, reportSummary.sha256);
      const cached = idmlReportDetailCache[key];
      if (cached) result[fileId] = cached;
    }
    return result;
  }, [activeSummary, idmlReportDetailCache]);

  const loadedArticles = useMemo(() => {
    if (!activeSummary) return [] as StructuredArticle[];
    const result: StructuredArticle[] = [];
    for (const articleSummary of activeSummary.articles) {
      const key = makeDetailCacheKey(
        activeSummary.project.projectId,
        articleSummary.articleId,
        articleSummary.sourceSha256
      );
      const cached = articleDetailCache[key];
      if (cached) result.push(cached);
    }
    return result;
  }, [activeSummary, articleDetailCache]);

  const hydratedIdmlReports = useMemo(() => {
    if (!activeSummary) return {} as Record<string, IdmlInspectionReport | IdmlInspectionReportSummary>;
    return {
      ...activeSummary.idmlReports,
      ...loadedIdmlReports,
    };
  }, [activeSummary, loadedIdmlReports]);

  const hydratedArticles = useMemo(() => {
    if (!activeSummary) return [] as Array<StructuredArticle | ArticleSummary>;
    return activeSummary.articles.map((articleSummary) => {
      const key = makeDetailCacheKey(
        activeSummary.project.projectId,
        articleSummary.articleId,
        articleSummary.sourceSha256
      );
      return articleDetailCache[key] ?? articleSummary;
    });
  }, [activeSummary, articleDetailCache]);

  const selectedArticleDetail = useMemo(() => {
    if (!activeSummary) return null;
    const targetId = selectedArticleId ?? activeSummary.articles[0]?.articleId ?? null;
    if (!targetId) return null;
    const articleSummary = activeSummary.articles.find((article) => article.articleId === targetId);
    if (!articleSummary) return null;
    const key = makeDetailCacheKey(
      activeSummary.project.projectId,
      articleSummary.articleId,
      articleSummary.sourceSha256
    );
    return articleDetailCache[key] ?? null;
  }, [activeSummary, articleDetailCache, selectedArticleId]);

  useEffect(() => {
    if (!activeSummary) {
      setIsArticleDetailLoading(false);
      setIsIdmlDetailLoading(false);
      return;
    }

    const projectId = activeSummary.project.projectId;
    const session = sessionController.getCurrentSession();
    const targets = resolveRequiredDetailTargets({
      activeNav,
      summary: activeSummary,
      selectedFileId,
      selectedIdmlFileId,
      selectedArticleId,
      designerSelection,
    });

    const missingArticles = targets.articleIds
      .map((articleId) => activeSummary.articles.find((article) => article.articleId === articleId))
      .filter((article): article is ArticleSummary => {
        if (!article) return false;
        const key = makeDetailCacheKey(projectId, article.articleId, article.sourceSha256);
        return !articleDetailCache[key];
      });

    const missingIdmlReports = targets.idmlFileIds
      .map((fileId) => activeSummary.idmlReports[fileId])
      .filter((report): report is IdmlInspectionReportSummary => {
        if (!report) return false;
        const key = makeDetailCacheKey(projectId, report.fileId, report.sha256);
        return !idmlReportDetailCache[key];
      });

    if (missingArticles.length === 0 && missingIdmlReports.length === 0) {
      setIsArticleDetailLoading(false);
      setIsIdmlDetailLoading(false);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;

    const isAbortError = (err: unknown): boolean =>
      cancelled ||
      controller.signal.aborted ||
      (err instanceof Error && err.name === 'AbortError');

    if (missingArticles.length > 0) {
      setIsArticleDetailLoading(true);
      void Promise.all(
        missingArticles.map(async (articleSummary) => {
          const full = await apiClient.getProjectArticle(
            projectId,
            articleSummary.articleId,
            controller.signal
          );
          return {
            key: makeDetailCacheKey(projectId, full.articleId, full.sourceSha256),
            article: full,
          };
        })
      )
        .then((fetched) => {
          if (cancelled || controller.signal.aborted || !sessionController.isSessionCurrent(session)) return;
          setArticleDetailCache((prev) => {
            let next = prev;
            for (const entry of fetched) {
              next = upsertBoundedDetailCache(
                next,
                entry.key,
                entry.article,
                projectId,
                MAX_CACHED_ARTICLE_DETAILS
              );
            }
            return next;
          });
        })
        .catch((err) => {
          if (isAbortError(err) || !sessionController.isSessionCurrent(session)) return;
          setStatusBanner({ type: 'error', text: (err as Error).message });
        })
        .finally(() => {
          if (!cancelled && sessionController.isSessionCurrent(session)) {
            setIsArticleDetailLoading(false);
          }
        });
    } else {
      setIsArticleDetailLoading(false);
    }

    if (missingIdmlReports.length > 0) {
      setIsIdmlDetailLoading(true);
      void Promise.all(
        missingIdmlReports.map(async (reportSummary) => {
          const full = await apiClient.getProjectIdmlReport(
            projectId,
            reportSummary.fileId,
            controller.signal
          );
          return {
            key: makeDetailCacheKey(projectId, full.fileId, full.sha256),
            report: full,
          };
        })
      )
        .then((fetched) => {
          if (cancelled || controller.signal.aborted || !sessionController.isSessionCurrent(session)) return;
          setIdmlReportDetailCache((prev) => {
            let next = prev;
            for (const entry of fetched) {
              next = upsertBoundedDetailCache(
                next,
                entry.key,
                entry.report,
                projectId,
                MAX_CACHED_IDML_REPORT_DETAILS
              );
            }
            idmlReportDetailCacheRef.current = next;
            return next;
          });
        })
        .catch((err) => {
          if (isAbortError(err) || !sessionController.isSessionCurrent(session)) return;
          setStatusBanner({ type: 'error', text: (err as Error).message });
        })
        .finally(() => {
          if (!cancelled && sessionController.isSessionCurrent(session)) {
            setIsIdmlDetailLoading(false);
          }
        });
    } else {
      setIsIdmlDetailLoading(false);
    }

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    activeNav,
    activeSummary,
    apiClient,
    articleDetailCache,
    designerSelection,
    idmlReportDetailCache,
    selectedArticleId,
    selectedFileId,
    selectedIdmlFileId,
    sessionController,
    setStatusBanner,
  ]);

  const ensureIdmlReportDetail = useCallback(
    async (fileId: string): Promise<IdmlInspectionReport | null> => {
      if (!activeSummary) return null;
      const projectId = activeSummary.project.projectId;
      const reportSummary = activeSummary.idmlReports[fileId];
      if (!reportSummary) return null;
      return loadSessionSafeIdmlReportDetail({
        projectId,
        fileId,
        sha256: reportSummary.sha256,
        sessionController,
        signal: projectAbortControllerRef.current.signal,
        getCached: (key) => idmlReportDetailCacheRef.current[key],
        fetchReport: (pid, fid, sig) => apiClient.getProjectIdmlReport(pid, fid, sig),
        onLoaded: (key, full) => {
          setIdmlReportDetailCache((prev) => {
            const next = upsertBoundedDetailCache(
              prev,
              key,
              full,
              projectId,
              MAX_CACHED_IDML_REPORT_DETAILS
            );
            idmlReportDetailCacheRef.current = next;
            return next;
          });
        },
      });
    },
    [activeSummary, apiClient, sessionController]
  );

  return {
    loadedIdmlReports,
    loadedArticles,
    hydratedIdmlReports,
    hydratedArticles,
    selectedArticleDetail,
    isArticleDetailLoading,
    isIdmlDetailLoading,
    resetForProjectSwitch,
    pruneForSummary,
    seedIngestedDetails,
    getCachedIdmlReport,
    ensureIdmlReportDetail,
  };
}
