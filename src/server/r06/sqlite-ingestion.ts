import crypto from 'node:crypto';
import {
  type IdmlInspectionReport,
  type NativeArtifactMetadata,
  type StructuredArticle,
  type UploadedFileRecord,
} from '../../../packages/contracts/src/index.ts';
import { inspectIdmlBuffer } from '../../../packages/idml-core/src/index.ts';
import { parseDocxBuffer } from '../../../packages/docx-core/src/index.ts';
import { type LocalArtifactStore } from '../artifact-store.ts';
import { type AutoDesignDnaExtractionStatus } from '../design-dna-state.ts';
import {
  JPEG_MAGIC,
  PNG_MAGIC,
  SAFE_ARTIFACT_ID,
  hashPrivateSourceFileSync,
  readPrivateSourceFileSync,
  sniffJpegHeaderFromFile,
  sniffPdfHeaderFromFile,
  sniffPngHeaderFromFile,
  type PreparedStatements,
} from './sqlite-schema.ts';

export interface PublishAcceptedSourceParams {
  projectId: string;
  record: UploadedFileRecord;
  input: { bytes: Buffer } | { sourceFilePath: string };
  extras?: { idmlReport?: IdmlInspectionReport; article?: StructuredArticle };
  targetArtifactStore?: LocalArtifactStore;
}

export interface IngestPublishedSourceRequest {
  projectId: string;
  originalName: string;
  artifact: NativeArtifactMetadata;
  isSampleData: boolean;
  source?: { bytes?: Buffer; sourceFilePath?: string };
}

export interface IngestFilePathRequest {
  projectId: string;
  originalName: string;
  sourceFilePath: string;
  isSampleData: boolean;
  targetArtifactStore?: LocalArtifactStore;
}

export interface IngestBufferRequest {
  projectId: string;
  originalName: string;
  buffer: Buffer;
  isSampleData: boolean;
}

export interface SqliteIngestionHost {
  assertWritable: () => void;
  requireStatements: () => PreparedStatements;
  resolveArtifactStoreForId: (artifactId: string) => LocalArtifactStore | null;
  runWriteTransaction: <T>(fn: () => T) => T;
  recordActiveBlob: (sizeBytes: number) => void;
  persistMetadataOnlyFile: (record: UploadedFileRecord) => void;
  publishAndPersistAcceptedSource: (params: PublishAcceptedSourceParams) => Promise<NativeArtifactMetadata>;
  runAutoDesignDnaExtraction: (
    projectId: string,
    isSampleData: boolean,
    report: IdmlInspectionReport,
  ) => AutoDesignDnaExtractionStatus;
  sanitizeFilename: (rawName: string) => string;
}

export interface IngestSourceResult {
  file: UploadedFileRecord;
  idmlReport?: IdmlInspectionReport;
  article?: StructuredArticle;
  artifact?: NativeArtifactMetadata;
  designDnaExtraction?: AutoDesignDnaExtractionStatus;
}

type SourceFileCategory = 'indd' | 'idml' | 'docx' | 'pdf' | 'png' | 'jpeg';

interface BaseIngestionContext {
  fileId: string;
  projectId: string;
  originalName: string;
  sanitizedName: string;
  category: SourceFileCategory;
  uploadedAt: string;
  isSampleData: boolean;
}

interface FileRecordSeed extends BaseIngestionContext {
  sizeBytes: number;
  sha256: string;
}

interface SourcePersistenceAdapter {
  readMetaAndBytesForParsing: () => Promise<{ buffer: Buffer; sha256: string; sizeBytes: number }>;
  readMetaOnly: () => { sha256: string; sizeBytes: number };
  persistAccepted: (
    record: UploadedFileRecord,
    extras?: PublishAcceptedSourceParams['extras'],
  ) => Promise<NativeArtifactMetadata | undefined>;
  includeArtifactInResult: boolean;
  catchReadErrorsAsRejected: boolean;
}

const EXTENSION_CATEGORY: Record<string, SourceFileCategory> = {
  '.indd': 'indd',
  '.indt': 'indd',
  '.idml': 'idml',
  '.zip': 'idml',
  '.docx': 'docx',
  '.pdf': 'pdf',
  '.png': 'png',
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
};

const HEADER_CHECKS: Partial<
  Record<
    SourceFileCategory,
    {
      magic: Buffer;
      sniffFile: (filePath: string) => boolean;
      errorMessage: string;
    }
  >
