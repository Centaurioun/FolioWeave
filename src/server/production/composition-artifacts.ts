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
  list(): Promise<NativeArtifactMetadata[]>;
  get?(artifactId: string): Promise<NativeArtifactMetadata | null>;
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

export class RunArtifactMetadataCache {
  private entries: NativeArtifactMetadata[] | null = null;

  constructor(private readonly artifacts: IssueCompositionArtifactStorePort) {}

  async list(): Promise<NativeArtifactMetadata[]> {
    if (this.entries === null) {
      this.entries = await this.artifacts.list();
    }
    return this.entries;
  }

  record(metadata: NativeArtifactMetadata): void {
    if (this.entries === null) return;
    const copy = { ...metadata };
    const index = this.entries.findIndex((item) => item.artifactId === metadata.artifactId);
    if (index >= 0) this.entries[index] = copy;
    else this.entries.push(copy);
  }
}

export async function ensureCompositionSourceArtifact(
  artifacts: IssueCompositionArtifactStorePort,
  request: IssueCompositionRequest,
  context: ResolvedIssueComposition,
  runCache?: RunArtifactMetadataCache,
): Promise<NativeArtifactMetadata> {
  const list = runCache ? await runCache.list() : await artifacts.list();
  const existing = list.find(
    (artifact) =>
      artifact.kind === 'source' &&
      artifact.projectId === request.projectId &&
      artifact.sha256 === request.idmlSourceSha256,
  );
  const source = existing ?? await artifacts.putSource({
    projectId: request.projectId,
    bytes: context.sourceIdmlBytes,
  });
  if (!existing) runCache?.record(source);
  const read = await artifacts.read(source.artifactId);
  const shaOk = source.sha256 === request.idmlSourceSha256;
  const sizeOk = source.sizeBytes === context.sourceIdmlBytes.length;
  if (!shaOk || !sizeOk || !read.equals(context.sourceIdmlBytes)) {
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
  runCache?: RunArtifactMetadataCache;
}): Promise<NativeArtifactMetadata> {
  const { artifacts, kind, projectId, sourceArtifactId, jobId, bytes, digest, runCache } = params;
  const artifact = kind === 'derivative'
    ? await artifacts.putDerivative({ projectId, sourceArtifactId, jobId, bytes, validationStatus: 'structural' })
    : await artifacts.putReport({ projectId, sourceArtifactId, jobId, bytes });
  runCache?.record(artifact);
  const storedBytes = await artifacts.read(artifact.artifactId);
  const integrityOk = artifact.sha256 === digest && artifact.sizeBytes === bytes.length && storedBytes.equals(bytes);
  if (!integrityOk) throw new Error('COMPOSITION_ARTIFACT_INTEGRITY_FAILURE');
  return artifact;
}

export async function getOrPutCompositionArtifact(params: {
  artifacts: IssueCompositionArtifactStorePort;
  kind: 'derivative' | 'report';
  projectId: string;
  sourceArtifactId: string;
  jobId: string;
  bytes: Buffer;
  runCache?: RunArtifactMetadataCache;
}): Promise<NativeArtifactMetadata> {
  const { artifacts, kind, projectId, sourceArtifactId, jobId, bytes, runCache } = params;
  const digest = sha256Hex(bytes);
  const entries = runCache ? await runCache.list() : await artifacts.list();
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
  return putAndVerifyArtifact({ artifacts, kind, projectId, sourceArtifactId, jobId, bytes, digest, runCache });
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
  artifact: NativeArtifactMetadata | null | undefined,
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
  derivative: NativeArtifactMetadata | null | undefined,
  qc: NativeArtifactMetadata | null | undefined,
): { derivative: NativeArtifactMetadata; qc: NativeArtifactMetadata } {
  const validDerivative = isArtifactLineageValid(derivative, 'derivative', record, job) && derivative.sha256 === record.derivativeSha256;
  const validQc = isArtifactLineageValid(qc, 'report', record, job);
  if (!validDerivative || !validQc) throw new Error('COMPOSITION_ARTIFACT_JOB_LINEAGE_MISMATCH');

  if (job.state === 'succeeded') {
    assertSucceededResultIds(job.resultArtifactIds, derivative.artifactId, qc.artifactId);
  }
  return { derivative, qc };
}

export function assertSucceededResultIds(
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

async function resolveRecordArtifacts(
  artifacts: IssueCompositionArtifactStorePort,
  record: IssueCompositionRecordV2,
  runCache?: RunArtifactMetadataCache,
): Promise<{ derivative: NativeArtifactMetadata | null | undefined; qc: NativeArtifactMetadata | null | undefined }> {
  if (runCache) {
    const items = await runCache.list();
    return {
      derivative: items.find((item) => item.artifactId === record.derivativeArtifactId),
      qc: items.find((item) => item.artifactId === record.qcArtifactId),
    };
  }
  if (artifacts.get) {
    const [derivative, qc] = await Promise.all([
      artifacts.get(record.derivativeArtifactId!),
      artifacts.get(record.qcArtifactId!),
    ]);
    return { derivative, qc };
  }
  const items = await artifacts.list();
  return {
    derivative: items.find((item) => item.artifactId === record.derivativeArtifactId),
    qc: items.find((item) => item.artifactId === record.qcArtifactId),
  };
}

export async function verifyCompositionRecordArtifacts(
  artifacts: IssueCompositionArtifactStorePort,
  record: IssueCompositionRecordV2,
  job: NativeJobRecord,
  runCache?: RunArtifactMetadataCache,
): Promise<void> {
  if (!record.derivativeArtifactId || !record.derivativeSha256 || !record.qcArtifactId) {
    throw new Error('COMPOSITION_RECORD_ARTIFACTS_INCOMPLETE');
  }
  const { derivative, qc } = await resolveRecordArtifacts(artifacts, record, runCache);
  const verified = assertArtifactJobLineage(record, job, derivative, qc);

  const [derivativeBytes, qcBytes] = await Promise.all([
    artifacts.read(verified.derivative.artifactId),
    artifacts.read(verified.qc.artifactId),
  ]);
  if (sha256Hex(derivativeBytes) !== record.derivativeSha256 || sha256Hex(qcBytes) !== verified.qc.sha256) {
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
