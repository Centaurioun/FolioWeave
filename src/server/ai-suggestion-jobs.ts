import { randomUUID } from 'node:crypto';
import {
  AIArticleProposal,
  AIArticleProposalSchema,
  AISuggestionFallbackReason,
  AISuggestionJob,
  AISuggestionJobMode,
  AISuggestionJobSchema,
  LayoutArchetype,
  SCHEMA_VERSION,
  StructuredArticle,
} from '../../packages/contracts/src/index.ts';
import { recommendArchetypes } from '../../packages/issue-planner/src/index.ts';
import {
  AIProviderAbortedError,
  AIProviderTimeoutError,
  DEFAULT_GEMINI_TIMEOUT_MS,
  suggestArticleArchetypeWithGemini,
} from '../../packages/ai-provider/src/index.ts';

export const DEFAULT_AI_JOB_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_AI_JOBS_PER_PROJECT = 32;
const DEFAULT_MAX_TOTAL_AI_JOBS = 256;

interface InternalAISuggestionJob {
  job: AISuggestionJob;
  createdAtMs: number;
  updatedAtMs: number;
  abortController?: AbortController;
  timeoutHandle?: ReturnType<typeof setTimeout>;
  cancelledByUser?: boolean;
  timedOut?: boolean;
}

export interface AISuggestionJobManagerOptions {
  now?: () => number;
  ttlMs?: number;
  maxJobsPerProject?: number;
  maxTotalJobs?: number;
  defaultTimeoutMs?: number;
}

function isTerminalState(state: AISuggestionJob['state']): boolean {
  return (
    state === 'completed' ||
    state === 'completed-fallback' ||
    state === 'cancelled' ||
    state === 'failed'
  );
}

function isTimeoutError(error: unknown): boolean {
  if (error instanceof AIProviderTimeoutError) return true;
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return (error as { code?: unknown }).code === 'AI_PROVIDER_TIMEOUT';
  }
  return false;
}

function isAbortError(error: unknown): boolean {
  if (error instanceof AIProviderAbortedError) return true;
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { name?: unknown; code?: unknown };
    if (candidate.code === 'AI_PROVIDER_ABORTED' || candidate.name === 'AbortError') {
      return true;
    }
  }
  return false;
}

/**
 * Deterministic, zero-network fallback proposal backed by recommendArchetypes.
 */
export function buildDeterministicOfflineProposal(
  article: StructuredArticle,
  archetypes: ReadonlyArray<LayoutArchetype>,
  reason: AISuggestionFallbackReason = 'offline',
): AIArticleProposal {
  const recommendations = recommendArchetypes(article, archetypes, 3);
  const dedupedIds = [...new Set(recommendations.map((rec) => rec.archetypeId))];

  const reasonPrefix =
    reason === 'timeout'
      ? 'Gemini zaman aşımına uğradığı için yerel deterministik yedek sıralama uygulandı.'
      : reason === 'provider-error'
        ? 'Gemini isteği tamamlanamadığı için yerel deterministik yedek sıralama uygulandı.'
        : 'Çevrimdışı yerel deterministik arketip sıralaması (ağ çağrısı olmadan) uygulandı.';

  const unknowns: string[] = ['deterministic-offline-heuristic'];
  if (reason === 'timeout') unknowns.push('gemini-timeout-fallback');
  if (reason === 'provider-error') unknowns.push('gemini-error-fallback');

  if (dedupedIds.length === 0) {
    unknowns.push('no-matching-archetype');
    return AIArticleProposalSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      articleId: article.articleId,
      suggestedEditorialType: article.editorialType,
      recommendedArchetypeIds: [],
      rationale: `${reasonPrefix} Uygun (reddedilmemiş) kayıtlı mizanpaj arketipi bulunamadı; tasarımcı incelemesi gerekir.`,
      confidence: 0,
      unknowns,
      reviewRequired: true,
      source: 'deterministic-offline',
      matchStatus: 'no-match',
    });
  }

  const top = recommendations[0]!;
  const confidence = Number.isFinite(top.score) ? Math.max(0, Math.min(1, top.score)) : 0;

  return AIArticleProposalSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    suggestedEditorialType: article.editorialType,
    recommendedArchetypeIds: dedupedIds,
    rationale: `${reasonPrefix} ${top.rationale}`,
    confidence,
    unknowns,
    reviewRequired: true,
    source: 'deterministic-offline',
    matchStatus: 'matched',
  });
}

function normalizeGeminiProposal(
  article: StructuredArticle,
  proposal: AIArticleProposal,
): AIArticleProposal {
  const dedupedIds = [...new Set(proposal.recommendedArchetypeIds)];
  const matchStatus = proposal.matchStatus ?? (dedupedIds.length > 0 ? 'matched' : 'no-match');
  const rationale = proposal.rationale.trim()
    || (dedupedIds.length > 0
      ? 'Yapısal özet üzerinden aday arketipler sıralandı; tasarımcı doğrulaması gerekir.'
      : 'Yapısal özet mevcut onaylı/aday arketiplerle güvenilir biçimde eşleşmedi; tasarımcı incelemesi gerekir.');
  const confidence = Number.isFinite(proposal.confidence)
    ? Math.max(0, Math.min(1, proposal.confidence))
    : dedupedIds.length > 0 ? 0.5 : 0;

  return AIArticleProposalSchema.parse({
    ...proposal,
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    recommendedArchetypeIds: matchStatus === 'no-match' ? [] : dedupedIds,
    rationale,
    confidence,
    reviewRequired: true,
    source: proposal.source ?? 'gemini',
    matchStatus,
  });
}