> = {
  pdf: {
    magic: Buffer.from('%PDF-', 'ascii'),
    sniffFile: sniffPdfHeaderFromFile,
    errorMessage: 'GECERSIZ_PDF_BASLIGI: Dosya uzantısı .pdf olmasına rağmen %PDF- imzası taşımıyor.',
  },
  png: {
    magic: PNG_MAGIC,
    sniffFile: sniffPngHeaderFromFile,
    errorMessage: 'GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .png olmasına rağmen geçerli PNG imzası taşımıyor.',
  },
  jpeg: {
    magic: JPEG_MAGIC,
    sniffFile: sniffJpegHeaderFromFile,
    errorMessage: 'GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .jpg/.jpeg olmasına rağmen geçerli JPEG imzası taşımıyor.',
  },
};

function assertProjectExists(host: SqliteIngestionHost, projectId: string): void {
  const stmts = host.requireStatements();
  if (!stmts.getProject.get(projectId)) {
    throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
  }
}

function assertValidPublishedArtifact(artifact: NativeArtifactMetadata, projectId: string): void {
  if (artifact.kind !== 'source') {
    throw new Error('PERSISTED_SOURCE_INTEGRITY_MISMATCH');
  }
  if (artifact.projectId !== projectId) {
    throw new Error('PERSISTED_SOURCE_INTEGRITY_MISMATCH');
  }
  if (!SAFE_ARTIFACT_ID.test(artifact.artifactId)) {
    throw new Error('PERSISTED_SOURCE_INTEGRITY_MISMATCH');
  }
}

function extractExtension(sanitizedName: string): string {
  const dotIndex = sanitizedName.lastIndexOf('.');
  return dotIndex >= 0 ? sanitizedName.slice(dotIndex).toLowerCase() : '';
}

function classifySourceFile(sanitizedName: string): SourceFileCategory {
  const category = EXTENSION_CATEGORY[extractExtension(sanitizedName)];
  if (!category) {
    throw new Error(
      `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg, .indd.`,
    );
  }
  return category;
}

function createBaseIngestionContext(
  host: SqliteIngestionHost,
  params: { projectId: string; originalName: string; isSampleData: boolean },
): BaseIngestionContext {
  const sanitizedName = host.sanitizeFilename(params.originalName);
  const category = classifySourceFile(sanitizedName);
  return {
    fileId: `file-${crypto.randomUUID().slice(0, 8)}`,
    projectId: params.projectId,
    originalName: params.originalName,
    sanitizedName,
    category,
    uploadedAt: new Date().toISOString(),
    isSampleData: params.isSampleData,
  };
}

function hasBufferMagic(buffer: Buffer, magic: Buffer): boolean {
  if (buffer.length < magic.length) return false;
  return buffer.subarray(0, magic.length).equals(magic);
}

function assertBufferHeaderValid(category: SourceFileCategory, buffer: Buffer): void {
  const rule = HEADER_CHECKS[category];
  if (!rule) return;
  if (!hasBufferMagic(buffer, rule.magic)) {
    throw new Error(rule.errorMessage);
  }
}

function assertFileHeaderValid(category: SourceFileCategory, sourceFilePath: string): void {
  const rule = HEADER_CHECKS[category];
  if (!rule) return;
  if (!rule.sniffFile(sourceFilePath)) {
    throw new Error(rule.errorMessage);
  }
}

async function assertPublishedHeaderValid(
  category: SourceFileCategory,
  resolveBytes: () => Promise<Buffer>,
  source?: { bytes?: Buffer; sourceFilePath?: string },
): Promise<void> {
  const rule = HEADER_CHECKS[category];
  if (!rule) return;
  if (source?.bytes) {
    assertBufferHeaderValid(category, source.bytes);
    return;
  }
  if (source?.sourceFilePath) {
    assertFileHeaderValid(category, source.sourceFilePath);
    return;
  }
  assertBufferHeaderValid(category, await resolveBytes());
}

type FileRecordDetails = Pick<
  UploadedFileRecord,
  'kind' | 'mimeType' | 'status' | 'proofKind' | 'statusMessage'
>;

