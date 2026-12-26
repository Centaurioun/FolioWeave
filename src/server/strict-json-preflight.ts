import type { IncomingMessage, ServerResponse } from 'node:http';
import { types as nodeTypes } from 'node:util';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import {
  assertNoDuplicateRawJsonKeys,
  CanonicalizationError,
  canonicalizeUtf8NfcJson,
} from '../../packages/contracts/src/approval.ts';

export type RequestWithRawBodyText = Request & { rawBodyText?: string };

/**
 * `express.json({ verify })` hook that preserves the exact UTF-8 raw JSON text
 * on `req.rawBodyText` so ingress preflight can scan for duplicate keys before
 * `JSON.parse` collapses them.
 */
export function captureRawBodyText(
  req: IncomingMessage,
  _res: ServerResponse,
  buf: Buffer,
  encoding?: string,
): void {
  const normalizedEncoding = (encoding || 'utf-8').toLowerCase();
  if (normalizedEncoding !== 'utf-8' && normalizedEncoding !== 'utf8') {
    throw new Error('INVALID_UTF8_ENCODING');
  }
  (req as IncomingMessage & { rawBodyText?: string }).rawBodyText = new TextDecoder('utf-8', {
    fatal: true,
    ignoreBOM: true,
  }).decode(buf);
}

/**
 * Express ingress preflight middleware enforcing strict duplicate-key scanning
 * and UTF-8 NFC JSON canonicalization before protected route handlers execute.
 */
export const strictJsonPreflightMiddleware: RequestHandler = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  if (req.method !== 'POST') {
    next();
    return;
  }

  try {
    const rawBodyText = (req as RequestWithRawBodyText).rawBodyText;
    if (typeof rawBodyText !== 'string' || rawBodyText.length === 0) {
      throw new CanonicalizationError(
        'ERR_CANONICALIZATION_UNSUPPORTED_TYPE',
        'Raw JSON request body is required for strict canonicalization preflight',
      );
    }
    assertNoDuplicateRawJsonKeys(rawBodyText);
    canonicalizeUtf8NfcJson(req.body, { isProxy: nodeTypes.isProxy });
    next();
  } catch (error) {
    res.setHeader('Cache-Control', 'no-store');
    const code = error instanceof CanonicalizationError
      ? error.code
      : 'ERR_CANONICALIZATION_UNSUPPORTED_TYPE';
    res.status(422).json({ error: code, code });
  }
};
