import type {
  CompositionJobMetadata,
  IssueCompositionRecordV2,
  IssueCompositionRequest,
  NativeArtifactMetadata,
  NativeJobRecord,
} from '../../../packages/contracts/src/index.ts';
import type { WordTransferSet } from '../word-template-transfer.ts';
import { sha256Hex, type IssueCompositionOutput, type ResolvedIssueComposition } from './composition-validation.ts';

export interface IssueCompositionArtifactStorePort {
  readonly verifiesDigestOnRead?: boolean;
  list(): Promise<NativeArtifactMetadata[]>;
  get?(artifactId: string): Promise<NativeArtifactMetadata | null>;
  findSourceBySha256?(projectId: string, sha256: string): Promise<NativeArtifactMetadata | null>;
  listByJobId?(jobId: string): Promise<NativeArtifactMetadata[]>;
  read(artifactId: string): Promise<Buffer>;
  putSource(input: { projectId: string; bytes: Buffer }): Promise<NativeArtifactMetadata>;
  putDerivative(input: {
    projectId: string;
    sourceArtifactId: string;
    jobId: string;
    bytes: Buffer;
    validationStatus?: 'unverified' | 'structural';
  }): Promise<NativeArtifactMetadata>;
  putReport(input: { projectId: string; sourceArtifactId: string; jobId: string; bytes: Buffer }): Promise<NativeArtifactMetadata>;
}

export async function findCompositionSourceArtifactBySha256(
  artifacts: IssueCompositionArtifactStorePort,
  projectId: string,
  digest: string,
): Promise<NativeArtifactMetadata | undefined> {
  if (artifacts.findSourceBySha256) {
    return (await artifacts.findSourceBySha256(projectId, digest)) ?? undefined;
  }
  const list = await artifacts.list();
  return list.find((artifact) => artifact.kind === 'source' && artifact.projectId === projectId && artifact.sha256 === digest);
}

export async function listCompositionJobArtifacts(
  artifacts: IssueCompositionArtifactStorePort,
  jobId: string,
): Promise<NativeArtifactMetadata[]> {
  if (artifacts.listByJobId) {
    return artifacts.listByJobId(jobId);
  }
  const list = await artifacts.list();
  return list.filter((item) => item.jobId === jobId);
}

async function getCompositionRecordArtifacts(
  artifacts: IssueCompositionArtifactStorePort,
  derivativeArtifactId: string,
  qcArtifactId: string,
): Promise<[NativeArtifactMetadata | undefined, NativeArtifactMetadata | undefined]> {
  if (artifacts.get) {
    const [derivative, qc] = await Promise.all([
      artifacts.get(derivativeArtifactId),
      artifacts.get(qcArtifactId),
    ]);
    return [derivative ?? undefined, qc ?? undefined];
  }
  const items = await artifacts.list();
  return [
    items.find((item) => item.artifactId === derivativeArtifactId),
    items.find((item) => item.artifactId === qcArtifactId),
  ];
}

export async function ensureCompositionSourceArtifact(
  artifacts: IssueCompositionArtifactStorePort,
  request: IssueCompositionRequest,
  context: ResolvedIssueComposition,
): Promise<NativeArtifactMetadata> {
  const existing = await findCompositionSourceArtifactBySha256(artifacts, request.projectId, request.idmlSourceSha256);
  if (existing) {
    const read = await artifacts.read(existing.artifactId);
    const metaOk =
      existing.kind === 'source' &&
      existing.projectId === request.projectId &&
      existing.sha256 === request.idmlSourceSha256 &&
      existing.sizeBytes === context.sourceIdmlBytes.length;
    if (!metaOk || !read.equals(context.sourceIdmlBytes)) {
      throw new Error('COMPOSITION_SOURCE_ARTIFACT_INTEGRITY_FAILURE');
    }
    return existing;
  }
  const source = await artifacts.putSource({
    projectId: request.projectId,
    bytes: context.sourceIdmlBytes,
  });
  const metaOk =
    source.kind === 'source' &&
    source.projectId === request.projectId &&
    source.sha256 === request.idmlSourceSha256 &&
    source.sizeBytes === context.sourceIdmlBytes.length;
  if (!metaOk) {
    throw new Error('COMPOSITION_SOURCE_ARTIFACT_INTEGRITY_FAILURE');
  }
  return source;
}

async function putAndVerifyArtifact(params: {
  artifacts: IssueCompositionArtifactStorePort;
  kind: 'derivative' | 'report';
  projectId: string;
  sourceArtifactId: string;
  jobId: string;
  bytes: Buffer;
  digest: string;
}): Promise<NativeArtifactMetadata> {
  const { artifacts, kind, projectId, sourceArtifactId, jobId, bytes, digest } = params;
  const artifact = kind === 'derivative'
    ? await artifacts.putDerivative({ projectId, sourceArtifactId, jobId, bytes, validationStatus: 'structural' })
    : await artifacts.putReport({ projectId, sourceArtifactId, jobId, bytes });
  if (artifact.sha256 !== digest || artifact.sizeBytes !== bytes.length) {
    throw new Error('COMPOSITION_ARTIFACT_INTEGRITY_FAILURE');
  }
  return artifact;
}