function createFileRecord(seed: FileRecordSeed, details: FileRecordDetails): UploadedFileRecord {
  return {
    fileId: seed.fileId,
    projectId: seed.projectId,
    originalName: seed.originalName,
    sanitizedName: seed.sanitizedName,
    sizeBytes: seed.sizeBytes,
    sha256: seed.sha256,
    uploadedAt: seed.uploadedAt,
    isSampleData: seed.isSampleData,
    ...details,
  };
}

function buildUnsupportedInddRecord(seed: FileRecordSeed): UploadedFileRecord {
  return createFileRecord(seed, {
    kind: 'unsupported',
    mimeType: 'application/x-indesign',
    status: 'unsupported',
    proofKind: 'none',
    statusMessage:
      'Doğrudan .indd/.indt ikili (binary) dosyaları tarayıcıda ayrıştırılamaz. Lütfen InDesign üzerinden .idml olarak dışa aktarın veya Faz D yerel InDesign UXP adaptörünü bekleyin.',
  });
}

function buildRejectedRecord(
  seed: FileRecordSeed,
  kind: 'idml' | 'docx',
  err: unknown,
): UploadedFileRecord {
  return createFileRecord(seed, {
    kind,
    mimeType: 'application/octet-stream',
    status: 'rejected',
    proofKind: 'none',
    statusMessage: (err as Error).message,
  });
}

function buildAcceptedIdmlRecord(seed: FileRecordSeed, report: IdmlInspectionReport): UploadedFileRecord {
  const statusMessage =
    report.findings.length > 0
      ? `IDML ayrıştırıldı (${report.findings.length} bulgu/uyarı mevcut).`
      : 'IDML yapısal olarak eksiksiz ayrıştırıldı.';
  return createFileRecord(seed, {
    kind: 'idml',
    mimeType: 'application/vnd.adobe.indesign-idml-package',
    status: report.status,
    proofKind: 'approximate-structural-idml',
    statusMessage,
  });
}

function buildAcceptedDocxRecord(seed: FileRecordSeed, article: StructuredArticle): UploadedFileRecord {
  const status = article.lossAccounting.unsupportedBlocks > 0 ? 'partially-parsed' : 'parsed';
  return createFileRecord(seed, {
    kind: 'docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    status,
    proofKind: 'none',
    statusMessage: `${article.segments.length} kaynak blok ve ${article.lossAccounting.totalWordsExtracted} kelime çıkarıldı.`,
  });
}

function buildPdfRecord(seed: FileRecordSeed): UploadedFileRecord {
  return createFileRecord(seed, {
    kind: 'pdf',
    mimeType: 'application/pdf',
    status: 'parsed',
    proofKind: 'source-proof-pdf',
    statusMessage: 'Kullanıcı tarafından sağlanan kaynak PDF provası (Source Proof).',
  });
}

function buildImageRecord(seed: FileRecordSeed): UploadedFileRecord {
  const mimeType = seed.category === 'png' ? 'image/png' : 'image/jpeg';
  return createFileRecord(seed, {
    kind: 'image',
    mimeType,
    status: 'parsed',
    proofKind: 'none',
    statusMessage: 'Görsel varlığı kaynak bütünlüğü korunarak kaydedildi.',
  });
}

function persistPublishedAcceptedFile(
  host: SqliteIngestionHost,
  record: UploadedFileRecord,
  artifactId: string,
  extras?: PublishAcceptedSourceParams['extras'],
): void {
  host.runWriteTransaction(() => {
    const s = host.requireStatements();
    s.insertFile.run(
      record.fileId,
      record.projectId,
      artifactId,
      record.sha256,
      record.sizeBytes,
      record.kind,
      JSON.stringify(record),
    );
    if (extras?.idmlReport) {
      s.insertIdmlReport.run(record.fileId, extras.idmlReport.sha256, JSON.stringify(extras.idmlReport));
    }
    if (extras?.article) {
      s.insertArticle.run(
        extras.article.articleId,
        extras.article.sourceFileId,
        extras.article.sourceSha256,
        JSON.stringify(extras.article),
      );
    }
  });
  host.recordActiveBlob(record.sizeBytes);
}

async function resolvePublishedBytesForParsing(
  host: SqliteIngestionHost,
  artifactId: string,
  source?: { bytes?: Buffer; sourceFilePath?: string },
): Promise<Buffer> {
  if (source?.bytes) return source.bytes;
  if (source?.sourceFilePath) return readPrivateSourceFileSync(source.sourceFilePath);
  const store = host.resolveArtifactStoreForId(artifactId);
  if (!store) throw new Error('Artifact store is unavailable');
  return store.read(artifactId);
}

