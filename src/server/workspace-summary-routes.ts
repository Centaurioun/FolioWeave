import type express from 'express';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { ProjectRepository } from './repository.ts';
import {
  PaginationError,
  SNAPSHOT_MAX_RESPONSE_BYTES,
  negotiateAcceptEncoding,
} from './pagination.ts';

const gzipAsync = promisify(gzip);

export function registerWorkspaceSummaryRoutes(params: {
  app: express.Express;
  repository: ProjectRepository;
  snapshotMaxResponseBytes?: number;
}): void {
  const { app, repository, snapshotMaxResponseBytes } = params;

  const effectiveSnapshotMaxBytes =
    typeof snapshotMaxResponseBytes === 'number' &&
    Number.isInteger(snapshotMaxResponseBytes) &&
    snapshotMaxResponseBytes > 0
      ? Math.min(snapshotMaxResponseBytes, SNAPSHOT_MAX_RESPONSE_BYTES)
      : SNAPSHOT_MAX_RESPONSE_BYTES;

  const extractPaginationQuery = (req: express.Request) => ({
    cursor: typeof req.query.cursor === 'string' ? req.query.cursor : undefined,
    limit: typeof req.query.limit === 'string' ? req.query.limit : undefined,
    maxBytes: typeof req.query.maxBytes === 'string' ? req.query.maxBytes : undefined,
  });

  const handlePaginationError = (res: express.Response, err: unknown) => {
    if (err instanceof PaginationError) {
      return res.status(err.statusCode).json({
        error: err.code,
        message: err.message,
        ...(err.details ?? {}),
      });
    }
    throw err;
  };

  const sendJsonWithOptionalGzip = async (
    req: express.Request,
    res: express.Response,
    payload: unknown,
    preSerialized = false
  ) => {
    res.setHeader('Vary', 'Accept-Encoding');
    const negotiated = negotiateAcceptEncoding(req.header('accept-encoding'));
    if (negotiated.notAcceptable) {
      return res.status(406).json({
        error: 'NOT_ACCEPTABLE_ENCODING',
        message: 'Desteklenen içerik kodlamaları yalnızca gzip ve identity değerleridir.',
      });
    }
    const json = preSerialized ? (payload as string) : JSON.stringify(payload);
    if (negotiated.encoding === 'gzip') {
      const compressed = await gzipAsync(Buffer.from(json, 'utf8'));
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', String(compressed.byteLength));
      return res.status(200).end(compressed);
    }
    return res.type('application/json; charset=utf-8').status(200).send(json);
  };

  // 4. GET /api/projects/:projectId (full snapshot — preserved for backward compatibility with aggregate response cap)
  app.get('/api/projects/:projectId', async (req, res) => {
    try {
      const bounded = repository.getWorkspaceSnapshotBounded(
        req.params.projectId,
        effectiveSnapshotMaxBytes
      );
      if (!bounded) {
        return res.status(404).json({ error: 'Proje bulunamadı.' });
      }
      return await sendJsonWithOptionalGzip(req, res, bounded.json, true);
    } catch (err) {
      return handlePaginationError(res, err);
    }
  });

  // 4a. GET /api/projects/:projectId/summary (paginated workspace summary with revision-bound cursor and optional async gzip)
  app.get('/api/projects/:projectId/summary', async (req, res) => {
    try {
      const summary = repository.getWorkspaceSummaryPage(
        req.params.projectId,
        extractPaginationQuery(req)
      );
      if (!summary) {
        return res.status(404).json({ error: 'Proje bulunamadı.' });
      }
      return await sendJsonWithOptionalGzip(req, res, summary);
    } catch (err) {
      return handlePaginationError(res, err);
    }
  });

  // 4b. GET /api/projects/:projectId/articles/:articleId (paginated on-demand full article detail)
  app.get('/api/projects/:projectId/articles/:articleId', async (req, res) => {
    try {
      const article = repository.getProjectArticlePage(
        req.params.projectId,
        req.params.articleId,
        extractPaginationQuery(req)
      );
      if (!article) {
        return res.status(404).json({ error: 'Makale bulunamadı.' });
      }
      return await sendJsonWithOptionalGzip(req, res, article);
    } catch (err) {
      return handlePaginationError(res, err);
    }
  });

  // 4c. GET /api/projects/:projectId/idml-reports/:fileId (paginated on-demand full IDML inspection report)
  app.get('/api/projects/:projectId/idml-reports/:fileId', async (req, res) => {
    try {
      const report = repository.getProjectIdmlReportPage(
        req.params.projectId,
        req.params.fileId,
        extractPaginationQuery(req)
      );
      if (!report) {
        return res.status(404).json({ error: 'IDML inceleme raporu bulunamadı.' });
      }
      return await sendJsonWithOptionalGzip(req, res, report);
    } catch (err) {
      return handlePaginationError(res, err);
    }
  });
}
