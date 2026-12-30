import crypto from 'node:crypto';
import path from 'node:path';
import { types as nodeTypes } from 'node:util';
import { realpathSync, statSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { z } from 'zod';
import {
  NATIVE_AUTHORITY_CONTRACT_ID,
  NATIVE_AUTHORITY_CONTRACT_VERSION,
  NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
  CanonicalizationError,
  canonicalizeUtf8NfcJson,
  EditOperationSchema,
  isIssueCompositionRecordComplete,
  validateStoryTarget,
} from '../packages/contracts/src/index.ts';
import {
  signNativePublishingApproval,
  verifyNativePublishingApprovalWithKey,
  type NativePublishingRequest,
  type AdmissionClaimBinding,
  type VerifyNativePublishingApproval,
} from '../packages/native-bridge/src/native-publishing-engine.ts';
import {TailPages,tailPages} from '../src/server/production/tail-pages.ts';
import { RetouchSelection, retouchedLayout } from '../src/server/production/retouched-layout.ts';
import { nativeContents } from '../src/server/production/native-contents.ts';
import { proofReview, proofSpreads } from '../src/server/production/proof-review.ts';
import { productionOperationId, TrackingConsent } from '../packages/native-bridge/src/controlled-fit.ts';
import { shareProof, revokeProof, ProofGrant } from '../src/server/production/proof-channel.ts';

import { nativeProofDependencies, renderProofPage } from '../packages/native-bridge/src/pdf-proof-service.ts';
import { DEFAULT_HOST_RUNTIME_JSX_PATH as nativeRuntimePath } from '../packages/native-bridge/src/appleevent-runner.ts';
import { validateOverflowLayoutBinding } from '../packages/idml-core/src/composer/multi-frame.ts';
import { nativeImageSelection } from '../src/server/native-image-selection.ts';
import { editorialDelivery } from '../src/server/editorial-delivery.ts';
import { recordNativeDelivery, readNativeDelivery } from '../src/server/native-issue-delivery.ts';
import { sha256Utf8NfcJson } from '../src/server/approval-claim-journal.ts';
import { strictJsonPreflightMiddleware } from '../src/server/strict-json-preflight.ts';
import { compileArticleForComposition } from '../src/server/compiled-manuscript-composition.ts';
import { openExecutionAuthority } from '../src/server/execution-authority-store.ts';
import { registerExecutionAuthorityRoutes } from '../src/server/execution-authority-routes.ts';
import { ExecutionCoordinator } from '../src/server/execution-coordinator.ts';
import { createCoordinatedNativeWorker } from '../src/server/coordinated-native-worker.ts';
import { materializeExecutionInput } from '../src/server/execution-input-materializer.ts';
import { createExecutionDispatchFence } from '../src/server/execution-dispatch-fence.ts';
import { createCoordinatedRecoveryReceipts } from '../src/server/coordinated-recovery-verifier.ts';
import {
  buildApprovalScope,
  resolveNativePublishingScope,
} from './approval-scope.ts';
import {
  DOWNLOAD_CSP_HEADER,
  getCookie,
  getOperationContext,
  type ServerRouteContext,
} from './server-context.ts';

// The HTTP request names application objects only. All hashes, paths, actor
// identities and native approval material are resolved by the server.
const nativeImageConsent = z.strictObject({
  localUseConfirmed: z.literal(true),
  items: z.array(z.strictObject({ frameRef: z.string().regex(/^[a-f0-9]{64}$/),
    sourceSha256: z.string().regex(/^[a-f0-9]{64}$/), fit: z.enum(['contain', 'cover']) })).min(1).max(100),
});

const executionDescriptorSchema = z.strictObject({
  imageConsent: nativeImageConsent.optional(),
  trackingConsent: TrackingConsent.optional(),
  compositionId: z.string().min(1).max(200),
  fileId: z.string().min(1).max(200),
  planId: z.string().min(1).max(200),
  expectedVersion: z.number().int().positive(),
  operation: EditOperationSchema,
  // Preserve the producer's JSON bytes because its digest uses JSON.stringify.
  overflowLayoutJson: z.string().max(800_000).optional(),
});

const editorNativeSelection = z.strictObject({
  imageConsent: nativeImageConsent.optional(),
  trackingConsent: TrackingConsent.optional(),
  compositionId: z.string().min(1).max(200), planId: z.string().min(1).max(200),
  expectedVersion: z.number().int().positive(), derivativeSha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export function registerExecutionAuthorityDomainRoutes(ctx: ServerRouteContext): void {
  const {
    app,
    repository,
    artifactStore,
    localPairing,
    issueCompositionService,
    executionAuthorityRoot,
    approvalHmacKey,
    writerFenceToken,
    options,
    assertWritable,
    dataRoot,
    wrapWriterRoute,
    ensureSourceArtifactForFile,
    isSameOriginLoopbackBrowserRequest,
    isDiscoveryStatusReadRequest,
  } = ctx;

  // Local pairing authenticates possession of a configured workstation secret, not an OS account.
  app.get('/api/local-identity/status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isDiscoveryStatusReadRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_PAIRING_ORIGIN_REQUIRED' });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    return res.json({ pairingConfigured: localPairing.enabled, paired: Boolean(identity), expiresAt: identity?.expiresAt ?? null });
  });

  app.post('/api/local-identity/pair', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_PAIRING_ORIGIN_REQUIRED' });
    }
    if (!localPairing.enabled) {
      return res.status(503).json({ error: 'LOCAL_PAIRING_NOT_CONFIGURED', nativeMutationEnabled: false });
    }
    const candidateSecret = req.body?.pairingSecret;
    if (typeof candidateSecret !== 'string') {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REJECTED' });
    }
    const paired = localPairing.pair(candidateSecret);
    if (!paired) return res.status(401).json({ error: 'LOCAL_PAIRING_REJECTED' });
    const maxAge = Math.max(1, Math.floor((Date.parse(paired.identity.expiresAt) - (options.now ?? Date.now)()) / 1000));
    res.setHeader(
      'Set-Cookie',
      `folio_local_session=${encodeURIComponent(paired.sessionToken)}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=${maxAge}`
    );
    return res.json({ paired: true, actorId: paired.identity.actorId, expiresAt: paired.identity.expiresAt });
  });

  app.post('/api/local-identity/unpair', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_PAIRING_ORIGIN_REQUIRED' });
    }
    const sessionToken = getCookie(req, 'folio_local_session');
    if (sessionToken) localPairing.revokeSession(sessionToken);
    res.setHeader('Set-Cookie', 'folio_local_session=; HttpOnly; SameSite=Strict; Path=/api; Max-Age=0');
    return res.json({ paired: false });
  });

  async function resolveExecutionDescriptor(value: unknown) {
    try {
      canonicalizeUtf8NfcJson(value, { isProxy: nodeTypes.isProxy });
    } catch (error) {
      if (error instanceof CanonicalizationError) {
        throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
      }
      throw error;
    }
    const parsed = executionDescriptorSchema.parse(value);
    // The server derives the stable production identity; callers cannot mint
    // another run for the same composition, source article and target story.
    let productionRunId: string;
    try {
      productionRunId = 'r59-' + sha256Utf8NfcJson([
        parsed.compositionId, parsed.operation.sourceArticleId ?? null, parsed.operation.target.storyId ?? null,
      ]);
    } catch (error) {
      if (error instanceof CanonicalizationError) {
        throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
      }
      throw error;
    }
    const descriptor = parsed;
    const operation = { ...descriptor.operation, requiresApproval: true };
    if (operation.operation !== 'replace_story_content' || !operation.target.storyId) {
      throw new Error('EXECUTION_AUTHORITY_UNSUPPORTED_OPERATION');
    }
    const native = await resolveNativePublishingScope(ctx, descriptor.compositionId, operation, productionRunId);
    const imagePlan = repository.getIssuePlan(descriptor.planId);
    if (!imagePlan || Boolean(imagePlan.plannedImages?.length) !== Boolean(descriptor.imageConsent)) {
      throw new Error('EXECUTION_AUTHORITY_IMAGE_SELECTION_REQUIRED');
    }
    const issueImages = descriptor.imageConsent ? await nativeImageSelection(repository, imagePlan,
      native.nativeComposition.idmlSourceFileId, await artifactStore.read(native.nativeComposition.derivativeArtifactId!),
      descriptor.imageConsent.items) : undefined;
    if (descriptor.trackingConsent && (imagePlan.compositionProfileRef ||
        imagePlan.articles.some(item => item.locked || imagePlan.sectionConstraints?.some(
          section => section.sectionId === item.sectionId && section.locked)))) {
      throw new Error('FIT_LOCKED_LAYOUT');
    }
    if ((issueImages || descriptor.trackingConsent || operation.operationId.startsWith('fit-')) &&
        productionOperationId(native.nativeComposedIdmlSha256, issueImages, descriptor.trackingConsent) !== operation.operationId) {
      throw new Error('EXECUTION_AUTHORITY_IMAGE_SELECTION_CHANGED');
    }
    let overflowLayout: ReturnType<typeof validateOverflowLayoutBinding>['layout'] | undefined;
    if (native.nativeProducer === 'overflow-safe-v1') {
      const binding = native.nativeComposition.producerBinding;
      const json = descriptor.overflowLayoutJson;
      if (!binding || !json || crypto.createHash('sha256').update(json, 'utf8').digest('hex') !== binding.overflowLayoutSha256) {
        throw new Error('EXECUTION_AUTHORITY_OVERFLOW_LAYOUT_MISMATCH');
      }
      const validated = validateOverflowLayoutBinding(JSON.parse(json), {
        expectedStoryId: native.nativeStoryId,
        expectedSourceTextHash: binding.sourceTextHash,
        expectedPlanRevision: descriptor.expectedVersion,
        expectedSourceDocumentSha256: native.nativeComposition.idmlSourceSha256,
        expectedFrameAssignmentsHash: binding.frameAssignmentsHash,
      });
      if (validated.binding.typographyHash !== binding.typographyHash ||
          canonicalizeUtf8NfcJson(validated.binding.orderedFrameIds, { isProxy: nodeTypes.isProxy }) !==
            canonicalizeUtf8NfcJson(binding.orderedFrameIds, { isProxy: nodeTypes.isProxy }) ||
          validated.layout.totalPagesUsed !== binding.totalPagesUsed ||
          validated.layout.totalFramesUsed !== binding.totalFramesUsed) {
        throw new Error('EXECUTION_AUTHORITY_OVERFLOW_BINDING_MISMATCH');
      }
      overflowLayout = validated.layout;
    } else if (descriptor.overflowLayoutJson !== undefined) {
      throw new Error('EXECUTION_AUTHORITY_UNEXPECTED_OVERFLOW_LAYOUT');
    }
    const file = repository.getFile(descriptor.fileId);
    if (!file || file.kind !== 'idml' || native.nativeComposition.idmlSourceFileId !== file.fileId ||
        native.nativeComposition.projectId !== file.projectId || native.nativeComposition.planId !== descriptor.planId ||
        native.nativeComposition.planVersion !== descriptor.expectedVersion || native.nativeStoryId !== operation.target.storyId) {
      throw new Error('EXECUTION_AUTHORITY_SOURCE_MISMATCH');
    }
    const matches = (await artifactStore.list()).filter(a => a.kind === 'source' && a.projectId === file.projectId && a.sha256 === file.sha256);
    if (matches.length !== 1) throw new Error('EXECUTION_AUTHORITY_SOURCE_AMBIGUOUS');
    const sourceArtifact = matches[0]!;
    const { scope, report } = (() => {
      try {
        const built = buildApprovalScope(ctx, file.fileId, descriptor.planId, descriptor.expectedVersion,
          operation, { sourceArtifactId: sourceArtifact.artifactId }, true, native);
        canonicalizeUtf8NfcJson(built.scope, { isProxy: nodeTypes.isProxy });
        return built;
      } catch (error) {
        if (error instanceof CanonicalizationError) {
          throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
        }
        throw error;
      }
    })();
    const archetypes = repository.getProjectArchetypes(file.projectId);
    const semanticContext = getOperationContext(report, file.sha256,
      new Set(archetypes.map(a => a.archetypeId)), new Set());
    validateStoryTarget({ ...operation, requiresApproval: false }, semanticContext);
    // Persist only JSON data; the same projection is recomputed before dispatch.
    return { descriptor, productionRunId, scope, operation, native, semanticContext, sourceArtifact, overflowLayout, issueImages };
  }

  function executionWorkspaceIdentity() {
    const root = realpathSync(executionAuthorityRoot);
    const stat = statSync(root, { bigint: true });
    return crypto.createHash('sha256').update(JSON.stringify([root, String(stat.dev), String(stat.ino)])).digest('hex');
  }

  function executionProjection(resolved: Awaited<ReturnType<typeof resolveExecutionDescriptor>>) {
    return { productionRunId: resolved.productionRunId, workspaceIdentity: executionWorkspaceIdentity(),
      descriptor: resolved.descriptor, approvalScope: resolved.scope };
  }

  async function editorNativeScope(value: z.infer<typeof editorNativeSelection>) {
    const record = repository.getIssueComposition(value.compositionId);
    if (!approvalHmacKey || !isIssueCompositionRecordComplete(record) ||
        record.planId !== value.planId || record.planVersion !== value.expectedVersion ||
        record.derivativeSha256 !== value.derivativeSha256) throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
    const plan = repository.getIssuePlan(record.planId);
    const file = repository.getFile(record.idmlSourceFileId);
    const report = repository.getIdmlReport(record.idmlSourceFileId);
    const first = record.articles[0];
    if (!first || !plan || plan.isSampleData || !file || file.isSampleData || !report ||
        file.projectId !== plan.projectId || plan.projectId !== record.projectId ||
        plan.version !== record.planVersion || plan.articles.length !== record.articles.length ||
        Boolean(plan.plannedImages?.length) !== Boolean(value.imageConsent) || report.status !== 'parsed' || file.sha256 !== record.idmlSourceSha256 ||
        report.sha256 !== file.sha256) throw new Error('EXECUTION_AUTHORITY_INVALID_SCOPE');
    await issueCompositionService.verifyCompletedRecord(record);
    let overflowLayoutJson: string | undefined;
    if (record.producer === 'overflow-safe-v1') {
      const qc = JSON.parse((await artifactStore.read(record.qcArtifactId!)).toString('utf8'));
      overflowLayoutJson = z.string().min(1).max(800000).parse(qc.overflowLayoutJson);
    }
    const approvedImages = value.imageConsent ? await nativeImageSelection(repository, plan, file.fileId,
      await artifactStore.read(record.derivativeArtifactId!), value.imageConsent.items) : undefined;
    await ensureSourceArtifactForFile(file);
    return executionProjection(await resolveExecutionDescriptor({
      compositionId: record.compositionId, fileId: file.fileId, planId: plan.planId, expectedVersion: plan.version,
      ...(overflowLayoutJson ? { overflowLayoutJson } : {}),
      ...(value.imageConsent ? { imageConsent: value.imageConsent } : {}),
      ...(value.trackingConsent ? { trackingConsent: value.trackingConsent } : {}),
      operation: { schemaVersion: '1.0.0',
        operationId: productionOperationId(value.derivativeSha256, approvedImages, value.trackingConsent),
        documentFingerprint: report.documentFingerprint, operation: 'replace_story_content',
        target: { storyId: first.targetStoryId }, sourceArticleId: first.articleId, bindingState: 'confirmed',
        preconditions: [{ field: 'document.sha256', operator: 'unchanged-hash', value: file.sha256 }],
        preserve: [], requiresApproval: true },
    }));
  }
  app.post('/api/tail-pages',strictJsonPreflightMiddleware,wrapWriterRoute(async(req,res)=>{
    res.setHeader('Cache-Control','private, no-store');
    const session=getCookie(req,'folio_local_session');
    const actor=isSameOriginLoopbackBrowserRequest(req) && localPairing.authenticate(session);
    if (!actor) return res.status(401).json({error:'LOCAL_PAIRING_REQUIRED'});
    try {
      const result=await tailPages(dataRoot,repository,TailPages.parse(req.body));
      if (localPairing.authenticate(session)?.actorId!==actor.actorId) throw new Error();
      if (result.kind==='preview') return res.json(result);
      res.setHeader('X-Artifact-SHA256',result.sha256);
      res.setHeader('X-Validation-Status',result.validationStatus);
      res.setHeader('Content-Security-Policy',DOWNLOAD_CSP_HEADER);
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('Content-Disposition','attachment; filename="continuation-'+result.sha256.slice(0,16)+'.idml"');
      return res.type('application/octet-stream').send(result.bytes);
    } catch {return res.status(409).json({error:'MANUAL_CONTINUATION_REQUIRED'});}
  }));
  app.post('/api/retouched-revision',strictJsonPreflightMiddleware,wrapWriterRoute(async(req,res)=>{
    res.setHeader('Cache-Control','private, no-store');
    const session=getCookie(req,'folio_local_session');
    const actor=isSameOriginLoopbackBrowserRequest(req) && localPairing.authenticate(session);
    if (!actor) return res.status(401).json({error:'LOCAL_PAIRING_REQUIRED'});
    try {
      const result=await retouchedLayout(repository,RetouchSelection.parse(req.body),true);
      if (localPairing.authenticate(session)?.actorId!==actor.actorId) throw new Error();
      if (result.kind==='preview') return res.json(result);
      res.setHeader('X-Artifact-SHA256',result.sha256);
      res.setHeader('X-Validation-Status',result.validationStatus);
      res.setHeader('Content-Security-Policy',DOWNLOAD_CSP_HEADER);
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('Content-Disposition','attachment; filename="revision-'+result.sha256.slice(0,16)+'.idml"');
      return res.type('application/octet-stream').send(result.bytes);
    } catch(e) {
      const error=e instanceof Error && /^MANUAL_REVISION_REQUIRED_[0-9]+_[0-9]+$/.test(e.message)?e.message:'REVISION_REVIEW_REQUIRED';
      return res.status(409).json({error});
    }
  }));

  app.post('/api/native-issue-readiness', strictJsonPreflightMiddleware, wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    if (!isSameOriginLoopbackBrowserRequest(req) || !localPairing.authenticate(getCookie(req, 'folio_local_session'))) {
      return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    }
    const input = editorNativeSelection.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'INVALID_SELECTION' });
    const record = repository.getIssueComposition(input.data.compositionId);
    if (!isIssueCompositionRecordComplete(record) || record.planId !== input.data.planId ||
        record.planVersion !== input.data.expectedVersion || record.derivativeSha256 !== input.data.derivativeSha256) {
      return res.status(409).json({ error: 'NATIVE_SCOPE_CHANGED' });
    }
    const plan = repository.getIssuePlan(record.planId);
    const layout = repository.getIdmlReport(record.idmlSourceFileId);
    const proof = await nativeProofDependencies();
    const runtime = await lstat(nativeRuntimePath).catch(() => null);
    const missing = record.articles.filter(binding => {
      const item = plan?.articles.find(a => a.articleId === binding.articleId);
      const source = repository.getFile(binding.docxFileId);
      return !item || item.bindingStatus !== 'confirmed' || item.targetStoryId !== binding.targetStoryId ||
        item.targetIssueFileId !== record.idmlSourceFileId || source?.status !== 'parsed' ||
        source.sha256 !== binding.docxSha256 || source.projectId !== record.projectId;
    }).length;
    return res.json({
      mac: process.platform === 'darwin', runtime: Boolean(runtime?.isFile() && !(runtime.mode & 0o002)),
      key: Boolean(approvalHmacKey), ...proof, sources: !missing && !!plan && plan.version === record.planVersion &&
        record.articles.length === plan.articles.length && Boolean(plan.plannedImages?.length) === Boolean(input.data.imageConsent) &&
        layout?.sha256 === record.idmlSourceSha256 && layout?.status === 'parsed',
      pageMinimum: record.producer === 'overflow-safe-v1' || (layout?.counts.pages ?? 0) >= 2,
    });
  }));
  const productionFailures=new Map<string,string>();
  app.post('/api/native-proof-access', strictJsonPreflightMiddleware, wrapWriterRoute(async (req,res)=>{
    res.setHeader('Cache-Control','private, no-store');
    const session = getCookie(req,'folio_local_session');
    const actor = isSameOriginLoopbackBrowserRequest(req) && localPairing.authenticate(session);
    if (!actor) return res.status(401).json({error:'LOCAL_PAIRING_REQUIRED'});
    const revoke = z.strictObject({action:z.literal('revoke'),grant:ProofGrant}).safeParse(req.body);
    if (revoke.success) {
      revokeProof(actor.actorId,revoke.data.grant);
      return res.json({closed:true});
    }
    const parsed = editorNativeSelection.extend({action:z.enum(['share','monitor']),runId:z.string().uuid(),allowPages:z.boolean()}).safeParse(req.body);
    const key = approvalHmacKey;
    if (!parsed.success || !key) return res.status(400).json({error:'INVALID_PROOF_SHARE'});
    const input = parsed.data;
    const valid = () => localPairing.authenticate(session)?.actorId === actor.actorId &&
      repository.getIssuePlan(input.planId)?.version === input.expectedVersion;
    try {
      const authority = openExecutionAuthority({dataRoot:executionAuthorityRoot,
        ...(writerFenceToken ? {fenceToken:writerFenceToken}:{})});
      const status = (()=>{try { return authority.getRunStatus(input.runId,actor.actorId); } finally {authority.close();}})();
      const scope = status.scope as ReturnType<typeof executionProjection>;
      const jobId = status.jobId;
      const monitoring=input.action==='monitor';
      if (!valid() || (!monitoring && (status.state!=='succeeded' || !jobId)) || scope.workspaceIdentity!==executionWorkspaceIdentity() ||
          scope.descriptor.compositionId!==input.compositionId || scope.descriptor.planId!==input.planId ||
          scope.descriptor.expectedVersion!==input.expectedVersion ||
          scope.approvalScope.nativeComposedIdmlSha256!==input.derivativeSha256 ||
          sha256Utf8NfcJson(scope.descriptor.trackingConsent ?? null) !== sha256Utf8NfcJson(input.trackingConsent ?? null) ||
          sha256Utf8NfcJson(scope.descriptor.imageConsent ?? null)!==sha256Utf8NfcJson(input.imageConsent ?? null)) throw new Error();
      if (monitoring) {
        const access=await shareProof(dataRoot,actor.actorId,false,valid,async query=>{
          if (query.action!=='status' || query.compositionId!==input.compositionId ||
              query.planId!==input.planId || query.expectedVersion!==input.expectedVersion ||
              query.derivativeSha256!==input.derivativeSha256 || scope.workspaceIdentity!==executionWorkspaceIdentity())
            throw new Error('STATUS_SCOPE_CHANGED');
          const db=openExecutionAuthority({dataRoot:executionAuthorityRoot,...(writerFenceToken?{fenceToken:writerFenceToken}:{})});
          try {
            const current=db.getRunStatus(input.runId,actor.actorId);
            if (current.scopeDigest!==status.scopeDigest) throw new Error('STATUS_SCOPE_CHANGED');
            const failure=['unknown','failed'].includes(current.state)?productionFailures.get(input.runId):undefined;
            const next=current.state==='succeeded'?'request-separate-proof-access':
              current.state==='failed'?failure==='NATIVE_OVERSET_DETECTED'?'plan_controlled_fit':
                failure==='NATIVE_MISSING_FONTS' || failure==='NATIVE_LINKS'?'inspect_layout_dependencies':'inspect-failure-in-editor':
              current.state==='unknown'?'reconcile-in-editor':
              ['dispatching','reserved','retiring'].includes(current.state)?'wait-for-terminal-status':'paired-editor-decision';
            return {state:current.state,next,failure,automaticRetry:false,launchAuthorized:false,
              proofShared:false,publicationApproved:false};
          } finally { db.close(); }
        });
        return res.json(access);
      }
      if (!jobId) throw new Error('MISSING_JOB');
      const load = (kind:'summary'|'package'|'pdf') =>
        readNativeDelivery(executionAuthorityRoot,key,scope.productionRunId,jobId,input.derivativeSha256,kind);
      const initial = (await load('summary')).receipt;
      const {planId,expectedVersion,compositionId,derivativeSha256} = input;
      const access = await shareProof(dataRoot,actor.actorId,input.allowPages,valid,async query=>{
        if (query.planId!==planId || query.expectedVersion!==expectedVersion || query.compositionId!==compositionId ||
            query.derivativeSha256!==derivativeSha256 || scope.workspaceIdentity!==executionWorkspaceIdentity()) throw new Error();
        if (query.action==='status') throw new Error('MONITOR_GRANT_REQUIRED');
        const {receipt,file} = await load(query.action==='page'?'pdf':query.action==='package'?'package':'summary');
        if (receipt.pdf.sha256!==initial.pdf.sha256 || receipt.indd.sha256!==initial.indd.sha256) throw new Error();
        if (query.action==='page') {
          if (!file || !query.page || query.page>receipt.pages) throw new Error();
          const png = await renderProofPage(file.bytes,query.page,receipt.pages,960);
          return {page:query.page,pdfSha256:receipt.pdf.sha256,sha256:crypto.createHash('sha256').update(png).digest('hex'),
            png:png.toString('base64')};
        }
        if (query.action==='package') {
          if (!file) throw new Error();
          return {sha256:file.sha256,sizeBytes:file.bytes.length,indd:receipt.indd,pdf:receipt.pdf,
            approvedLinks:receipt.images.length,fontsIncluded:false,download:'paired-editor-only',printReady:false};
        }
        if (query.action==='pagination') return {pageLabels:receipt.pageLabels,pdfSha256:receipt.pdf.sha256,pages:receipt.pages,
          articles:receipt.articles,imagePageIndices:receipt.images.map(image=>image.pageIndex)};
        if (query.action==='review') return proofReview(receipt,query.offset,query.minimumPpi??300);
        if (query.action==='spreads') return proofSpreads(receipt,query.offset);
        const end = query.offset+12;
        return {planId,expectedVersion,compositionId,derivativeSha256,pages:receipt.pages,
          proof:'native-app-verified',overset:false,inddReopened:true,indd:receipt.indd,pdf:receipt.pdf,
          articles:receipt.articles.slice(query.offset,end).map(({occupiedPageIndices,...article})=>({
            ...article,occupiedPageCount:occupiedPageIndices?.length})),total:receipt.articles.length,
          nextOffset:end<receipt.articles.length?end:null,images:receipt.images.length,
          graphics:receipt.graphicReview,flowAdjustments:receipt.flowAdjustments,fitChanges:receipt.fitChanges,printReady:false,publicationApproved:false};
      });
      return res.json(access);
    } catch { return res.status(409).json({error:'PROOF_SHARE_UNAVAILABLE'}); }
  }));

  app.post('/api/native-issue-delivery', strictJsonPreflightMiddleware, wrapWriterRoute(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const actor = isSameOriginLoopbackBrowserRequest(req) && localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!actor || !approvalHmacKey) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    const parsed = editorNativeSelection.extend({ runId: z.string().uuid(), kind: z.enum(['summary', 'indd', 'pdf', 'package', 'page','contents']),
      page: z.number().int().positive().optional(), scale: z.union([z.literal(960), z.literal(1920)]).optional() }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'INVALID_DELIVERY_REQUEST' });
    try {
      const input = parsed.data;
      const authority = openExecutionAuthority({ dataRoot: executionAuthorityRoot,
        ...(writerFenceToken ? { fenceToken: writerFenceToken } : {}) });
      const status = (() => { try { return authority.getRunStatus(input.runId, actor.actorId); } finally { authority.close(); } })();
      const scope = status.scope as ReturnType<typeof executionProjection>;
      if (status.state !== 'succeeded' || !status.jobId || scope.workspaceIdentity !== executionWorkspaceIdentity() ||
          sha256Utf8NfcJson(scope.descriptor.trackingConsent ?? null) !== sha256Utf8NfcJson(input.trackingConsent ?? null) ||
          sha256Utf8NfcJson(scope.descriptor.imageConsent ?? null) !== sha256Utf8NfcJson(input.imageConsent ?? null) ||
          scope.descriptor.compositionId !== input.compositionId || scope.descriptor.planId !== input.planId ||
          scope.descriptor.expectedVersion !== input.expectedVersion ||
          scope.approvalScope.nativeComposedIdmlSha256 !== input.derivativeSha256) throw new Error('DELIVERY_CHANGED');
      const result = await readNativeDelivery(executionAuthorityRoot, approvalHmacKey, scope.productionRunId,
        status.jobId, input.derivativeSha256, input.kind === 'page' || input.kind==='contents' ? 'pdf' : input.kind);
      if (input.kind==='contents') {
        if (!result.file || localPairing.authenticate(getCookie(req,'folio_local_session'))?.actorId!==actor.actorId)
          throw new Error('LOCAL_PAIRING_REQUIRED');
        const contents=nativeContents(repository,input.compositionId,result.receipt);
        res.setHeader('X-Content-Type-Options','nosniff');
        res.setHeader('X-Validation-Status','editor-review-required');
        res.setHeader('X-Artifact-SHA256',contents.sha256);
        res.setHeader('X-Proof-SHA256',contents.pdfSha256);
        res.setHeader('Content-Disposition','attachment; filename="contents-'+contents.sha256.slice(0,16)+'.rtf"');
        return res.type('application/rtf').send(contents.bytes);
      }
      if (input.kind === 'page' && result.file && input.page) {
        const png = await renderProofPage(result.file.bytes, input.page, result.receipt.pages, input.scale ?? 960);
        if (localPairing.authenticate(getCookie(req, 'folio_local_session'))?.actorId !== actor.actorId) {
          return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
        }
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Proof-SHA256', result.file.sha256);
        res.setHeader('X-Proof-Page', String(input.page));
        res.setHeader('X-Artifact-SHA256', crypto.createHash('sha256').update(png).digest('hex'));
        return res.type('image/png').send(png);
      }
      if (input.kind === 'page') return res.status(400).json({ error: 'INVALID_PROOF_PAGE' });
      if (localPairing.authenticate(getCookie(req, 'folio_local_session'))?.actorId !== actor.actorId) {
        return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
      }
      if (!result.file) return res.json(result.receipt);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
      res.setHeader('X-Artifact-SHA256', result.file.sha256);
      res.setHeader('X-Validation-Status', 'native-app-verified');
      res.setHeader('Content-Disposition', 'attachment; filename="' + result.file.name + '"');
      return res.type('application/octet-stream').send(result.file.bytes);
    } catch { return res.status(409).json({ error: 'NATIVE_DELIVERY_UNAVAILABLE' }); }
  }));

  registerExecutionAuthorityRoutes(app, {
    authenticate: (req) => isSameOriginLoopbackBrowserRequest(req)
      ? localPairing.authenticate(getCookie(req, 'folio_local_session'))?.actorId ?? null : null,
    wrapRoute: wrapWriterRoute,
    assertWritable,
    resolveScope: async (value) => {
      const selection = editorNativeSelection.safeParse(value);
      return selection.success ? editorNativeScope(selection.data) : executionProjection(await resolveExecutionDescriptor(value));
    },
    openAuthority: () => {
      const receipts = approvalHmacKey ? createCoordinatedRecoveryReceipts({
        directory: path.join(executionAuthorityRoot, 'recovery-receipts'), key: Buffer.from(approvalHmacKey, 'utf8'),
        ...(options.now ? { now: options.now } : {}),
      }) : undefined;
      return openExecutionAuthority({ dataRoot: executionAuthorityRoot,
        ...(receipts ? { recoveryVerifier: receipts.verifier, preIntentVerifier: receipts.preIntentVerifier } : {}),
        ...(options.now ? { now: options.now } : {}),
        ...(writerFenceToken ? { fenceToken: writerFenceToken } : {}),
      });
    },
    execute: async (authority, input) => {
      // The coordinator owns the durable reservation and terminal outcome. No
      // legacy job admission or caller supplied native request is accepted.
      if (!approvalHmacKey) {
        throw new Error('EXECUTION_AUTHORITY_NATIVE_KEY_UNAVAILABLE');
      }
      const verifyApproval: VerifyNativePublishingApproval = (
        approval,
        request,
        sourceDocxSha256,
        templateInddSha256,
        outputScope,
        approvedPdfExportPreset,
        composedIdmlSha256,
      ) => verifyNativePublishingApprovalWithKey(
        approval,
        request,
        sourceDocxSha256,
        templateInddSha256,
        outputScope,
        approvedPdfExportPreset,
        composedIdmlSha256,
        approvalHmacKey,
      );
      const worker = createCoordinatedNativeWorker<ReturnType<typeof executionProjection>>({
        trustedDataRoot: executionAuthorityRoot,
        onDelivery: receipt => recordNativeDelivery(executionAuthorityRoot, approvalHmacKey, receipt),
        verifyApproval,
        resolveRequest: async (execution) => {
          // Capture before any asynchronous resolver work. Repository records
          // are application-owned and changed cooperatively on this JS thread.
          // Artifact bytes are independently verified by the store and the
          // materializer. The admitted source artifact identity is in scope.
          const descriptor = execution.scope.descriptor;
          const assertFresh = createExecutionDispatchFence(() => {
            const composition = repository.getIssueComposition(descriptor.compositionId);
            const complete = isIssueCompositionRecordComplete(composition) ? composition : undefined;
            const workspace = composition && repository.getWorkspaceSnapshot(composition.projectId);
            const fileIds = [...new Set([
              descriptor.fileId,
              ...(repository.getIssuePlan(descriptor.planId)?.plannedImages ?? []).map(row => row.fileId),
              ...(complete ? [complete.idmlSourceFileId, ...complete.articles.map(a => a.docxFileId)] : []),
            ])];
            const articleIds = [...new Set([
              ...(descriptor.operation.sourceArticleId ? [descriptor.operation.sourceArticleId] : []),
              ...(complete?.articles.map(a => a.articleId) ?? []),
            ])];
            const hashBytes = (bytes: Buffer | undefined) => bytes
              ? crypto.createHash('sha256').update(bytes).digest('hex') : null;
            return {
              workspaceIdentity: executionWorkspaceIdentity(),
              composition: composition ?? null,
              plan: repository.getIssuePlan(descriptor.planId) ?? null,
              report: repository.getIdmlReport(descriptor.fileId) ?? null,
              files: fileIds.map(id => ({ id, record: repository.getFile(id) ?? null,
                bytesSha256: hashBytes(repository.getFileBuffer(id)) })),
              articles: articleIds.map(id => ({ id, record: repository.getArticle(id) ?? null })),
              project: workspace?.project ?? null,
              designProfile: workspace?.designProfile ?? null,
            };
          });
          const resolved = await resolveExecutionDescriptor(descriptor);
          assertFresh();
          // An async resolver may have observed an intermediate record even
          // when the final snapshot has returned to its original value.
          if (canonicalizeUtf8NfcJson(resolved.native.nativeComposition, { isProxy: nodeTypes.isProxy }) !==
              canonicalizeUtf8NfcJson(repository.getIssueComposition(descriptor.compositionId), { isProxy: nodeTypes.isProxy })) {
            throw new Error('EXECUTION_AUTHORITY_SCOPE_STALE');
          }
          const sourceBytes = repository.getFileBuffer(descriptor.fileId);
          if (!sourceBytes || crypto.createHash('sha256').update(sourceBytes).digest('hex') !== resolved.scope.sourceSha256) {
            throw new Error('EXECUTION_AUTHORITY_SOURCE_MISMATCH');
          }
          if (canonicalizeUtf8NfcJson(executionProjection(resolved), { isProxy: nodeTypes.isProxy }) !==
              canonicalizeUtf8NfcJson(execution.scope, { isProxy: nodeTypes.isProxy })) {
            throw new Error('EXECUTION_AUTHORITY_SCOPE_STALE');
          }
          const admission = authority.getAdmission(execution.runId, execution.actorId, execution.admissionId);
          if (admission.state !== 'reserved') throw new Error('EXECUTION_AUTHORITY_INVALID_STATE');
          const { scope, operation, native, semanticContext, overflowLayout } = resolved;
          const article = native.nativeComposition.articles.find(a => a.articleId === operation.sourceArticleId);
          const docx = article && repository.getFileBuffer(article.docxFileId);
          const composed = await artifactStore.read(native.nativeComposition.derivativeArtifactId!);
          if (!docx || crypto.createHash('sha256').update(docx).digest('hex') !== native.nativeSourceDocxSha256 ||
              crypto.createHash('sha256').update(composed).digest('hex') !== native.nativeComposedIdmlSha256) {
            throw new Error('EXECUTION_AUTHORITY_SOURCE_MISMATCH');
          }
          const editorialQc = await artifactStore.read(native.nativeComposition.qcArtifactId!);
          await editorialDelivery(repository, native.nativeComposition, editorialQc, composed);
          assertFresh();
          const workspaceRoot = realpathSync(executionAuthorityRoot);
          const [docxPath, composedIdmlPath] = await Promise.all([
            materializeExecutionInput(workspaceRoot, docx, native.nativeSourceDocxSha256, 'docx', writerFenceToken ? { fenceToken: writerFenceToken } : undefined),
            materializeExecutionInput(workspaceRoot, composed, native.nativeComposedIdmlSha256, 'idml', writerFenceToken ? { fenceToken: writerFenceToken } : undefined),
          ]);
          const outputScope = path.join(workspaceRoot, '.local', 'artifacts', 'publishing', resolved.productionRunId);
          const nativeAuthorityContract = {
            contractId: NATIVE_AUTHORITY_CONTRACT_ID,
            contractVersion: NATIVE_AUTHORITY_CONTRACT_VERSION,
            schemaFingerprint: NATIVE_AUTHORITY_SCHEMA_FINGERPRINT,
          };
          const approval = signNativePublishingApproval({
            jobId: admission.jobId, actorId: execution.actorId, operationId: operation.operationId,
            operation: 'native-publish', sourceDocxSha256: native.nativeSourceDocxSha256,
            sourceIdmlSha256: scope.sourceSha256, templateInddSha256: null,
            composedIdmlSha256: native.nativeComposedIdmlSha256, documentFingerprint: scope.documentFingerprint,
            targetStoryId: native.nativeStoryId, expectedVersion: descriptor.expectedVersion,
            planVersion: descriptor.expectedVersion, outputScope, pdfExportPreset: native.nativePdfExportPreset,
            nativeAuthorityContract, producer: native.nativeProducer,
            ...(native.nativeProducerBindingSha256 ? { producerBindingSha256: native.nativeProducerBindingSha256 } : {}),
            approvedAt: new Date(admission.issuedAt).toISOString(), expiresAt: new Date(admission.expiresAt).toISOString(),
          }, approvalHmacKey);
          const admissionClaim: AdmissionClaimBinding = {
            claimId: execution.admissionId, jobId: admission.jobId, approvalId: admission.approvalId,
            actorId: execution.actorId, operationId: operation.operationId,
            requestDigest: admission.requestDigest, bindingDigest: execution.scopeDigest,
            operationDigest: scope.operationDigest, resolvedTargetDigest: scope.resolvedTargetDigest!,
            sourceArtifactId: resolved.sourceArtifact.artifactId, sourceSha256: scope.sourceSha256,
            sourceDocxSha256: native.nativeSourceDocxSha256, composedIdmlSha256: native.nativeComposedIdmlSha256,
            documentFingerprint: scope.documentFingerprint, targetStoryId: native.nativeStoryId,
            expectedVersion: descriptor.expectedVersion, planVersion: descriptor.expectedVersion, outputScope,
            nativePublishScope: { producer: native.nativeProducer, nativeAuthorityContract,
              compositionId: native.nativeCompositionId, sourceDocxSha256: native.nativeSourceDocxSha256,
              composedIdmlSha256: native.nativeComposedIdmlSha256, runId: resolved.productionRunId,
              ...(native.nativeProducerBindingSha256 ? { producerBindingSha256: native.nativeProducerBindingSha256 } : {}),
              pdfExportPreset: native.nativePdfExportPreset },
            state: 'job_admitted' as const,
          };
          const claimJson = canonicalizeUtf8NfcJson(admissionClaim, { isProxy: nodeTypes.isProxy });
          const issueTextChecks: Array<NonNullable<NativePublishingRequest['issueTextChecks']>[number]> = [];
          const currentPlan = repository.getIssuePlan(native.nativeComposition.planId);
          if (!currentPlan || currentPlan.version !== native.nativeComposition.planVersion ||
              currentPlan.projectId !== native.nativeComposition.projectId ||
              currentPlan.articles.length !== native.nativeComposition.articles.length) {
            throw new Error('NATIVE_ISSUE_PLAN_SCOPE_CHANGED');
          }
          for (const binding of native.nativeComposition.articles) {
            const planned = currentPlan.articles.find(a => a.articleId === binding.articleId);
            const source = repository.getFile(binding.docxFileId);
            const manuscript = repository.getArticle(binding.articleId);
            const bytes = repository.getFileBuffer(binding.docxFileId);
            if (!planned || planned.bindingStatus !== 'confirmed' || planned.targetStoryId !== binding.targetStoryId ||
                planned.targetIssueFileId !== native.nativeComposition.idmlSourceFileId ||
                !source || source.projectId !== currentPlan.projectId || source.kind !== 'docx' ||
                source.status !== 'parsed' || source.isSampleData || source.sha256 !== binding.docxSha256 ||
                !manuscript || manuscript.sourceFileId !== source.fileId || manuscript.sourceSha256 !== binding.docxSha256 ||
                !bytes || bytes.length !== source.sizeBytes || crypto.createHash('sha256').update(bytes).digest('hex') !== binding.docxSha256) {
              throw new Error('NATIVE_ISSUE_SOURCE_CHANGED');
            }
            const compiled = await compileArticleForComposition({ article: manuscript, sourceDocxBytes: bytes });
            if (compiled.coverage.requiresReview) throw new Error('NATIVE_ISSUE_EDITORIAL_REVIEW_REQUIRED');
            const evidence = native.nativeComposition.compositionMetadata?.articleLossReportDigests
              .find(e => e.articleId === binding.articleId);
            if (!evidence || evidence.lossReportDigest !== compiled.lossReportDigest ||
                evidence.irRepresentationSha256 !== compiled.compilation.ir.fingerprints.representationSha256 ||
                compiled.compilation.ir.blocks.some(b => b.kind !== 'paragraph')) throw new Error('NATIVE_ISSUE_LEDGER_CHANGED');
            const texts = compiled.compilation.ir.blocks.map(b => b.text.replace(/\r\n?|\n/g, '\u2028'));
            issueTextChecks.push({ storyId: binding.targetStoryId, position: planned.position, sourceSha256: source.sha256,
              paragraphsSha256: crypto.createHash('sha256').update(JSON.stringify(texts)).digest('hex') });
          }
          const request: NativePublishingRequest = {
            issueTextChecks,
            ...(descriptor.trackingConsent ? { trackingConsent: descriptor.trackingConsent } : {}),
            ...(resolved.issueImages ? { issueImages: resolved.issueImages } : {}),
            jobId: admission.jobId, docxPath, composedIdmlPath, targetStoryId: native.nativeStoryId,
            semanticContext, expectedVersion: descriptor.expectedVersion, currentPlanVersion: descriptor.expectedVersion,
            expectedDocumentFingerprint: scope.documentFingerprint, approvedOperationId: operation.operationId,
            ...(overflowLayout ? { overflowLayout } : {}),
            approval, admissionClaim,
            options: {
              runId: resolved.productionRunId, workspaceRoot, pdfExportPreset: native.nativePdfExportPreset,
              admissionClaimVerifier: (claim) => {
                if (canonicalizeUtf8NfcJson(claim, { isProxy: nodeTypes.isProxy }) !== claimJson) {
                  throw new Error('EXECUTION_AUTHORITY_CLAIM_MISMATCH');
                }
              },
              // Dispatch and terminal transitions are recorded by the coordinator.
              jobLifecycleHooks: {
                onBeforeDispatch: async () => { throw new Error('EXECUTION_AUTHORITY_COORDINATOR_REQUIRED'); },
                onSucceeded: () => {}, onFailed: () => {}, onUnknownOutcome: () => {},
              },
            },
          };
          assertFresh();
          return { request, assertFresh, binding: { runId: execution.runId, actorId: execution.actorId,
            admissionId: execution.admissionId, reservationId: execution.reservationId,
            scopeDigest: execution.scopeDigest, jobId: admission.jobId } };
        },
      });
      const port = {
        ...authority,
        getRun: (runId: string, actorId: string) => {
          const run = authority.getRun(runId, actorId);
          // The worker re-resolves and compares this persisted projection before use.
          return { ...run, scope: run.scope as ReturnType<typeof executionProjection> };
        },
      };
      try {
        return await new ExecutionCoordinator(port, worker).execute(input);
      } catch (error) {
        const code=error && typeof error==='object' && 'code' in error?error.code:undefined;
        const safe=['NATIVE_OVERSET_DETECTED','NATIVE_OVERSET_MEASUREMENT_UNAVAILABLE','NATIVE_MISSING_FONTS',
          'NATIVE_LINKS','NATIVE_TYPOGRAPHY_MISMATCH','NATIVE_STORY_IDENTITY_MISMATCH','NATIVE_PDF_FAILED',
          'PDF_TEXT_COVERAGE_FAILED','NATIVE_HOST_UNAVAILABLE','NATIVE_ISSUE_CHANGED'];
        if (typeof code==='string' && safe.includes(code)) {
          if (productionFailures.size>=128) productionFailures.delete(productionFailures.keys().next().value!);
          productionFailures.set(input.runId,code);
        }
        throw error;
      }
    },
    ...(options.now ? { now: options.now } : {}),
  });
}