export async function getOrPutCompositionArtifact(params: {
  artifacts: IssueCompositionArtifactStorePort;
  kind: 'derivative' | 'report';
  projectId: string;
  sourceArtifactId: string;
  jobId: string;
  bytes: Buffer;
}): Promise<NativeArtifactMetadata> {
  const { artifacts, kind, projectId, sourceArtifactId, jobId, bytes } = params;
  const digest = sha256Hex(bytes);
  const entries = await listCompositionJobArtifacts(artifacts, jobId);
  const byJob = entries.filter((item) => item.jobId === jobId && item.projectId === projectId && item.kind === kind);
  if (byJob.length > 1) throw new Error('COMPOSITION_DUPLICATE_ARTIFACTS_REQUIRE_RECONCILIATION');

  const existing = byJob.find((item) => item.sha256 === digest && item.sourceArtifactId === sourceArtifactId);
  if (existing) {
    if (!(await artifacts.read(existing.artifactId)).equals(bytes)) {
      throw new Error('COMPOSITION_ARTIFACT_CONTENT_MISMATCH');
    }
    return existing;
  }
  if (byJob.length) throw new Error('COMPOSITION_JOB_ARTIFACT_IDENTITY_CONFLICT');
  return putAndVerifyArtifact({ artifacts, kind, projectId, sourceArtifactId, jobId, bytes, digest });
}

export function buildCompositionQcBuffer(params: {
  request: IssueCompositionRequest;
  digest: string;
  derivativeSha256: string;
  output: IssueCompositionOutput;
  compositionMetadata: CompositionJobMetadata;
  editorTransfers?: WordTransferSet;
}): Buffer {
  const { request, digest, derivativeSha256, output, compositionMetadata, editorTransfers } = params;
  return Buffer.from(JSON.stringify({
    schemaVersion: '1.0.0',
    kind: 'editable-idml-structural-qc',
    classification: output.classification,
    requestDigest: digest,
    projectId: request.projectId,
    planId: request.planId,
    planVersion: request.planVersion,
    idmlSourceFileId: request.idmlSourceFileId,
    idmlSourceSha256: request.idmlSourceSha256,
    compiledIrSchemaVersion: compositionMetadata.compiledIrSchemaVersion,
    capabilities: compositionMetadata.capabilities,
    articleLossReportDigests: compositionMetadata.articleLossReportDigests,
    compositionMetadata,
    articles: request.articles,
    derivativeSha256,
    warnings: output.warnings,
    ...(editorTransfers ? {
      wordTemplateTransfers: [...editorTransfers].map(([articleId, transfer]) => ({
        articleId,
        ...transfer,
        policy: 'editor-reviewed-template-typography-v1',
      })),
    } : {}),
    ...(output.producerBinding ? { producerBinding: output.producerBinding } : {}),
    ...(output.overflowLayoutJson ? { overflowLayoutJson: output.overflowLayoutJson } : {}),
    ...(output.editorialReconciliation ? { editorialReconciliation: output.editorialReconciliation } : {}),
    structuralValidationReport: output.structuralValidationReport,
    overset: 'not-measured',
    nativeLayoutVerified: false,
    nativeCompatibility: 'NOT TESTED',
  }, null, 2));
}

function isArtifactLineageValid(
  artifact: NativeArtifactMetadata | undefined,
  expectedKind: 'derivative' | 'report',
  record: IssueCompositionRecordV2,
  job: NativeJobRecord,
): artifact is NativeArtifactMetadata {
  if (!artifact || artifact.kind !== expectedKind) return false;
  if (artifact.projectId !== record.projectId || artifact.sourceArtifactId !== job.sourceArtifactId) return false;
  return artifact.jobId === job.jobId && artifact.validationStatus === 'structural';
}

function assertArtifactJobLineage(
  record: IssueCompositionRecordV2,
  job: NativeJobRecord,
  derivative: NativeArtifactMetadata | undefined,
  qc: NativeArtifactMetadata | undefined,
): { derivative: NativeArtifactMetadata; qc: NativeArtifactMetadata } {
  const validDerivative = isArtifactLineageValid(derivative, 'derivative', record, job) && derivative.sha256 === record.derivativeSha256;
  const validQc = isArtifactLineageValid(qc, 'report', record, job);
  if (!validDerivative || !validQc) throw new Error('COMPOSITION_ARTIFACT_JOB_LINEAGE_MISMATCH');

  if (job.state === 'succeeded') {
    assertSucceededResultIds(job.resultArtifactIds, derivative.artifactId, qc.artifactId);
  }
  return { derivative, qc };
}

export function assertSucceededJobResultArtifacts(
  record: IssueCompositionRecordV2,
  job: NativeJobRecord,
): void {
  if (job.state !== 'succeeded') return;
  if (!record.derivativeArtifactId || !record.qcArtifactId) {
    throw new Error('COMPOSITION_ARTIFACT_JOB_LINEAGE_MISMATCH');
  }
  assertSucceededResultIds(job.resultArtifactIds, record.derivativeArtifactId, record.qcArtifactId);
}

