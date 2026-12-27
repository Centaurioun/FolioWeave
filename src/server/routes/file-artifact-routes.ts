import crypto from 'node:crypto';
import type express from 'express';
import {
  buildNonIdmlZipBuffer,
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../../../packages/fixtures/src/index.ts';
import { sanitizeFilename } from '../repository.ts';
import { isProjectWriterAuthorityError } from '../writer-authority.ts';
import type { ServerRuntimeContext } from '../services/server-context.ts';

function expectedSourceMimeType(kind: string): string | undefined {
  switch (kind) {
    case 'pdf': return 'application/pdf';
    case 'image': return undefined;
    case 'docx': return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'idml': return 'application/vnd.adobe.indesign-idml-package';
    default: return undefined;
  }
}

export function registerFileArtifactRoutes(app: express.Express, ctx: ServerRuntimeContext): void {
  const { assertWritable, repository, artifactStore, upload, isStandardLoopbackApiRequest, isSupportedDownloadRequest } = ctx;

  const persistCommittedSourceArtifact = async (
    projectId: string,
    file: NonNullable<ReturnType<typeof repository.getFile>>,
    bytes: Buffer
  ): Promise<{
    artifact: Awaited<ReturnType<typeof artifactStore.putSource>> | null;
    artifactStorage:
      | { status: 'stored'; artifactId: string; alreadyPresent?: boolean }
      | { status: 'failed'; retryable: boolean; error: string };
  }> => {
    try {
      const existing = (await artifactStore.list()).find(
        (item) =>
          item.kind === 'source' &&
          item.projectId === projectId &&
          item.sha256 === file.sha256 &&
          item.sizeBytes === file.sizeBytes
      );
      if (existing) {
        return {
          artifact: existing,
          artifactStorage: {
            status: 'stored',
            artifactId: existing.artifactId,
            alreadyPresent: true,
          },
        };
      }
      assertWritable();
      const artifact = await artifactStore.putSource({ projectId, bytes });
      if (artifact.sha256 !== file.sha256 || artifact.sizeBytes !== file.sizeBytes) {
        throw new Error('PERSISTED_SOURCE_INTEGRITY_MISMATCH');
      }
      return {
        artifact,
        artifactStorage: {
          status: 'stored',
          artifactId: artifact.artifactId,
          alreadyPresent: false,
        },
      };
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      const message = (err as Error).message;
      return {
        artifact: null,
        artifactStorage: {
          status: 'failed',
          retryable: !/poisoned/i.test(message),
          error: message,
        },
      };
    }
  };

  // 5. POST /api/projects/:projectId/files (Multipart upload)
  app.post('/api/projects/:projectId/files', upload.single('file'), async (req, res) => {
    try {
      const { projectId } = req.params;
      if (!req.file) {
        return res.status(400).json({ error: 'Yüklenecek dosya (file) bulunamadı.' });
      }
      const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
      const result = await repository.ingestBuffer(
        projectId,
        originalName,
        req.file.buffer,
        false,
      );
      const { artifact, artifactStorage } = await persistCommittedSourceArtifact(
        projectId,
        result.file,
        req.file.buffer
      );
      return res.status(201).json({ ...result, artifact, artifactStorage });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      return res.status(422).json({
        error: (err as Error).message,
      });
    }
  });

  // 5b. POST /api/projects/:projectId/files/:fileId/artifact-sync (Idempotent recovery for post-commit artifact-store failures)
  app.post('/api/projects/:projectId/files/:fileId/artifact-sync', async (req, res) => {
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'ARTIFACT_SYNC_LOCAL_ORIGIN_REQUIRED' });
    }
    res.setHeader('Cache-Control', 'no-store');
    const { projectId, fileId } = req.params;
    const file = repository.getFile(fileId);
    if (!file || file.projectId !== projectId) {
      return res.status(404).json({ error: 'DOSYA_BULUNAMADI: İstenen dosya bu projede bulunamadı.' });
    }
    if (file.status === 'rejected' || file.status === 'unsupported') {
      return res.status(422).json({
        error: 'DOSYA_KABUL_EDILMEDI: Reddedilen veya desteklenmeyen dosya için artifakt senkronizasyonu yapılamaz.',
      });
    }
    const bytes = repository.getFileBuffer(fileId);
    if (!bytes) {
      return res.status(404).json({ error: 'KAYNAK_BAYT_BULUNAMADI: Dosyanın kalıcı baytları bulunamadı.' });
    }
    const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    if (actualSha256 !== file.sha256 || bytes.byteLength !== file.sizeBytes) {
      return res.status(422).json({ error: 'PERSISTED_SOURCE_INTEGRITY_MISMATCH' });
    }
    assertWritable();
    const { artifact, artifactStorage } = await persistCommittedSourceArtifact(projectId, file, bytes);
    if (artifactStorage.status === 'failed' || !artifact) {
      return res.status(503).json({
        file,
        artifact: null,
        artifactStorage,
        error: artifactStorage.status === 'failed' ? artifactStorage.error : 'ARTIFACT_SYNC_FAILED',
      });
    }
    return res.status(200).json({ file, artifact, artifactStorage });
  });

  // 6. POST /api/projects/:projectId/fixtures (Generate & ingest a synthetic redistributable fixture)
  app.post('/api/projects/:projectId/fixtures', async (req, res) => {
    try {
      const { projectId } = req.params;
      const { fixtureKey } = req.body ?? {};
      let buffer: Buffer;
      let fileName: string;

      switch (fixtureKey) {
        case 'minimal-valid.idml':
          buffer = await buildSyntheticIdmlBuffer('minimal-valid');
          fileName = 'minimal-valid.idml';
          break;
        case 'two-stories.idml':
          buffer = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
          fileName = 'two-stories.idml';
          break;
        case 'threaded-story.idml':
          buffer = await buildSyntheticIdmlBuffer('threaded-story');
          fileName = 'threaded-story.idml';
          break;
        case 'broken-ref.idml':
          buffer = await buildSyntheticIdmlBuffer('broken-ref');
          fileName = 'broken-ref.idml';
          break;
        case 'xxe-attack.idml':
          buffer = await buildSyntheticIdmlBuffer('xxe-attack');
          fileName = 'xxe-attack.idml';
          break;
        case 'nested-groups-and-master.idml':
          buffer = await buildSyntheticIdmlBuffer('nested-groups-and-master');
          fileName = 'nested-groups-and-master.idml';
          break;
        case 'thread-anomalies.idml':
          buffer = await buildSyntheticIdmlBuffer('thread-anomalies');
          fileName = 'thread-anomalies.idml';
          break;
        case 'non-idml.zip':
          buffer = await buildNonIdmlZipBuffer();
          fileName = 'non-idml.zip';
          break;
        case 'simple-article.docx':
          buffer = await buildSyntheticDocxBuffer('simple-article');
          fileName = 'simple-article.docx';
          break;
        case 'plain-article.docx':
          buffer = await buildSyntheticDocxBuffer('plain-article');
          fileName = 'plain-article.docx';
          break;
        case 'complex-article.docx':
          buffer = await buildSyntheticDocxBuffer('complex-article');
          fileName = 'complex-article.docx';
          break;
        case 'revisions-and-formatting.docx':
          buffer = await buildSyntheticDocxBuffer('revisions-and-formatting');
          fileName = 'revisions-and-formatting.docx';
          break;
        case 'sample-source-proof.pdf':
          buffer = buildSampleSourceProofPdfBuffer();
          fileName = 'sample-source-proof.pdf';
          break;
        default:
          return res.status(400).json({ error: `Bilinmeyen sentetik test fikstürü: ${fixtureKey}` });
      }

      const result = await repository.ingestBuffer(
        projectId,
        fileName,
        buffer,
        true, // marked as synthetic sample/test fixture
      );
      const { artifact, artifactStorage } = await persistCommittedSourceArtifact(
        projectId,
        result.file,
        buffer
      );
      return res.status(201).json({ ...result, artifact, artifactStorage });
    } catch (err) {
      if (isProjectWriterAuthorityError(err)) throw err;
      return res.status(422).json({
        error: (err as Error).message,
      });
    }
  });

  // 7. GET /api/files/:fileId/inspection
  app.get('/api/files/:fileId/inspection', (req, res) => {
    const report = repository.getIdmlReport(req.params.fileId);
    if (!report) {
      return res.status(404).json({ error: 'Bu dosya için IDML yapısal denetim raporu bulunamadı.' });
    }
    return res.json(report);
  });

  // 8. GET /api/files/:fileId/articles
  app.get('/api/files/:fileId/articles', (req, res) => {
    const article = repository.getArticleByFileId(req.params.fileId);
    if (!article) {
      return res.status(404).json({ error: 'Bu dosya için ayrıştırılmış DOCX makalesi bulunamadı.' });
    }
    return res.json(article);
  });

  // 9. GET /api/files/:fileId/download
  app.get('/api/files/:fileId/download', (req, res) => {
    if (!isSupportedDownloadRequest(req)) {
      return res.status(403).json({ error: 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED' });
    }
    const file = repository.getFile(req.params.fileId);
    if (!file) {
      return res.status(404).json({ error: 'Dosya bulunamadı.' });
    }
    if (file.status === 'rejected') {
      return res.status(403).json({ error: 'Reddedilen dosyalar indirilemez.' });
    }
    const buf = repository.getFileBuffer(req.params.fileId);
    if (!buf) {
      return res.status(404).json({ error: 'Dosya bulunamadı.' });
    }
    const pdfSignature = Buffer.from('%PDF-', 'ascii');
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const imageMimeMatches = file.kind === 'image' && (file.mimeType === 'image/png' || file.mimeType === 'image/jpeg');
    const fileMimeMatchesKind = file.kind === 'image'
      ? imageMimeMatches
      : expectedSourceMimeType(file.kind) === file.mimeType;
    const contentSignatureMatches = file.kind === 'pdf'
      ? buf.subarray(0, pdfSignature.length).equals(pdfSignature)
      : file.kind === 'image' && (
          (file.mimeType === 'image/png' && buf.subarray(0, pngSignature.length).equals(pngSignature)) ||
          (file.mimeType === 'image/jpeg' && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9)
        );
    const supportedStatus = file.status === 'parsed' || file.status === 'partially-parsed';
    const trustedAttachmentMetadata = supportedStatus && fileMimeMatchesKind &&
      (file.kind !== 'pdf' && file.kind !== 'image' || contentSignatureMatches);
    const allowInline =
      req.query.inline === '1' &&
      file.status === 'parsed' &&
      (file.kind === 'pdf' || file.kind === 'image') &&
      fileMimeMatchesKind && contentSignatureMatches;
    const safeFilename = sanitizeFilename(file.sanitizedName);
    const DOWNLOAD_CSP_HEADER = "default-src 'none'; sandbox";
    res.setHeader('Content-Type', trustedAttachmentMetadata ? file.mimeType : 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', DOWNLOAD_CSP_HEADER);
    res.setHeader('X-Source-SHA256', file.sha256);
    res.setHeader(
      'Content-Disposition',
      `${allowInline ? 'inline' : 'attachment'}; filename="${safeFilename}"`,
    );
    return res.send(buf);
  });

  app.get('/api/artifacts/:artifactId/download', async (req, res) => {
    try {
      const metadata = await artifactStore.get(req.params.artifactId);
      if (!metadata) return res.status(404).json({ error: 'Üretim çıktısı bulunamadı.' });
      const bytes = await artifactStore.read(metadata.artifactId);
      const isZip = bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50;
      const firstNameLength = isZip && bytes.length >= 30 ? bytes.readUInt16LE(26) : 0;
      const firstExtraLength = isZip && bytes.length >= 30 ? bytes.readUInt16LE(28) : 0;
      const firstEntryName = firstNameLength ? bytes.toString('utf8', 30, 30 + firstNameLength) : '';
      const firstEntryStart = 30 + firstNameLength + firstExtraLength;
      const firstEntrySize = isZip && bytes.length >= 22 ? bytes.readUInt32LE(18) : 0;
      const isIdml = isZip && firstEntryName === 'mimetype' && bytes.readUInt16LE(8) === 0 &&
        bytes.subarray(firstEntryStart, firstEntryStart + firstEntrySize).toString('utf8') === 'application/vnd.adobe.indesign-idml-package';
      const isJson = !isZip && /^[\s\uFEFF]*[\[{]/.test(bytes.subarray(0, 128).toString('utf8'));
      const extension = isIdml ? 'idml' : isZip ? 'zip' : isJson ? 'json' : 'bin';
      res.setHeader(
        'Content-Type',
        isIdml ? 'application/vnd.adobe.indesign-idml-package' : isZip ? 'application/zip' : isJson ? 'application/json; charset=utf-8' : 'application/octet-stream',
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('X-Artifact-SHA256', metadata.sha256);
      res.setHeader('X-Validation-Status', metadata.validationStatus);
      const fileName = metadata.kind === 'report' ? `folio-${metadata.artifactId}-qc.${extension}` : `folio-${metadata.artifactId}.${extension}`;
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      return res.send(bytes);
    } catch {
      return res.status(409).json({ error: 'Üretim çıktısı bütünlük denetiminden geçmedi.' });
    }
  });
}