/**
 * Volatile, in-memory AI suggestion job manager.
 * Intentionally never persisted to disk, bounded per project with TTL eviction,
 * and never exposes raw provider payloads or exception messages in job status.
 */
export class AISuggestionJobManager {
  private readonly jobs = new Map<string, InternalAISuggestionJob>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxJobsPerProject: number;
  private readonly maxTotalJobs: number;
  private readonly defaultTimeoutMs: number;

  constructor(options: AISuggestionJobManagerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_AI_JOB_TTL_MS);
    this.maxJobsPerProject = Math.max(1, options.maxJobsPerProject ?? DEFAULT_MAX_AI_JOBS_PER_PROJECT);
    this.maxTotalJobs = Math.max(this.maxJobsPerProject, options.maxTotalJobs ?? DEFAULT_MAX_TOTAL_AI_JOBS);
    this.defaultTimeoutMs = Math.max(1, options.defaultTimeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS);
  }

  get activeJobCount(): number {
    this.sweep();
    return this.jobs.size;
  }

  startJob(params: {
    projectId: string;
    article: StructuredArticle;
    archetypes: ReadonlyArray<LayoutArchetype>;
    mode: AISuggestionJobMode;
    allowFallback?: boolean;
    timeoutMs?: number;
    provider?: typeof suggestArticleArchetypeWithGemini;
  }): AISuggestionJob {
    this.sweep();
    this.enforceCapacity(params.projectId);

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const jobId = `aijob-${randomUUID()}`;
    const allowFallback = params.allowFallback !== false;

    if (params.mode === 'offline') {
      const proposal = buildDeterministicOfflineProposal(params.article, params.archetypes, 'offline');
      const job: AISuggestionJob = AISuggestionJobSchema.parse({
        schemaVersion: SCHEMA_VERSION,
        jobId,
        projectId: params.projectId,
        articleId: params.article.articleId,
        mode: 'offline',
        state: 'completed-fallback',
        stage: 'completed-fallback',
        fallbackReason: 'offline',
        proposal,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: nowIso,
        cancellable: false,
      });
      this.jobs.set(jobId, {
        job,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      });
      return this.cloneJob(job);
    }

    const abortController = new AbortController();
    const effectiveTimeoutMs = Math.max(1, params.timeoutMs ?? this.defaultTimeoutMs);

    const initialJob: AISuggestionJob = AISuggestionJobSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      jobId,
      projectId: params.projectId,
      articleId: params.article.articleId,
      mode: 'gemini',
      state: 'running',
      stage: 'calling-gemini',
      createdAt: nowIso,
      updatedAt: nowIso,
      cancellable: true,
    });

    const record: InternalAISuggestionJob = {
      job: initialJob,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      abortController,
      cancelledByUser: false,
      timedOut: false,
    };

    record.timeoutHandle = setTimeout(() => {
      if (isTerminalState(record.job.state)) return;
      record.timedOut = true;
      abortController.abort();
      this.finishWithTimeout(record, params.article, params.archetypes, allowFallback);
    }, effectiveTimeoutMs);

    this.jobs.set(jobId, record);

    const providerFn = params.provider ?? suggestArticleArchetypeWithGemini;
    void Promise.resolve()
      .then(() =>
        providerFn(params.article, params.archetypes, {
          signal: abortController.signal,
          timeoutMs: effectiveTimeoutMs,
        }),
      )
      .then(
        (rawProposal) => {
          this.clearTimer(record);
          if (isTerminalState(record.job.state) || record.cancelledByUser || record.timedOut) {
            return;
          }
          const completedMs = this.now();
          const completedIso = new Date(completedMs).toISOString();
          const normalized = normalizeGeminiProposal(params.article, rawProposal);
          record.updatedAtMs = completedMs;
          record.job = AISuggestionJobSchema.parse({
            ...record.job,
            state: 'completed',
            stage: 'completed',
            proposal: normalized,
            updatedAt: completedIso,
            completedAt: completedIso,
            cancellable: false,
          });
        },
        (error: unknown) => {
          this.clearTimer(record);
          if (isTerminalState(record.job.state) || record.cancelledByUser) {
            return;
          }
          if (record.timedOut || isTimeoutError(error)) {
            this.finishWithTimeout(record, params.article, params.archetypes, allowFallback);
            return;
          }
          if (isAbortError(error)) {
            const cancelledMs = this.now();
            const cancelledIso = new Date(cancelledMs).toISOString();
            record.updatedAtMs = cancelledMs;
            record.job = AISuggestionJobSchema.parse({
              ...record.job,
              state: 'cancelled',
              stage: 'cancelled',
              fallbackReason: 'cancelled',
              updatedAt: cancelledIso,
              completedAt: cancelledIso,
              cancellable: false,
            });
            return;
          }
          const failedMs = this.now();
          const failedIso = new Date(failedMs).toISOString();
          record.updatedAtMs = failedMs;
          // Never expose raw provider exceptions or credentials in job status payloads.
          record.job = AISuggestionJobSchema.parse({
            ...record.job,
            state: 'failed',
            stage: 'failed',
            errorCode: 'AI_PROVIDER_REQUEST_FAILED',
            updatedAt: failedIso,
            completedAt: failedIso,
            cancellable: false,
          });
        },
      );

    return this.cloneJob(record.job);
  }

  getJob(jobId: string, projectId?: string): AISuggestionJob | undefined {
    this.sweep();
    const record = this.jobs.get(jobId);
    if (!record) return undefined;
    if (projectId && record.job.projectId !== projectId) return undefined;
    return this.cloneJob(record.job);
  }

  cancelJob(jobId: string, projectId?: string): { job: AISuggestionJob; cancelled: boolean } | undefined {
    this.sweep();
    const record = this.jobs.get(jobId);
    if (!record) return undefined;
    if (projectId && record.job.projectId !== projectId) return undefined;

    if (isTerminalState(record.job.state)) {
      return { job: this.cloneJob(record.job), cancelled: false };
    }

    record.cancelledByUser = true;
    this.clearTimer(record);
    const cancelledMs = this.now();
    const cancelledIso = new Date(cancelledMs).toISOString();
    record.updatedAtMs = cancelledMs;
    record.job = AISuggestionJobSchema.parse({
      ...record.job,
      state: 'cancelled',
      stage: 'cancelled',
      fallbackReason: 'cancelled',
      updatedAt: cancelledIso,
      completedAt: cancelledIso,
      cancellable: false,
    });
    record.abortController?.abort();

    return { job: this.cloneJob(record.job), cancelled: true };
  }

  dispose(): void {
    for (const record of this.jobs.values()) {
      this.clearTimer(record);
      record.abortController?.abort();
    }
    this.jobs.clear();
  }

  private finishWithTimeout(
    record: InternalAISuggestionJob,
    article: StructuredArticle,
    archetypes: ReadonlyArray<LayoutArchetype>,
    allowFallback: boolean,
  ): void {
    if (isTerminalState(record.job.state) || record.cancelledByUser) return;
    const completedMs = this.now();
    const completedIso = new Date(completedMs).toISOString();
    record.updatedAtMs = completedMs;
    if (allowFallback) {
      const proposal = buildDeterministicOfflineProposal(article, archetypes, 'timeout');
      record.job = AISuggestionJobSchema.parse({
        ...record.job,
        state: 'completed-fallback',
        stage: 'completed-fallback',
        fallbackReason: 'timeout',
        proposal,
        updatedAt: completedIso,
        completedAt: completedIso,
        cancellable: false,
      });
    } else {
      record.job = AISuggestionJobSchema.parse({
        ...record.job,
        state: 'failed',
        stage: 'failed',
        errorCode: 'AI_PROVIDER_TIMEOUT',
        updatedAt: completedIso,
        completedAt: completedIso,
        cancellable: false,
      });
    }
  }

  private clearTimer(record: InternalAISuggestionJob): void {
    if (record.timeoutHandle !== undefined) {
      clearTimeout(record.timeoutHandle);
      record.timeoutHandle = undefined;
    }
  }

  private sweep(): void {
    const nowMs = this.now();
    for (const [jobId, record] of this.jobs) {
      if (isTerminalState(record.job.state) && nowMs - record.updatedAtMs >= this.ttlMs) {
        this.clearTimer(record);
        this.jobs.delete(jobId);
      }
    }
  }

  private enforceCapacity(projectId: string): void {
    const projectRecords = Array.from(this.jobs.entries())
      .filter(([, record]) => record.job.projectId === projectId)
      .sort((a, b) => a[1].updatedAtMs - b[1].updatedAtMs);

    let toRemove = projectRecords.length - (this.maxJobsPerProject - 1);
    for (const [jobId, record] of projectRecords) {
      if (toRemove <= 0) break;
      if (isTerminalState(record.job.state)) {
        this.clearTimer(record);
        this.jobs.delete(jobId);
        toRemove--;
      }
    }

    if (this.jobs.size >= this.maxTotalJobs) {
      const allTerminal = Array.from(this.jobs.entries())
        .filter(([, record]) => isTerminalState(record.job.state))
        .sort((a, b) => a[1].updatedAtMs - b[1].updatedAtMs);
      for (const [jobId, record] of allTerminal) {
        if (this.jobs.size < this.maxTotalJobs) break;
        this.clearTimer(record);
        this.jobs.delete(jobId);
      }
    }
  }

  private cloneJob(job: AISuggestionJob): AISuggestionJob {
    return structuredClone(job);
  }
}
