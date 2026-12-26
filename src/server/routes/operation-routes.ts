import type express from 'express';
import { strictJsonPreflightMiddleware } from '../strict-json-preflight.ts';
import type { OperationAdmissionService } from '../services/operation-admission-service.ts';
import {
  getCookie,
  type ServerRuntimeContext,
} from '../services/server-context.ts';

export function registerOperationRoutes(
  app: express.Express,
  ctx: ServerRuntimeContext,
  operationAdmission: OperationAdmissionService,
): void {
  const { localPairing, isSameOriginLoopbackBrowserRequest } = ctx;

  app.post('/api/operations/approvals', strictJsonPreflightMiddleware, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_APPROVAL_ORIGIN_REQUIRED', nativeMutationEnabled: false });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED', nativeMutationEnabled: false });
    const rawBodyText = (req as express.Request & { rawBodyText?: string }).rawBodyText;
    const outcome = await operationAdmission.createApproval(req.body, rawBodyText, identity.actorId);
    return res.status(outcome.statusCode).json(outcome.body);
  });

  app.post('/api/operations/approvals/:approvalId/revoke', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_APPROVAL_ORIGIN_REQUIRED' });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    if (!identity) return res.status(401).json({ error: 'LOCAL_PAIRING_REQUIRED' });
    const outcome = await operationAdmission.revokeApproval(req.params.approvalId, identity.actorId);
    return res.status(outcome.statusCode).json(outcome.body);
  });

  // Semantic preflight and approval verification are read-only; no route in G0-POLICY performs native writes.
  app.post('/api/operations/validate', async (req, res) => {
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    const outcome = await operationAdmission.validateOperation((req.body ?? {}) as Record<string, unknown>, identity);
    return res.status(outcome.statusCode).json(outcome.body);
  });

  // Atomic single-use approval consumption + durable queued job admission (Option B).
  // Preserves nativeMutationEnabled: false and never dispatches to live InDesign.
  app.post('/api/operations/admit', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const disabled = { nativeMutationEnabled: false, nativeCommandDispatches: 0 as const };
    if (!isSameOriginLoopbackBrowserRequest(req)) {
      return res.status(403).json({ error: 'LOCAL_ADMISSION_ORIGIN_REQUIRED', ...disabled });
    }
    const identity = localPairing.authenticate(getCookie(req, 'folio_local_session'));
    const rawBodyJson = (req as express.Request & { rawBodyText?: string }).rawBodyText;
    const outcome = await operationAdmission.admitOperation(req.body, rawBodyJson, identity);
    return res.status(outcome.statusCode).json(outcome.body);
  });
}
