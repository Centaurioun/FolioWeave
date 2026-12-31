import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import {
  type IdmlInspectionReport,
  type StructuredArticle,
  type UploadedFileRecord,
} from '../../packages/contracts/src/index.ts';
import { inspectIdmlBuffer } from '../../packages/idml-core/src/index.ts';
import { parseDocxBuffer } from '../../packages/docx-core/src/index.ts';
import { type AutoDesignDnaExtractionStatus } from './design-dna-state.ts';
import {
  hashPrivateUploadFile,
  readPrivateUploadFileBuffer,
  validateHeaderMagic,
} from './repository-blob-io.ts';
import { sanitizeFilename } from './r06/source-storage.ts';

export interface IncomingFileMetadata {
  fileId: string;
  projectId: string;
  originalName: string;
  sanitizedName: string;
  sizeBytes: number;
  sha256: string;
  uploadedAt: string;
  isSampleData: boolean;
}

export interface IngestSourceResult {
  file: UploadedFileRecord;
  idmlReport?: IdmlInspectionReport;
  article?: StructuredArticle;
  designDnaExtraction?: AutoDesignDnaExtractionStatus;
}

export interface WrittenBlobSummary {
  blobPath: string;
  byteLength: number;
  sha256: string;
}

export interface PreparedSourceIngestion {
  meta: IncomingFileMetadata;
  lower: string;
  loadParserBuffer: () => Promise<Buffer>;
  writeAcceptedBlob: () => Promise<WrittenBlobSummary>;
}

const SUPPORTED_UPLOAD_EXTENSION = /\.(idml|zip|docx|pdf|png|jpe?g|indt|indd)$/;
const HEADER_MAGIC_EXTENSION = /\.(pdf|png|jpe?g)$/;
const UNSUPPORTED_BINARY_EXTENSION = /\.(indd|indt)$/;
const PARSED_ARCHIVE_EXTENSION = /\.(idml|zip|docx)$/;

export async function probeUploadedSourceFile(
  originalName: string,
  sourceFilePath: string,
): Promise<{ sanitizedName: string; lower: string; sizeBytes: number }> {
  const sanitizedName = sanitizeFilename(originalName);
  const lower = sanitizedName.toLowerCase();
  if (!SUPPORTED_UPLOAD_EXTENSION.test(lower)) {
    throw new Error(
      `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg, .indd.`,
    );
  }
  const probeHandle = await open(sourceFilePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const st = await probeHandle.stat();
    const unsafeFile = !st.isFile() || st.nlink !== 1;
    if (unsafeFile || (st.mode & 0o077) !== 0) {
      throw new Error('Unsafe temporary upload source file');
    }
    if (HEADER_MAGIC_EXTENSION.test(lower)) {
      const header = Buffer.alloc(8);
      const { bytesRead } = await probeHandle.read(header, 0, header.length, 0);
      validateHeaderMagic(lower, header.subarray(0, bytesRead));
    }
    return { sanitizedName, lower, sizeBytes: st.size };
  } finally {
    await probeHandle.close();
  }
}

