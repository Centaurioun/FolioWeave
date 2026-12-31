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

export async function ingestPublishedSourceImpl(
  host: SqliteIngestionHost,
  projectId: string,
  originalName: string,
  artifact: NativeArtifactMetadata,
  isSampleData: boolean,
  source?: { bytes?: Buffer; sourceFilePath?: string },
): Promise<IngestSourceResult> {
  host.assertWritable();
  const stmts = host.requireStatements();
  if (!stmts.getProject.get(projectId)) {
    throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
  }
  if (artifact.kind !== 'source' || artifact.projectId !== projectId || !SAFE_ARTIFACT_ID.test(artifact.artifactId)) {
    throw new Error('PERSISTED_SOURCE_INTEGRITY_MISMATCH');
  }

  const sanitizedName = host.sanitizeFilename(originalName);
  const lower = sanitizedName.toLowerCase();
  if (!/\.(idml|zip|docx|pdf|png|jpe?g|indt|indd)$/.test(lower)) {
    throw new Error(
      `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg, .indd.`,
    );
  }

  const resolveBytesForParsing = async (): Promise<Buffer> => {
    if (source?.bytes) return source.bytes;
    if (source?.sourceFilePath) return readPrivateSourceFileSync(source.sourceFilePath);
    const store = host.resolveArtifactStoreForId(artifact.artifactId);
    if (!store) throw new Error('Artifact store is unavailable');
    return store.read(artifact.artifactId);
  };

  if (lower.endsWith('.pdf')) {
    const hasValidPdfHeader = source?.bytes
      ? source.bytes.length >= 5 && source.bytes.subarray(0, 5).toString('ascii') === '%PDF-'
      : source?.sourceFilePath
        ? sniffPdfHeaderFromFile(source.sourceFilePath)
        : (await resolveBytesForParsing()).subarray(0, 5).toString('ascii') === '%PDF-';
    if (!hasValidPdfHeader) {
      throw new Error('GECERSIZ_PDF_BASLIGI: Dosya uzantısı .pdf olmasına rağmen %PDF- imzası taşımıyor.');
    }
  }
  if (lower.endsWith('.png')) {
    const hasValidPngHeader = source?.bytes
      ? source.bytes.length >= PNG_MAGIC.length && source.bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)
      : source?.sourceFilePath
        ? sniffPngHeaderFromFile(source.sourceFilePath)
        : (await resolveBytesForParsing()).subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
    if (!hasValidPngHeader) {
      throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .png olmasına rağmen geçerli PNG imzası taşımıyor.');
    }
  }
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    const hasValidJpegHeader = source?.bytes
      ? source.bytes.length >= JPEG_MAGIC.length && source.bytes.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC)
      : source?.sourceFilePath
        ? sniffJpegHeaderFromFile(source.sourceFilePath)
        : (await resolveBytesForParsing()).subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC);
    if (!hasValidJpegHeader) {
      throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .jpg/.jpeg olmasına rağmen geçerli JPEG imzası taşımıyor.');
    }
  }

  const fileId = `file-${crypto.randomUUID().slice(0, 8)}`;
  const uploadedAt = new Date().toISOString();
  const sha256 = artifact.sha256;
  const sizeBytes = artifact.sizeBytes;

  const persistFile = (
    record: UploadedFileRecord,
    artifactId: string | null,
    extras?: { idmlReport?: IdmlInspectionReport; article?: StructuredArticle },
  ) => {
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
    if (artifactId !== null) {
      host.recordActiveBlob(record.sizeBytes);
    }
  };

  if (lower.endsWith('.indd') || lower.endsWith('.indt')) {
    const record: UploadedFileRecord = {
      fileId,
      projectId,
      originalName,
      sanitizedName,
      kind: 'unsupported',
      mimeType: 'application/x-indesign',
      sizeBytes,
      sha256,
      uploadedAt,
      status: 'unsupported',
      proofKind: 'none',
      statusMessage:
        'Doğrudan .indd/.indt ikili (binary) dosyaları tarayıcıda ayrıştırılamaz. Lütfen InDesign üzerinden .idml olarak dışa aktarın veya Faz D yerel InDesign UXP adaptörünü bekleyin.',
      isSampleData,
    };
    persistFile(record, null);
    return { file: record };
  }

  if (lower.endsWith('.idml') || lower.endsWith('.zip')) {
    try {
      const buffer = await resolveBytesForParsing();
      const report = await inspectIdmlBuffer(buffer, {
        fileId,
        fileName: sanitizedName,
        isSampleData,
      });
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'idml',
        mimeType: 'application/vnd.adobe.indesign-idml-package',
        sizeBytes,
        sha256,
        uploadedAt,
        status: report.status,
        proofKind: 'approximate-structural-idml',
        statusMessage:
          report.findings.length > 0
            ? `IDML ayrıştırıldı (${report.findings.length} bulgu/uyarı mevcut).`
            : 'IDML yapısal olarak eksiksiz ayrıştırıldı.',
        isSampleData,
      };
      persistFile(record, artifact.artifactId, { idmlReport: report });
      const designDnaExtraction = host.runAutoDesignDnaExtraction(projectId, isSampleData, report);
      return { file: record, idmlReport: report, designDnaExtraction };
    } catch (err) {
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'idml',
        mimeType: 'application/octet-stream',
        sizeBytes,
        sha256,
        uploadedAt,
        status: 'rejected',
        proofKind: 'none',
        statusMessage: (err as Error).message,
        isSampleData,
      };
      persistFile(record, null);
      throw err;
    }
  }

  if (lower.endsWith('.docx')) {
    try {
      const buffer = await resolveBytesForParsing();
      const articleId = `art-${crypto.randomUUID().slice(0, 8)}`;
      const article = await parseDocxBuffer(buffer, {
        articleId,
        sourceFileId: fileId,
        fileName: sanitizedName,
        isSampleData,
      });
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes,
        sha256,
        uploadedAt,
        status: article.lossAccounting.unsupportedBlocks > 0 ? 'partially-parsed' : 'parsed',
        proofKind: 'none',
        statusMessage: `${article.segments.length} kaynak blok ve ${article.lossAccounting.totalWordsExtracted} kelime çıkarıldı.`,
        isSampleData,
      };
      persistFile(record, artifact.artifactId, { article });
      return { file: record, article };
    } catch (err) {
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'docx',
        mimeType: 'application/octet-stream',
        sizeBytes,
        sha256,
        uploadedAt,
        status: 'rejected',
        proofKind: 'none',
        statusMessage: (err as Error).message,
        isSampleData,
      };
      persistFile(record, null);
      throw err;
    }
  }

  if (lower.endsWith('.pdf')) {
    const record: UploadedFileRecord = {
      fileId,
      projectId,
      originalName,
      sanitizedName,
      kind: 'pdf',
      mimeType: 'application/pdf',
      sizeBytes,
      sha256,
      uploadedAt,
      status: 'parsed',
      proofKind: 'source-proof-pdf',
      statusMessage: 'Kullanıcı tarafından sağlanan kaynak PDF provası (Source Proof).',
      isSampleData,
    };
    persistFile(record, artifact.artifactId);
    return { file: record };
  }

  if (lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    const mimeType = lower.endsWith('.png') ? 'image/png' : 'image/jpeg';
    const record: UploadedFileRecord = {
      fileId,
      projectId,
      originalName,
      sanitizedName,
      kind: 'image',
      mimeType,
      sizeBytes,
      sha256,
      uploadedAt,
      status: 'parsed',
      proofKind: 'none',
      statusMessage: 'Görsel varlığı kaynak bütünlüğü korunarak kaydedildi.',
      isSampleData,
    };
    persistFile(record, artifact.artifactId);
    return { file: record };
  }

  throw new Error(
    `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg.`,
  );
}

