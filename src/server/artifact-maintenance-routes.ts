import path from 'node:path';
import type express from 'express';
import { z } from 'zod';
import type { LocalArtifactStore } from './artifact-store.ts';
import { isProjectWriterAuthorityError } from './writer-authority.ts';

const EmptyMaintenanceBodySchema = z.object({}).strict();

export interface ArtifactMaintenanceRouteDeps {
  dataRoot: string;
  artifactStore: LocalArtifactStore;
  assertWritable: () => void;
  isStandardLoopbackApiRequest: (req: express.Request) => boolean;
  isSameOriginLoopbackBrowserRequest: (req: express.Request) => boolean;
}

function hasValidEmptyMaintenanceBody(req: express.Request): boolean {
  if (req.body === undefined) {
    const rawContentLength = req.headers['content-length'];
    if (typeof rawContentLength === 'string') {
      const parsedLength = Number(rawContentLength);
      if (!Number.isFinite(parsedLength) || parsedLength > 0) return false;
    }
    if (req.headers['transfer-encoding'] !== undefined) return false;
    return true;
  }
  return EmptyMaintenanceBodySchema.safeParse(req.body).success;
}

/**
 * Registers loopback-authenticated, writer-fenced artifact maintenance routes:
 * - `GET /api/maintenance/artifacts/audit`
 * - `POST /api/maintenance/artifacts/quarantine-orphans`
 * - `POST /api/maintenance/artifacts/cleanup-derivatives`
 *
 * The quarantine root is derived exclusively inside the server-configured `dataRoot`;
 * no user-supplied filesystem paths are ever accepted in HTTP request bodies.
 */
export function registerArtifactMaintenanceRoutes(
  app: express.Express,
  deps: ArtifactMaintenanceRouteDeps,
): void {
  const {
    dataRoot,
    artifactStore,
    assertWritable,
    isStandardLoopbackApiRequest,
    isSameOriginLoopbackBrowserRequest,
  } = deps;
  const quarantineRoot = path.join(path.resolve(dataRoot), 'artifact-quarantine');

  app.get('/api/maintenance/artifacts/audit', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isStandardLoopbackApiRequest(req)) {
      return res.status(403).json({ error: 'SAME_ORIGIN_LOOPBACK_REQUEST_REQUIRED' });
    }
    try {
      const report = await artifactStore.audit();
      return res.status(200).json(report);
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(500).json({ error: 'ARTIFACT_MAINTENANCE_AUDIT_FAILED' });
    }
  });

  app.post('/api/maintenance/artifacts/quarantine-orphans', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'MAINTENANCE_SAME_ORIGIN_REQUIRED' });
    }
    if (!hasValidEmptyMaintenanceBody(req)) {
      return res.status(400).json({ error: 'MAINTENANCE_INVALID_REQUEST_BODY' });
    }
    try {
      assertWritable();
      const result = await artifactStore.quarantineOrphans(quarantineRoot);
      return res.status(200).json({
        quarantineBatchId: result.quarantineDir ? path.basename(result.quarantineDir) : null,
        quarantinedArtifactIds: result.quarantinedArtifactIds,
        entries: result.entries,
        skippedUnsafeIds: result.skippedUnsafeIds,
      });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(500).json({ error: 'ARTIFACT_MAINTENANCE_QUARANTINE_FAILED' });
    }
  });

  app.post('/api/maintenance/artifacts/cleanup-derivatives', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'MAINTENANCE_SAME_ORIGIN_REQUIRED' });
    }
    if (!hasValidEmptyMaintenanceBody(req)) {
      return res.status(400).json({ error: 'MAINTENANCE_INVALID_REQUEST_BODY' });
    }
    try {
      assertWritable();
      const removedArtifactIds = await artifactStore.cleanupEligibleDerivatives();
      return res.status(200).json({ removedArtifactIds });
    } catch (error) {
      if (isProjectWriterAuthorityError(error)) throw error;
      return res.status(500).json({ error: 'ARTIFACT_MAINTENANCE_CLEANUP_FAILED' });
    }
  });
}