function assertSucceededResultIds(
  resultIds: readonly string[] | undefined,
  derivativeId: string,
  qcId: string,
): void {
  const hasBoth = Boolean(resultIds?.includes(derivativeId) && resultIds.includes(qcId));
  const isDistinctPair = resultIds?.length === 2 && new Set(resultIds).size === 2;
  if (!hasBoth || !isDistinctPair) throw new Error('COMPOSITION_ARTIFACT_JOB_LINEAGE_MISMATCH');
}

function isQcEnvelopeCoreMatching(record: IssueCompositionRecordV2, parsed: Record<string, unknown>): boolean {
  return (
    parsed.classification === 'structurally-composed' &&
    parsed.requestDigest === record.requestDigest &&
    parsed.derivativeSha256 === record.derivativeSha256 &&
    parsed.nativeLayoutVerified === false &&
    parsed.overset === 'not-measured'
  );
}

function isQcProjectScopeMatching(record: IssueCompositionRecordV2, parsed: Record<string, unknown>): boolean {
  return (
    parsed.projectId === record.projectId &&
    parsed.planId === record.planId &&
    parsed.planVersion === record.planVersion &&
    parsed.idmlSourceFileId === record.idmlSourceFileId &&
    parsed.idmlSourceSha256 === record.idmlSourceSha256
  );
}

function assertQcReportIdentity(record: IssueCompositionRecordV2, report: unknown): Record<string, unknown> {
  if (!report || typeof report !== 'object') {
    throw new Error('COMPOSITION_QC_REPORT_IDENTITY_MISMATCH');
  }
  const parsed = report as Record<string, unknown>;
  const producerMatches = JSON.stringify(parsed.producerBinding ?? null) === JSON.stringify(record.producerBinding ?? null);
  const metadataMatches =
    record.compositionMetadata === undefined ||
    JSON.stringify(parsed.compositionMetadata ?? null) === JSON.stringify(record.compositionMetadata);
  if (!isQcEnvelopeCoreMatching(record, parsed) || !isQcProjectScopeMatching(record, parsed) || !producerMatches || !metadataMatches) {
    throw new Error('COMPOSITION_QC_REPORT_IDENTITY_MISMATCH');
  }
  return parsed;
}

function isSingleQcArticleEqual(
  article: IssueCompositionRecordV2['articles'][number],
  reported: Record<string, unknown> | undefined,
): boolean {
  if (!reported) return false;
  const idsMatch = reported.articleId === article.articleId && reported.docxFileId === article.docxFileId;
  const targetMatch = reported.docxSha256 === article.docxSha256 && reported.targetStoryId === article.targetStoryId;
  return idsMatch && targetMatch && JSON.stringify(reported.blocks) === JSON.stringify(article.blocks);
}

function assertQcArticlesIdentity(record: IssueCompositionRecordV2, qcArticles: unknown): void {
  if (!Array.isArray(qcArticles) || qcArticles.length !== record.articles.length) {
    throw new Error('COMPOSITION_QC_ARTICLE_IDENTITY_MISMATCH');
  }
  const mismatch = record.articles.some((article, index) =>
    !isSingleQcArticleEqual(article, qcArticles[index] as Record<string, unknown> | undefined),
  );
  if (mismatch) throw new Error('COMPOSITION_QC_ARTICLE_IDENTITY_MISMATCH');
}

export async function verifyCompositionRecordArtifacts(
  artifacts: IssueCompositionArtifactStorePort,
  record: IssueCompositionRecordV2,
  job: NativeJobRecord,
): Promise<void> {
  if (!record.derivativeArtifactId || !record.derivativeSha256 || !record.qcArtifactId) {
    throw new Error('COMPOSITION_RECORD_ARTIFACTS_INCOMPLETE');
  }
  const [derivative, qc] = await getCompositionRecordArtifacts(artifacts, record.derivativeArtifactId, record.qcArtifactId);
  const verified = assertArtifactJobLineage(record, job, derivative, qc);

  const [derivativeBytes, qcBytes] = await Promise.all([
    artifacts.read(verified.derivative.artifactId),
    artifacts.read(verified.qc.artifactId),
  ]);
  if (artifacts.verifiesDigestOnRead) {
    if (derivativeBytes.length !== verified.derivative.sizeBytes || qcBytes.length !== verified.qc.sizeBytes) {
      throw new Error('COMPOSITION_ARTIFACT_REOPEN_INTEGRITY_FAILURE');
    }
  } else if (sha256Hex(derivativeBytes) !== record.derivativeSha256 || sha256Hex(qcBytes) !== verified.qc.sha256) {
    throw new Error('COMPOSITION_ARTIFACT_REOPEN_INTEGRITY_FAILURE');
  }

  let report: unknown;
  try {
    report = JSON.parse(qcBytes.toString('utf8'));
  } catch {
    throw new Error('COMPOSITION_QC_REPORT_INVALID');
  }
  const parsedReport = assertQcReportIdentity(record, report);
  assertQcArticlesIdentity(record, parsedReport.articles);
}
