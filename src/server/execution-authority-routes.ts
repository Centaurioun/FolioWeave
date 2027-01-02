import { ComposedIdmlVerificationError } from '../../packages/native-bridge/src/composed-idml-verification.ts';
import { PdfProofExportError } from '../../packages/native-bridge/src/pdf-proof-service.ts';
import { TargetResolutionError } from '../../packages/native-bridge/src/target-resolver.ts';
import { createHash } from 'node:crypto';
import { types as nodeTypes } from 'node:util';
import type { Express, Request, RequestHandler, Response } from 'express';
import { z } from 'zod';
import {
  assertNoDuplicateRawJsonKeys,
  CanonicalizationError,
  canonicalizeUtf8NfcJson,
} from '../../packages/contracts/src/index.js';
import type { ExecutionAuthorityReader, openExecutionAuthority } from './execution-authority-store.js';
import { strictJsonPreflightMiddleware } from './strict-json-preflight.js';
import { isProjectWriterAuthorityError } from './writer-authority.js';

type Authority = ReturnType<typeof openExecutionAuthority>;

export interface ExecutionAuthorityRouteDependencies {
  authenticate(req: Request): string | null | Promise<string | null>;
  resolveScope(input: unknown, actorId: string): Promise<unknown>;
  openAuthority(): Authority;
  openReader?: () => ExecutionAuthorityReader;
  execute(authority: Authority, input: { runId: string; actorId: string; admissionId: string }): Promise<unknown>;
  now?: () => number;
  runWriterOperation?: <T>(operation: () => Promise<T>) => Promise<T>;
  wrapRoute?: (handler: RequestHandler) => RequestHandler;
  assertWritable?: () => void;
}

type ReadOnlyAction = 'status' | 'recovery-binding';
type MutatingAction = Exclude<keyof typeof schemas, ReadOnlyAction>;
const READ_ONLY_ACTIONS = new Set<keyof typeof schemas>(['status', 'recovery-binding']);

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,199}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const schemas = {
  'create-run': z.strictObject({ scopeRequest: z.unknown() }).refine(v => Object.hasOwn(v, 'scopeRequest')),
  'issue-approval': z.strictObject({
    runId: id,
    expiresInSeconds: z.number().int().min(1).max(900),
    retirementDigest: digest.optional(),
  }),
  admit: z.strictObject({ runId: id, approvalId: id, idempotencyKey: id }),
  execute: z.strictObject({ runId: id, admissionId: id }),
  status: z.strictObject({ runId: id }),
  retire: z.strictObject({ runId: id, admissionId: id }),
  'revoke-approval': z.strictObject({ runId: id, approvalId: id }),
  'expire-approval': z.strictObject({ runId: id, approvalId: id }),
  'recover-reservation': z.strictObject({ runId: id, reservationId: id }),
  'pre-intent-recovery': z.strictObject({ runId: id, reservationId: id }),
  'recovery-binding': z.strictObject({ runId: id, reservationId: id }),
};

function sendFailure(res: Response, status: number, error: string) {
  res.status(status).json({ error });
}