export async function ingestFilePathImpl(
  host: SqliteIngestionHost,
  projectId: string,
  originalName: string,
  sourceFilePath: string,
  isSampleData: boolean,
  targetArtifactStore?: LocalArtifactStore,
): Promise<IngestSourceResult> {
  const stmts = host.requireStatements();
  if (!stmts.getProject.get(projectId)) {
    throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
  }

  const sanitizedName = host.sanitizeFilename(originalName);
  const lower = sanitizedName.toLowerCase();
  if (!/\.(idml|zip|docx|pdf|png|jpe?g|indt|indd)$/.test(lower)) {
    throw new Error(
      `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg, .indd.`,
    );
  }
  if (lower.endsWith('.pdf') && !sniffPdfHeaderFromFile(sourceFilePath)) {
    throw new Error('GECERSIZ_PDF_BASLIGI: Dosya uzantısı .pdf olmasına rağmen %PDF- imzası taşımıyor.');
  }
  if (lower.endsWith('.png') && !sniffPngHeaderFromFile(sourceFilePath)) {
    throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .png olmasına rağmen geçerli PNG imzası taşımıyor.');
  }
  if ((lower.endsWith('.jpg') || lower.endsWith('.jpeg')) && !sniffJpegHeaderFromFile(sourceFilePath)) {
    throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .jpg/.jpeg olmasına rağmen geçerli JPEG imzası taşımıyor.');
  }

  const fileId = `file-${crypto.randomUUID().slice(0, 8)}`;
  const uploadedAt = new Date().toISOString();

  if (lower.endsWith('.indd') || lower.endsWith('.indt')) {
    const { sha256, sizeBytes } = hashPrivateSourceFileSync(sourceFilePath);
    const record: UploadedFileRecord = {
      fileId,
      projectId,
      originalName,
      sanitizedName,
      kind: 'unsupported',
      mimeType: 'application/x-indesign',
      sizeBytes,
      sha256,
      uploadedAt,
      status: 'unsupported',
      proofKind: 'none',
      statusMessage:
        'Doğrudan .indd/.indt ikili (binary) dosyaları tarayıcıda ayrıştırılamaz. Lütfen InDesign üzerinden .idml olarak dışa aktarın veya Faz D yerel InDesign UXP adaptörünü bekleyin.',
      isSampleData,
    };
    host.persistMetadataOnlyFile(record);
    return { file: record };
  }

  if (lower.endsWith('.idml') || lower.endsWith('.zip')) {
    const buffer = readPrivateSourceFileSync(sourceFilePath);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const sizeBytes = buffer.byteLength;
    let report: IdmlInspectionReport;
    try {
      report = await inspectIdmlBuffer(buffer, {
        fileId,
        fileName: sanitizedName,
        isSampleData,
      });
    } catch (err) {
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'idml',
        mimeType: 'application/octet-stream',
        sizeBytes,
        sha256,
        uploadedAt,
        status: 'rejected',
        proofKind: 'none',
        statusMessage: (err as Error).message,
        isSampleData,
      };
      host.persistMetadataOnlyFile(record);
      throw err;
    }
    const record: UploadedFileRecord = {
      fileId,
      projectId,
      originalName,
      sanitizedName,
      kind: 'idml',
      mimeType: 'application/vnd.adobe.indesign-idml-package',
      sizeBytes,
      sha256,
      uploadedAt,
      status: report.status,
      proofKind: 'approximate-structural-idml',
      statusMessage:
        report.findings.length > 0
          ? `IDML ayrıştırıldı (${report.findings.length} bulgu/uyarı mevcut).`
          : 'IDML yapısal olarak eksiksiz ayrıştırıldı.',
      isSampleData,
    };
    const artifact = await host.publishAndPersistAcceptedSource({
      projectId,
      record,
      input: { sourceFilePath },
      extras: { idmlReport: report },
      targetArtifactStore,
    });
    const designDnaExtraction = host.runAutoDesignDnaExtraction(projectId, isSampleData, report);
    return { file: record, idmlReport: report, artifact, designDnaExtraction };
  }

  if (lower.endsWith('.docx')) {
    const buffer = readPrivateSourceFileSync(sourceFilePath);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const sizeBytes = buffer.byteLength;
    const articleId = `art-${crypto.randomUUID().slice(0, 8)}`;
    let article: StructuredArticle;
    try {
      article = await parseDocxBuffer(buffer, {
        articleId,
        sourceFileId: fileId,
        fileName: sanitizedName,
        isSampleData,
      });
    } catch (err) {
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'docx',
        mimeType: 'application/octet-stream',
        sizeBytes,
        sha256,
        uploadedAt,
        status: 'rejected',
        proofKind: 'none',
        statusMessage: (err as Error).message,
        isSampleData,
      };
      host.persistMetadataOnlyFile(record);
      throw err;
    }
    const record: UploadedFileRecord = {
      fileId,
      projectId,
      originalName,
      sanitizedName,
      kind: 'docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes,
      sha256,
      uploadedAt,
      status: article.lossAccounting.unsupportedBlocks > 0 ? 'partially-parsed' : 'parsed',
      proofKind: 'none',
      statusMessage: `${article.segments.length} kaynak blok ve ${article.lossAccounting.totalWordsExtracted} kelime çıkarıldı.`,
      isSampleData,
    };
    const artifact = await host.publishAndPersistAcceptedSource({
      projectId,
      record,
      input: { sourceFilePath },
      extras: { article },
      targetArtifactStore,
    });
    return { file: record, article, artifact };
  }

  const { sha256, sizeBytes } = hashPrivateSourceFileSync(sourceFilePath);
  if (lower.endsWith('.pdf')) {
    const record: UploadedFileRecord = {
      fileId,
      projectId,
      originalName,
      sanitizedName,
      kind: 'pdf',
      mimeType: 'application/pdf',
      sizeBytes,
      sha256,
      uploadedAt,
      status: 'parsed',
      proofKind: 'source-proof-pdf',
      statusMessage: 'Kullanıcı tarafından sağlanan kaynak PDF provası (Source Proof).',
      isSampleData,
    };
    const artifact = await host.publishAndPersistAcceptedSource({
      projectId,
      record,
      input: { sourceFilePath },
      targetArtifactStore,
    });
    return { file: record, artifact };
  }

  if (lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    const mimeType = lower.endsWith('.png') ? 'image/png' : 'image/jpeg';
    const record: UploadedFileRecord = {
      fileId,
      projectId,
      originalName,
      sanitizedName,
      kind: 'image',
      mimeType,
      sizeBytes,
      sha256,
      uploadedAt,
      status: 'parsed',
      proofKind: 'none',
      statusMessage: 'Görsel varlığı kaynak bütünlüğü korunarak kaydedildi.',
      isSampleData,
    };
    const artifact = await host.publishAndPersistAcceptedSource({
      projectId,
      record,
      input: { sourceFilePath },
      targetArtifactStore,
    });
    return { file: record, artifact };
  }

  throw new Error(
    `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg.`,
  );
}