export async function prepareFileSourceIngestion(params: {
  projectId: string;
  originalName: string;
  sourceFilePath: string;
  isSampleData: boolean;
  persistFromBuffer: (fileId: string, buffer: Buffer) => Promise<WrittenBlobSummary>;
  persistFromFile: (fileId: string, sourceFilePath: string, expectedBytes: number) => Promise<WrittenBlobSummary>;
}): Promise<PreparedSourceIngestion> {
  const { sanitizedName, lower, sizeBytes } = await probeUploadedSourceFile(
    params.originalName,
    params.sourceFilePath,
  );
  const fileId = `file-${crypto.randomUUID().slice(0, 8)}`;
  const uploadedAt = new Date().toISOString();
  const baseMeta = {
    fileId,
    projectId: params.projectId,
    originalName: params.originalName,
    sanitizedName,
    uploadedAt,
    isSampleData: params.isSampleData,
  };

  if (UNSUPPORTED_BINARY_EXTENSION.test(lower)) {
    const hashed = await hashPrivateUploadFile(params.sourceFilePath);
    return {
      meta: { ...baseMeta, sizeBytes: hashed.sizeBytes, sha256: hashed.sha256 },
      lower,
      loadParserBuffer: async () => Buffer.alloc(0),
      writeAcceptedBlob: async () => {
        throw new Error('Unsupported binary files must not persist source blobs');
      },
    };
  }

  if (PARSED_ARCHIVE_EXTENSION.test(lower)) {
    const buffer = await readPrivateUploadFileBuffer(params.sourceFilePath);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    return {
      meta: { ...baseMeta, sizeBytes: buffer.byteLength, sha256 },
      lower,
      loadParserBuffer: async () => buffer,
      writeAcceptedBlob: () => params.persistFromBuffer(fileId, buffer),
    };
  }

  return {
    meta: { ...baseMeta, sizeBytes, sha256: '' },
    lower,
    loadParserBuffer: async () => readPrivateUploadFileBuffer(params.sourceFilePath),
    writeAcceptedBlob: () => params.persistFromFile(fileId, params.sourceFilePath, sizeBytes),
  };
}

export interface SourceIngestionCallbacks {
  commitMetadata: (mutate: () => void) => Promise<void>;
  commitAcceptedWithBlob: <T>(
    onBlobWritten: (written: { sha256: string; byteLength: number }) => T,
  ) => Promise<T>;
  setFile: (fileId: string, record: UploadedFileRecord) => void;
  setIdmlReport: (fileId: string, report: IdmlInspectionReport) => void;
  setArticle: (articleId: string, article: StructuredArticle) => void;
  maybeAutoExtractDesignDna: (
    projectId: string,
    isSampleData: boolean,
    report: IdmlInspectionReport,
  ) => Promise<AutoDesignDnaExtractionStatus>;
}

async function ingestUnsupportedBinarySource(
  meta: IncomingFileMetadata,
  callbacks: SourceIngestionCallbacks,
): Promise<IngestSourceResult> {
  const record: UploadedFileRecord = {
    ...meta,
    kind: 'unsupported',
    mimeType: 'application/x-indesign',
    status: 'unsupported',
    proofKind: 'none',
    statusMessage:
      'Doğrudan .indd/.indt ikili (binary) dosyaları tarayıcıda ayrıştırılamaz. Lütfen InDesign üzerinden .idml olarak dışa aktarın veya Faz D yerel InDesign UXP adaptörünü bekleyin.',
  };
  await callbacks.commitMetadata(() => {
    callbacks.setFile(meta.fileId, record);
  });
  return { file: record };
}

async function recordRejectedSource(
  meta: IncomingFileMetadata,
  kind: 'idml' | 'docx',
  err: unknown,
  callbacks: SourceIngestionCallbacks,
): Promise<never> {
  const record: UploadedFileRecord = {
    ...meta,
    kind,
    mimeType: 'application/octet-stream',
    status: 'rejected',
    proofKind: 'none',
    statusMessage: (err as Error).message,
  };
  await callbacks.commitMetadata(() => {
    callbacks.setFile(meta.fileId, record);
  });
  throw err;
}

async function ingestIdmlSource(
  input: PreparedSourceIngestion,
  callbacks: SourceIngestionCallbacks,
): Promise<IngestSourceResult> {
  const { meta } = input;
  let report: IdmlInspectionReport;
  try {
    const buffer = await input.loadParserBuffer();
    report = await inspectIdmlBuffer(buffer, {
      fileId: meta.fileId,
      fileName: meta.sanitizedName,
      isSampleData: meta.isSampleData,
    });
  } catch (err) {
    return recordRejectedSource(meta, 'idml', err, callbacks);
  }

  const record = await callbacks.commitAcceptedWithBlob((written) => {
    const nextRecord: UploadedFileRecord = {
      ...meta,
      sizeBytes: written.byteLength,
      sha256: written.sha256,
      kind: 'idml',
      mimeType: 'application/vnd.adobe.indesign-idml-package',
      status: report.status,
      proofKind: 'approximate-structural-idml',
      statusMessage:
        report.findings.length > 0
          ? `IDML ayrıştırıldı (${report.findings.length} bulgu/uyarı mevcut).`
          : 'IDML yapısal olarak eksiksiz ayrıştırıldı.',
    };
    callbacks.setFile(meta.fileId, nextRecord);
    callbacks.setIdmlReport(meta.fileId, report);
    return nextRecord;
  });
  const designDnaExtraction = await callbacks.maybeAutoExtractDesignDna(
    meta.projectId,
    meta.isSampleData,
    report,
  );
  return { file: record, idmlReport: report, designDnaExtraction };
}