async function parseIdmlWithRejection(
  host: SqliteIngestionHost,
  base: BaseIngestionContext,
  adapter: SourcePersistenceAdapter,
): Promise<{ seed: FileRecordSeed; report: IdmlInspectionReport }> {
  const loaded = adapter.catchReadErrorsAsRejected ? null : await adapter.readMetaAndBytesForParsing();
  const meta = loaded ?? adapter.readMetaOnly();
  const seed: FileRecordSeed = { ...base, sha256: meta.sha256, sizeBytes: meta.sizeBytes };
  try {
    const buffer = loaded ? loaded.buffer : (await adapter.readMetaAndBytesForParsing()).buffer;
    const report = await inspectIdmlBuffer(buffer, {
      fileId: base.fileId,
      fileName: base.sanitizedName,
      isSampleData: base.isSampleData,
    });
    return { seed, report };
  } catch (err) {
    host.persistMetadataOnlyFile(buildRejectedRecord(seed, 'idml', err));
    throw err;
  }
}

async function parseDocxWithRejection(
  host: SqliteIngestionHost,
  base: BaseIngestionContext,
  adapter: SourcePersistenceAdapter,
): Promise<{ seed: FileRecordSeed; article: StructuredArticle }> {
  const loaded = adapter.catchReadErrorsAsRejected ? null : await adapter.readMetaAndBytesForParsing();
  const meta = loaded ?? adapter.readMetaOnly();
  const seed: FileRecordSeed = { ...base, sha256: meta.sha256, sizeBytes: meta.sizeBytes };
  const articleId = `art-${crypto.randomUUID().slice(0, 8)}`;
  try {
    const buffer = loaded ? loaded.buffer : (await adapter.readMetaAndBytesForParsing()).buffer;
    const article = await parseDocxBuffer(buffer, {
      articleId,
      sourceFileId: base.fileId,
      fileName: base.sanitizedName,
      isSampleData: base.isSampleData,
    });
    return { seed, article };
  } catch (err) {
    host.persistMetadataOnlyFile(buildRejectedRecord(seed, 'docx', err));
    throw err;
  }
}

function ingestInddSource(
  host: SqliteIngestionHost,
  base: BaseIngestionContext,
  adapter: SourcePersistenceAdapter,
): IngestSourceResult {
  const meta = adapter.readMetaOnly();
  const record = buildUnsupportedInddRecord({ ...base, sha256: meta.sha256, sizeBytes: meta.sizeBytes });
  host.persistMetadataOnlyFile(record);
  return { file: record };
}

async function ingestIdmlSource(
  host: SqliteIngestionHost,
  base: BaseIngestionContext,
  adapter: SourcePersistenceAdapter,
): Promise<IngestSourceResult> {
  const { seed, report } = await parseIdmlWithRejection(host, base, adapter);
  const record = buildAcceptedIdmlRecord(seed, report);
  const artifact = await adapter.persistAccepted(record, { idmlReport: report });
  const designDnaExtraction = host.runAutoDesignDnaExtraction(base.projectId, base.isSampleData, report);
  if (adapter.includeArtifactInResult) {
    return { file: record, idmlReport: report, artifact, designDnaExtraction };
  }
  return { file: record, idmlReport: report, designDnaExtraction };
}

async function ingestDocxSource(
  host: SqliteIngestionHost,
  base: BaseIngestionContext,
  adapter: SourcePersistenceAdapter,
): Promise<IngestSourceResult> {
  const { seed, article } = await parseDocxWithRejection(host, base, adapter);
  const record = buildAcceptedDocxRecord(seed, article);
  const artifact = await adapter.persistAccepted(record, { article });
  if (adapter.includeArtifactInResult) {
    return { file: record, article, artifact };
  }
  return { file: record, article };
}

async function ingestPdfSource(
  base: BaseIngestionContext,
  adapter: SourcePersistenceAdapter,
): Promise<IngestSourceResult> {
  const meta = adapter.readMetaOnly();
  const record = buildPdfRecord({ ...base, sha256: meta.sha256, sizeBytes: meta.sizeBytes });
  const artifact = await adapter.persistAccepted(record);
  return adapter.includeArtifactInResult ? { file: record, artifact } : { file: record };
}