export async function ingestBufferImpl(
  host: SqliteIngestionHost,
  projectId: string,
  originalName: string,
  buffer: Buffer,
  isSampleData: boolean,
): Promise<IngestSourceResult> {
  host.assertWritable();
  const stmts = host.requireStatements();
  if (!stmts.getProject.get(projectId)) {
    throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
  }

  const sanitizedName = host.sanitizeFilename(originalName);
  const lower = sanitizedName.toLowerCase();
  if (!/\.(idml|zip|docx|pdf|png|jpe?g|indt|indd)$/.test(lower)) {
    throw new Error(
      `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg, .indd.`,
    );
  }
  if (lower.endsWith('.pdf') && (buffer.length < 5 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-')) {
    throw new Error('GECERSIZ_PDF_BASLIGI: Dosya uzantısı .pdf olmasına rağmen %PDF- imzası taşımıyor.');
  }
  if (lower.endsWith('.png') && (buffer.length < PNG_MAGIC.length || !buffer.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC))) {
    throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .png olmasına rağmen geçerli PNG imzası taşımıyor.');
  }
  if ((lower.endsWith('.jpg') || lower.endsWith('.jpeg')) && (buffer.length < JPEG_MAGIC.length || !buffer.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC))) {
    throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .jpg/.jpeg olmasına rağmen geçerli JPEG imzası taşımıyor.');
  }

  const immutableBytes = Buffer.from(buffer);
  const sha256 = crypto.createHash('sha256').update(immutableBytes).digest('hex');
  const sizeBytes = immutableBytes.byteLength;
  const fileId = `file-${crypto.randomUUID().slice(0, 8)}`;
  const uploadedAt = new Date().toISOString();

  if (lower.endsWith('.indd') || lower.endsWith('.indt')) {
    const record: UploadedFileRecord = {
      fileId,
      projectId,
      originalName,
      sanitizedName,
      kind: 'unsupported',
      mimeType: 'application/x-indesign',
      sizeBytes,
      sha256,
      uploadedAt,
      status: 'unsupported',
      proofKind: 'none',
      statusMessage:
        'Doğrudan .indd/.indt ikili (binary) dosyaları tarayıcıda ayrıştırılamaz. Lütfen InDesign üzerinden .idml olarak dışa aktarın veya Faz D yerel InDesign UXP adaptörünü bekleyin.',
      isSampleData,
    };
    host.persistMetadataOnlyFile(record);
    return { file: record };
  }

  if (lower.endsWith('.idml') || lower.endsWith('.zip')) {
    let report: IdmlInspectionReport;
    try {
      report = await inspectIdmlBuffer(immutableBytes, {
        fileId,
        fileName: sanitizedName,
        isSampleData,
      });
    } catch (err) {
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'idml',
        mimeType: 'application/octet-stream',
        sizeBytes,
        sha256,
        uploadedAt,
        status: 'rejected',
        proofKind: 'none',
        statusMessage: (err as Error).message,
        isSampleData,
      };
      host.persistMetadataOnlyFile(record);
      throw err;
    }
    const record: UploadedFileRecord = {
      fileId,
      projectId,
      originalName,
      sanitizedName,
      kind: 'idml',
      mimeType: 'application/vnd.adobe.indesign-idml-package',
      sizeBytes,
      sha256,
      uploadedAt,
      status: report.status,
      proofKind: 'approximate-structural-idml',
      statusMessage:
        report.findings.length > 0
          ? `IDML ayrıştırıldı (${report.findings.length} bulgu/uyarı mevcut).`
          : 'IDML yapısal olarak eksiksiz ayrıştırıldı.',
      isSampleData,
    };
    await host.publishAndPersistAcceptedSource({
      projectId,
      record,
      input: { bytes: immutableBytes },
      extras: { idmlReport: report },
    });
    const designDnaExtraction = host.runAutoDesignDnaExtraction(projectId, isSampleData, report);
    return { file: record, idmlReport: report, designDnaExtraction };
  }

  if (lower.endsWith('.docx')) {
    const articleId = `art-${crypto.randomUUID().slice(0, 8)}`;
    let article: StructuredArticle;
    try {
      article = await parseDocxBuffer(immutableBytes, {
        articleId,
        sourceFileId: fileId,
        fileName: sanitizedName,
        isSampleData,
      });
    } catch (err) {
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'docx',
        mimeType: 'application/octet-stream',
        sizeBytes,
        sha256,
        uploadedAt,
        status: 'rejected',
        proofKind: 'none',
        statusMessage: (err as Error).message,
        isSampleData,
      };
      host.persistMetadataOnlyFile(record);
      throw err;
    }
    const record: UploadedFileRecord = {
      fileId,
      projectId,
      originalName,
      sanitizedName,
      kind: 'docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      sizeBytes,
      sha256,
      uploadedAt,
      status: article.lossAccounting.unsupportedBlocks > 0 ? 'partially-parsed' : 'parsed',
      proofKind: 'none',
      statusMessage: `${article.segments.length} kaynak blok ve ${article.lossAccounting.totalWordsExtracted} kelime çıkarıldı.`,
      isSampleData,
    };
    await host.publishAndPersistAcceptedSource({
      projectId,
      record,
      input: { bytes: immutableBytes },
      extras: { article },
    });
    return { file: record, article };
  }

  if (lower.endsWith('.pdf')) {
    const record: UploadedFileRecord = {
      fileId,
      projectId,
      originalName,
      sanitizedName,
      kind: 'pdf',
      mimeType: 'application/pdf',
      sizeBytes,
      sha256,
      uploadedAt,
      status: 'parsed',
      proofKind: 'source-proof-pdf',
      statusMessage: 'Kullanıcı tarafından sağlanan kaynak PDF provası (Source Proof).',
      isSampleData,
    };
    await host.publishAndPersistAcceptedSource({
      projectId,
      record,
      input: { bytes: immutableBytes },
    });
    return { file: record };
  }

  if (lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    const mimeType = lower.endsWith('.png') ? 'image/png' : 'image/jpeg';
    const record: UploadedFileRecord = {
      fileId,
      projectId,
      originalName,
      sanitizedName,
      kind: 'image',
      mimeType,
      sizeBytes,
      sha256,
      uploadedAt,
      status: 'parsed',
      proofKind: 'none',
      statusMessage: 'Görsel varlığı kaynak bütünlüğü korunarak kaydedildi.',
      isSampleData,
    };
    await host.publishAndPersistAcceptedSource({
      projectId,
      record,
      input: { bytes: immutableBytes },
    });
    return { file: record };
  }

  throw new Error(
    `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg.`,
  );
}
