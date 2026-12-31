import crypto from 'node:crypto';
import { evaluateLiveNativeBridgeStatus } from '../packages/native-bridge/src/live-bridge-status.ts';
import { inspectAuthorityStorage } from '../src/server/execution-authority-files.ts';
import { suggestArticleArchetypeWithGemini } from '../packages/ai-provider/src/index.ts';
import { AI_CONSENT_PURPOSE, AI_CONSENT_RETENTION, AI_CONSENT_SCOPE } from '../src/server/ai-consent.ts';
import { IdempotencyConflictError } from '../src/server/native-job-store.ts';
import { isProjectWriterAuthorityError } from '../src/server/writer-authority.ts';
import { canonicalJson, getCookie, type ServerRouteContext } from './server-context.ts';

export function registerAiDisclosureRoute(ctx: ServerRouteContext): void {
  ctx.app.get('/api/ai/disclosure', (_req, res) =>
    res.json({
      provider: 'Google Gemini API',
      purpose: AI_CONSENT_PURPOSE,
      scope: AI_CONSENT_SCOPE,
      retention: AI_CONSENT_RETENTION,
      disclosureVersion: 'gemini-minimized-v1',
    })
  );
}

export function registerRenderAndAiRoutes(ctx: ServerRouteContext): void {
  const {
    app,
    repository,
    artifactStore,
    jobStore,
    aiConsentGrants,
    dryRunAdapter,
    indesignAdapter,
    options,
    assertWritable,
    wrapWriterRoute,
  } = ctx;

  // Read-only, project-scoped projection for durable job history. Keep host/worker
  // lifecycle material private to the local job journal.
  app.get('/api/render-jobs', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const projectId = req.query.projectId;
    if (typeof projectId !== 'string' || !projectId.trim()) {
      return res.status(400).json({ error: 'PROJECT_ID_REQUIRED' });
    }
    if (!repository.hasProject(projectId)) return res.status(404).json({ error: 'PROJECT_NOT_FOUND' });
    const jobs = (await jobStore.list())
      .filter((job) => job.projectId === projectId)
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
      .map((job) => ({
        jobId: job.jobId,
        state: job.state,
        jobVersion: job.jobVersion,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        ...(job.failureCode ? { failureCode: job.failureCode } : {}),
        resultArtifactIds: job.resultArtifactIds ?? [],
      }));
    return res.json({ jobs });
  });

  // 15. POST /api/render-jobs
  app.post('/api/render-jobs', wrapWriterRoute(async (req, res) => {
    const liveStatus = await evaluateLiveNativeBridgeStatus(app, {
      automaticLocal: Boolean(app.locals.automaticLocal),
      localPairingEnabled: ctx.localPairing.enabled,
      sessionAuthenticated: Boolean(ctx.localPairing.authenticate(getCookie(req, 'folio_local_session'))),
      executionAuthorityProvisioned: inspectAuthorityStorage(ctx.executionAuthorityRoot) === 'present',
      approvalKeyConfigured: Boolean(ctx.approvalHmacKey),
    });
    const nativeMutationEnabled = liveStatus.nativeMutationEnabled;
    try {
      const { adapterId, projectId, issuePlanId, sourceFileId, idempotencyKey } = req.body ?? {};
      const adapter =
        adapterId === 'adobe-indesign-uxp-bridge' ? indesignAdapter : dryRunAdapter;

      if (adapter === indesignAdapter) {
        const result = await adapter.render({
          projectId: String(projectId || 'project-demo-mizan'),
          issuePlanId: String(issuePlanId || 'plan-demo-01'),
          designProfileVersion: '0.1.0',
          approvedOperations: [],
          outputDirectoryId: 'ephemeral-out',
        });
        return res.json({
          ...result,
          nativeMutationEnabled,
          ...(nativeMutationEnabled
            ? {
                coordinatedExecutionEndpoint: '/api/operations/execution-authority/execute',
                warnings: [
                  'Canlı Adobe InDesign köprüsü etkin; koordineli native üretim için /api/operations/execution-authority/* akışını kullanın.',
                ],
              }
            : {}),
        });
      }

      if (typeof projectId !== 'string' || typeof issuePlanId !== 'string' ||
          typeof sourceFileId !== 'string' || typeof idempotencyKey !== 'string' ||
          !idempotencyKey.trim() || idempotencyKey.length > 256) {
        return res.status(400).json({ error: 'PROJECT_PLAN_SOURCE_AND_IDEMPOTENCY_KEY_REQUIRED', nativeMutationEnabled: false });
      }
      const hasProject = repository.hasProject(projectId);
      const rawPlan = repository.getIssuePlan(issuePlanId);
      const plan = rawPlan?.projectId === projectId ? rawPlan : undefined;
      const rawSourceFile = repository.getFile(sourceFileId);
      const sourceFile = rawSourceFile && rawSourceFile.projectId === projectId && rawSourceFile.kind === 'idml' ? rawSourceFile : undefined;
      if (!hasProject || !plan || !sourceFile) {
        return res.status(404).json({ error: 'PROJECT_PLAN_OR_SOURCE_NOT_FOUND', nativeMutationEnabled: false });
      }
      const linkedArtifactId = repository.getFileArtifactId(sourceFileId);
      let sourceArtifact = linkedArtifactId ? await artifactStore.get(linkedArtifactId) : undefined;
      if (!sourceArtifact) {
        sourceArtifact = (await artifactStore.list()).find((item) =>
          item.kind === 'source' && item.projectId === projectId && item.sha256 === sourceFile.sha256
        );
      }
      let sourceBytes: Buffer | undefined;
      if (sourceArtifact) {
        if (sourceArtifact.sha256 !== sourceFile.sha256 || sourceArtifact.sizeBytes !== sourceFile.sizeBytes) {
          return res.status(409).json({ error: 'SOURCE_ARTIFACT_IDENTITY_MISMATCH', nativeMutationEnabled: false });
        }
        sourceBytes = await artifactStore.read(sourceArtifact.artifactId);
      } else {
        sourceBytes = await repository.readFileBuffer(sourceFileId);
        if (!sourceBytes) {
          return res.status(404).json({ error: 'PROJECT_PLAN_OR_SOURCE_NOT_FOUND', nativeMutationEnabled: false });
        }
        assertWritable();
        sourceArtifact = await artifactStore.putSource({ projectId, bytes: sourceBytes });
        if (sourceArtifact.sha256 !== sourceFile.sha256 || sourceArtifact.sizeBytes !== sourceFile.sizeBytes) {
          return res.status(409).json({ error: 'SOURCE_ARTIFACT_IDENTITY_MISMATCH', nativeMutationEnabled: false });
        }
        const persistedSource = await artifactStore.read(sourceArtifact.artifactId);
        if (!persistedSource.equals(sourceBytes)) {
          return res.status(409).json({ error: 'SOURCE_ARTIFACT_CONTENT_MISMATCH', nativeMutationEnabled: false });
        }
      }

      const requestIdentity = {
        projectId,
        issuePlanId,
        issuePlanVersion: plan.version,
        sourceFileId,
        sourceArtifactId: sourceArtifact.artifactId,
        sourceSha256: sourceArtifact.sha256,
        mode: 'inspect' as const,
        adapterId: String(adapterId || adapter.id),
      };
      const requestDigest = crypto.createHash('sha256').update(canonicalJson(requestIdentity)).digest('hex');
      const existing = await jobStore.findIdempotent(projectId, idempotencyKey);
      if (existing) {
        if (existing.requestDigest !== requestDigest) throw new IdempotencyConflictError();
        const artifacts = [];
        for (const artifactId of existing.resultArtifactIds ?? []) {
          const metadata = await artifactStore.get(artifactId);
          if (!metadata || !(await artifactStore.read(artifactId))) {
            return res.status(409).json({ error: 'PERSISTED_JOB_ARTIFACT_INTEGRITY_FAILURE', nativeMutationEnabled: false });
          }
          artifacts.push({ kind: 'report' as const, fileId: metadata.artifactId, sha256: metadata.sha256, validationStatus: metadata.validationStatus });
        }
        return res.status(200).json({
          jobId: existing.jobId,
          status: existing.state === 'succeeded' ? 'structurally-validated' : existing.state,
          artifacts,
          warnings: ['Kalıcı idempotent iş kaydı döndürüldü; geçici renderer ayrıntıları saklanmaz.'],
          job: existing,
          nativeMutationEnabled: false,
        });
      }

      assertWritable();
      let job = await jobStore.create({
        projectId,
        idempotencyKey,
        requestDigest,
        mode: 'inspect',
        documentId: sourceFile.fileId,
        sourceArtifactId: sourceArtifact.artifactId,
        sourceSha256: sourceArtifact.sha256,
        issuePlanId,
        issuePlanVersion: plan.version,
      });
      try {
        job = await jobStore.transition(job.jobId, 'running');
      } catch {
        const raced = await jobStore.findIdempotent(projectId, idempotencyKey);
        if (raced) return res.status(200).json({ jobId: raced.jobId, status: raced.state, artifacts: [], warnings: [], job: raced, nativeMutationEnabled: false });
        throw new Error('NATIVE_JOB_START_FAILED');
      }

      const result = await adapter.render({
        projectId,
        issuePlanId,
        designProfileVersion: '0.1.0',
        approvedOperations: [],
        outputDirectoryId: 'ephemeral-out',
      });
      const reportBytes = Buffer.from(JSON.stringify({
        schemaVersion: 1,
        reportType: 'folio-weave-dry-run-summary',
        jobId: job.jobId,
        adapterId: adapter.id,
        rendererStatus: result.status,
        sourceSha256: sourceArtifact.sha256,
        issuePlanId,
        issuePlanVersion: plan.version,
        warnings: result.warnings,
        recordedAt: new Date().toISOString(),
      }));
      const reportArtifact = await artifactStore.putDerivative({
        projectId,
        sourceArtifactId: sourceArtifact.artifactId,
        jobId: job.jobId,
        bytes: reportBytes,
        validationStatus: 'structural',
      });
      job = await jobStore.transition(job.jobId, result.status === 'failed' || result.status === 'not-configured' ? 'failed' : 'succeeded',
        result.status === 'failed' || result.status === 'not-configured'
          ? { failureCode: result.status, resultArtifactIds: [reportArtifact.artifactId] }
          : { resultArtifactIds: [reportArtifact.artifactId] });
      return res.status(201).json({
        ...result,
        jobId: job.jobId,
        job,
        artifacts: [{ kind: 'report', fileId: reportArtifact.artifactId, sha256: reportArtifact.sha256, validationStatus: reportArtifact.validationStatus }],
        nativeMutationEnabled: false,
      });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      if (err instanceof IdempotencyConflictError) {
        return res.status(409).json({ error: 'IDEMPOTENCY_KEY_REQUEST_CONFLICT', nativeMutationEnabled: false });
      }
      return res.status(400).json({ error: (err as Error).message, nativeMutationEnabled: false });
    }
  }));

  // 16. Explicit, short-lived consent and single-use Gemini request.
  app.post('/api/ai/consent', (req, res) => {
    const { projectId, articleId, disclosureVersion, confirmed } = req.body ?? {};
    if (confirmed !== true || disclosureVersion !== 'gemini-minimized-v1') return res.status(400).json({ error: 'AI_DISCLOSURE_CONFIRMATION_REQUIRED' });
    const normalizedProjectId = String(projectId || '');
    const project = repository.getProject(normalizedProjectId);
    const candidateArticle = typeof articleId === 'string' ? repository.getArticle(articleId) : undefined;
    const sourceFile = candidateArticle ? repository.getFile(candidateArticle.sourceFileId) : undefined;
    const article = candidateArticle && sourceFile?.projectId === normalizedProjectId ? candidateArticle : undefined;
    if (!project || !article) return res.status(404).json({ error: 'AI_ARTICLE_NOT_FOUND' });
    const grant = aiConsentGrants.issue(project.projectId, article.articleId, article.sourceSha256);
    return res.status(201).json({ grant, expiresInMs: 120000 });
  });

  app.post('/api/ai/consent/revoke', (req, res) => {
    const token = typeof req.body?.grant === 'string' ? req.body.grant : '';
    return res.json({ revoked: token ? aiConsentGrants.revoke(token) : false });
  });

  app.post('/api/ai/suggest-article', async (req, res) => {
    const { projectId, articleId, grant } = req.body ?? {};
    const normalizedProjectId = String(projectId || '');
    const project = repository.getProject(normalizedProjectId);
    const candidateArticle = typeof articleId === 'string' ? repository.getArticle(articleId) : undefined;
    const sourceFile = candidateArticle ? repository.getFile(candidateArticle.sourceFileId) : undefined;
    const article = candidateArticle && sourceFile?.projectId === normalizedProjectId ? candidateArticle : undefined;
    if (!project || !article) return res.status(404).json({ error: 'AI_ARTICLE_NOT_FOUND' });
    if (typeof grant !== 'string' || !aiConsentGrants.consume(grant, project.projectId, article.articleId, article.sourceSha256)) return res.status(403).json({ error: 'AI_CONSENT_REQUIRED_OR_EXPIRED' });
    try {
      const archetypes = repository.getProjectArchetypes(project.projectId);
      const proposal = await (options.aiSuggestionProvider ?? suggestArticleArchetypeWithGemini)(article, archetypes);
      return res.json({ proposal });
    } catch {
      // Provider exceptions can contain request payloads, account identifiers, or credentials.
      return res.status(502).json({ error: 'AI_PROVIDER_REQUEST_FAILED' });
    }
  });
}