async function ingestImageSource(
  base: BaseIngestionContext,
  adapter: SourcePersistenceAdapter,
): Promise<IngestSourceResult> {
  const meta = adapter.readMetaOnly();
  const record = buildImageRecord({ ...base, sha256: meta.sha256, sizeBytes: meta.sizeBytes });
  const artifact = await adapter.persistAccepted(record);
  return adapter.includeArtifactInResult ? { file: record, artifact } : { file: record };
}

async function dispatchSourceIngestion(
  host: SqliteIngestionHost,
  base: BaseIngestionContext,
  adapter: SourcePersistenceAdapter,
): Promise<IngestSourceResult> {
  if (base.category === 'indd') return ingestInddSource(host, base, adapter);
  if (base.category === 'idml') return ingestIdmlSource(host, base, adapter);
  if (base.category === 'docx') return ingestDocxSource(host, base, adapter);
  if (base.category === 'pdf') return ingestPdfSource(base, adapter);
  return ingestImageSource(base, adapter);
}

export async function ingestPublishedSourceImpl(
  host: SqliteIngestionHost,
  request: IngestPublishedSourceRequest,
): Promise<IngestSourceResult> {
  host.assertWritable();
  assertProjectExists(host, request.projectId);
  assertValidPublishedArtifact(request.artifact, request.projectId);
  const base = createBaseIngestionContext(host, request);
  const resolveBytes = () => resolvePublishedBytesForParsing(host, request.artifact.artifactId, request.source);
  await assertPublishedHeaderValid(base.category, resolveBytes, request.source);

  const adapter: SourcePersistenceAdapter = {
    readMetaAndBytesForParsing: async () => ({
      buffer: await resolveBytes(),
      sha256: request.artifact.sha256,
      sizeBytes: request.artifact.sizeBytes,
    }),
    readMetaOnly: () => ({
      sha256: request.artifact.sha256,
      sizeBytes: request.artifact.sizeBytes,
    }),
    persistAccepted: async (record, extras) => {
      persistPublishedAcceptedFile(host, record, request.artifact.artifactId, extras);
      return undefined;
    },
    includeArtifactInResult: false,
    catchReadErrorsAsRejected: true,
  };
  return dispatchSourceIngestion(host, base, adapter);
}

export async function ingestFilePathImpl(
  host: SqliteIngestionHost,
  request: IngestFilePathRequest,
): Promise<IngestSourceResult> {
  assertProjectExists(host, request.projectId);
  const base = createBaseIngestionContext(host, request);
  assertFileHeaderValid(base.category, request.sourceFilePath);

  const adapter: SourcePersistenceAdapter = {
    readMetaAndBytesForParsing: async () => {
      const buffer = readPrivateSourceFileSync(request.sourceFilePath);
      const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      return { buffer, sha256, sizeBytes: buffer.byteLength };
    },
    readMetaOnly: () => hashPrivateSourceFileSync(request.sourceFilePath),
    persistAccepted: (record, extras) =>
      host.publishAndPersistAcceptedSource({
        projectId: request.projectId,
        record,
        input: { sourceFilePath: request.sourceFilePath },
        extras,
        targetArtifactStore: request.targetArtifactStore,
      }),
    includeArtifactInResult: true,
    catchReadErrorsAsRejected: false,
  };
  return dispatchSourceIngestion(host, base, adapter);
}

export async function ingestBufferImpl(
  host: SqliteIngestionHost,
  request: IngestBufferRequest,
): Promise<IngestSourceResult> {
  host.assertWritable();
  assertProjectExists(host, request.projectId);
  const base = createBaseIngestionContext(host, request);
  assertBufferHeaderValid(base.category, request.buffer);

  const immutableBytes = Buffer.from(request.buffer);
  const sha256 = crypto.createHash('sha256').update(immutableBytes).digest('hex');
  const sizeBytes = immutableBytes.byteLength;

  const adapter: SourcePersistenceAdapter = {
    readMetaAndBytesForParsing: async () => ({ buffer: immutableBytes, sha256, sizeBytes }),
    readMetaOnly: () => ({ sha256, sizeBytes }),
    persistAccepted: (record, extras) =>
      host.publishAndPersistAcceptedSource({
        projectId: request.projectId,
        record,
        input: { bytes: immutableBytes },
        extras,
      }),
    includeArtifactInResult: false,
    catchReadErrorsAsRejected: false,
  };
  return dispatchSourceIngestion(host, base, adapter);
}