/** Register authenticated routes. Scope resolution and execution are trusted server dependencies. */
export function registerExecutionAuthorityRoutes(app: Express, deps: ExecutionAuthorityRouteDependencies): void {
  const base = '/api/operations/execution-authority';
  const wrapRoute = deps.wrapRoute ?? ((handler: RequestHandler) => handler);
  const openReader: () => ExecutionAuthorityReader = deps.openReader ?? (() => deps.openAuthority());
  app.use(base, strictJsonPreflightMiddleware);

  function registerAction<TStore extends { close(): void }>(
    action: keyof typeof schemas,
    openStore: () => TStore,
    handle: (store: TStore, actorId: string, body: never) => unknown,
  ) {
    const isMutatingAction = !READ_ONLY_ACTIONS.has(action);
    app.post(`${base}/${action}`, wrapRoute(async (req, res) => {
      res.set('Cache-Control', 'no-store');
      const runHandler = async () => {
        const actorId = await deps.authenticate(req);
        if (!actorId || !id.safeParse(actorId).success) return sendFailure(res, 401, 'unauthorized');
        const rawBodyText = (req as Request & { rawBodyText?: string }).rawBodyText;
        if (rawBodyText !== undefined) {
          assertNoDuplicateRawJsonKeys(rawBodyText);
        }
        if (req.body !== undefined) {
          canonicalizeUtf8NfcJson(req.body, { isProxy: nodeTypes.isProxy });
        }
        const parsed = schemas[action].safeParse(req.body);
        if (!parsed.success) return sendFailure(res, 400, 'invalid_request');
        if (isMutatingAction) {
          deps.assertWritable?.();
        }
        const store = openStore();
        try {
          const result = await handle(store, actorId, parsed.data as never);
          if (!res.headersSent && !res.destroyed) res.json(result);
        } finally {
          store.close();
        }
      };
      try {
        if (isMutatingAction && deps.runWriterOperation) {
          await deps.runWriterOperation(runHandler);
        } else {
          await runHandler();
        }
      } catch (error) {
        if (res.headersSent || res.destroyed) return;
        if (isProjectWriterAuthorityError(error)) {
          return sendFailure(res, 503, error.message);
        }
        if (error instanceof Error && error.message === 'EXECUTION_AUTHORITY_NOT_INITIALIZED') {
          res.set('Cache-Control', 'no-store');
          return res.status(503).json({
            error: 'execution_authority_not_provisioned',
            action: 'Provision a private empty directory with tools/native-inspector/provision-execution-authority.ts while consumers are stopped.',
          });
        }
        if (error instanceof CanonicalizationError ||
            (error instanceof Error && error.message === 'EXECUTION_AUTHORITY_INVALID_SCOPE')) {
          return sendFailure(res, 409, 'EXECUTION_AUTHORITY_INVALID_SCOPE');
        }
        if (error instanceof Error && /^EXECUTION_AUTHORITY_[A-Z_]+$/.test(error.message)) {
          return sendFailure(res, 409, 'authority_refused');
        }
        if (action === 'execute') {
          if (error instanceof ComposedIdmlVerificationError) {
            if (error.message.includes('NATIVE_LINK_REVIEW_REQUIRED')) return sendFailure(res, 409, 'NATIVE_LINKS');
            return sendFailure(res, 409, error.code);
          }
          if (error instanceof PdfProofExportError) return sendFailure(res, 409,
            error.code === 'PDF_TEXT_COVERAGE_FAILED' ? 'PDF_TEXT_COVERAGE_FAILED' : 'NATIVE_PDF_FAILED');
          if (error instanceof TargetResolutionError) return sendFailure(res, 409, 'NATIVE_HOST_UNAVAILABLE');
          if (error instanceof Error && /^NATIVE_ISSUE_[A-Z_]+$/.test(error.message)) {
            return sendFailure(res, 409, 'NATIVE_ISSUE_CHANGED');
          }
        }
        return sendFailure(res, 500, 'authority_error');
      }
    }));
  }

  function route(action: MutatingAction, handle: (authority: Authority, actorId: string, body: never) => unknown) {
    registerAction(action, () => deps.openAuthority(), handle);
  }

  function readOnlyRoute(action: ReadOnlyAction, handle: (reader: ExecutionAuthorityReader, actorId: string, body: never) => unknown) {
    registerAction(action, openReader, handle);
  }

  route('create-run', async (authority, actorId, raw) => {
    const body = raw as z.infer<typeof schemas['create-run']>;
    const scope = await deps.resolveScope(body.scopeRequest, actorId);
    deps.assertWritable?.();
    return authority.createRun({ actorId, scope });
  });
  route('issue-approval', (authority, actorId, raw) => {
    const body = raw as z.infer<typeof schemas['issue-approval']>;
    const now = (deps.now ?? Date.now)();
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + body.expiresInSeconds * 1000)) {
      throw new Error('Invalid clock');
    }
    return authority.issueApproval({
      runId: body.runId, actorId, expiresAt: now + body.expiresInSeconds * 1000,
      ...(body.retirementDigest === undefined ? {} : { retirementDigest: body.retirementDigest }),
    });
  });
  route('admit', (authority, actorId, raw) => {
    const body = raw as z.infer<typeof schemas.admit>;
    const { scopeDigest } = authority.getRun(body.runId, actorId);
    const requestDigest = createHash('sha256')
      .update(JSON.stringify([body.runId, scopeDigest, body.approvalId, body.idempotencyKey]), 'utf8')
      .digest('hex');
    return authority.admit({ ...body, actorId, requestDigest });
  });
  route('execute', (authority, actorId, raw) => {
    const body = raw as z.infer<typeof schemas.execute>;
    return deps.execute(authority, { ...body, actorId });
  });
  readOnlyRoute('status', (reader, actorId, raw) => {
    const body = raw as z.infer<typeof schemas.status>;
    return reader.getRunStatus(body.runId, actorId);
  });
  route('retire', (authority, actorId, raw) => {
    const body = raw as z.infer<typeof schemas.retire>;
    return authority.retire({ ...body, actorId });
  });
  route('revoke-approval', (authority, actorId, raw) => {
    const body = raw as z.infer<typeof schemas['revoke-approval']>;
    return authority.revokeApproval({ ...body, actorId });
  });
  route('expire-approval', (authority, actorId, raw) => {
    const body = raw as z.infer<typeof schemas['expire-approval']>;
    return authority.expireApproval({ ...body, actorId });
  });
  readOnlyRoute('recovery-binding', (reader, actorId, raw) => {
    const body = raw as z.infer<typeof schemas['recovery-binding']>;
    return reader.getRecoveryBinding({ ...body, actorId });
  });
  route('recover-reservation', (authority, actorId, raw) => {
    const body = raw as z.infer<typeof schemas['recover-reservation']>;
    return authority.recoverReservation({ ...body, actorId });
  });
  route('pre-intent-recovery', (authority, actorId, raw) => {
    const body = raw as z.infer<typeof schemas['pre-intent-recovery']>;
    return authority.beginPreIntentRecovery({ ...body, actorId });
  });
}