async function ingestDocxSource(
  input: PreparedSourceIngestion,
  callbacks: SourceIngestionCallbacks,
): Promise<IngestSourceResult> {
  const { meta } = input;
  const articleId = `art-${crypto.randomUUID().slice(0, 8)}`;
  let article: StructuredArticle;
  try {
    const buffer = await input.loadParserBuffer();
    article = await parseDocxBuffer(buffer, {
      articleId,
      sourceFileId: meta.fileId,
      fileName: meta.sanitizedName,
      isSampleData: meta.isSampleData,
    });
  } catch (err) {
    return recordRejectedSource(meta, 'docx', err, callbacks);
  }

  const record = await callbacks.commitAcceptedWithBlob((written) => {
    const nextRecord: UploadedFileRecord = {
      ...meta,
      sizeBytes: written.byteLength,
      sha256: written.sha256,
      kind: 'docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      status: article.lossAccounting.unsupportedBlocks > 0 ? 'partially-parsed' : 'parsed',
      proofKind: 'none',
      statusMessage: `${article.segments.length} kaynak blok ve ${article.lossAccounting.totalWordsExtracted} kelime çıkarıldı.`,
    };
    callbacks.setFile(meta.fileId, nextRecord);
    callbacks.setArticle(articleId, article);
    return nextRecord;
  });
  return { file: record, article };
}

async function ingestPassthroughBinarySource(
  meta: IncomingFileMetadata,
  details: Pick<UploadedFileRecord, 'kind' | 'mimeType' | 'proofKind' | 'statusMessage'>,
  callbacks: SourceIngestionCallbacks,
): Promise<IngestSourceResult> {
  const record = await callbacks.commitAcceptedWithBlob((written) => {
    const nextRecord: UploadedFileRecord = {
      ...meta,
      sizeBytes: written.byteLength,
      sha256: written.sha256,
      ...details,
      status: 'parsed',
    };
    callbacks.setFile(meta.fileId, nextRecord);
    return nextRecord;
  });
  return { file: record };
}

export async function dispatchIngestedSource(
  input: PreparedSourceIngestion,
  callbacks: SourceIngestionCallbacks,
): Promise<IngestSourceResult> {
  const { meta, lower } = input;
  if (UNSUPPORTED_BINARY_EXTENSION.test(lower)) {
    return ingestUnsupportedBinarySource(meta, callbacks);
  }
  if (lower.endsWith('.idml') || lower.endsWith('.zip')) {
    return ingestIdmlSource(input, callbacks);
  }
  if (lower.endsWith('.docx')) {
    return ingestDocxSource(input, callbacks);
  }
  if (lower.endsWith('.pdf')) {
    return ingestPassthroughBinarySource(
      meta,
      {
        kind: 'pdf',
        mimeType: 'application/pdf',
        proofKind: 'source-proof-pdf',
        statusMessage: 'Kullanıcı tarafından sağlanan kaynak PDF provası (Source Proof).',
      },
      callbacks,
    );
  }
  if (/\.(png|jpe?g)$/.test(lower)) {
    return ingestPassthroughBinarySource(
      meta,
      {
        kind: 'image',
        mimeType: lower.endsWith('.png') ? 'image/png' : 'image/jpeg',
        proofKind: 'none',
        statusMessage: 'Görsel varlığı kaynak bütünlüğü korunarak kaydedildi.',
      },
      callbacks,
    );
  }
  throw new Error(
    `DESTEKLENMEYEN_DOSYA_TURU: "${meta.sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg.`,
  );
}
