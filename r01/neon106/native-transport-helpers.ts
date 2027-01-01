import crypto from 'node:crypto';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import express from 'express';
import { UxpRuntimeVersionSchema } from '../../packages/native-bridge/src/host-discovery-protocol.ts';
import { isProjectWriterAuthorityError, withProjectWriterOperation } from '../../src/server/writer-authority.ts';
import { resolveRuntimePath, type RuntimePathResolutionOptions } from '../../src/server/runtime-paths.ts';
import { DISCOVERY_DISABLED, type ServerRouteContext } from '../server-context.ts';

export const REVIEWED_CANDIDATE_HASHES = {
  manifest: 'a7114aa1aa64229e214883555d9b110370d4666527524728f63730371852abf7',
  index: '6bca57f677183bf40dfef52b0b9cdf96b156c3847af4862ef0ec706b5129e19a',
  mainJs: '8991a59a9938845d32bf7fdf304207e40030aa5a9aac586d0a813f21d6409f54',
} as const;

export const SAFE_ACTIVATION_FAILURE_REASONS = new Set([
  'discovery-disabled-or-journal-unavailable',
  'discovery-activation-rate-limited',
  'discovery-journal-write-failed',
  'discovery-capacity-reached',
  'discovery-session-unresolved',
  'discovery-journal-unavailable',
  'discovery-activation-lock-unavailable',
]);

export function extractBearerToken(authorization: string | undefined): string | undefined {
  return authorization ? /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization)?.[1] : undefined;
}

export async function verifyDiscoveryCandidateInventory(
  options?: Pick<RuntimePathResolutionOptions, 'env' | 'cwd'>,
): Promise<boolean> {
  const candidateRoot = resolveRuntimePath(['tools', 'native-inspector', 'discovery-candidate'], options);
  try {
    const [manifest, index, mainJs] = await Promise.all(
      ['manifest.json', 'index.html', 'main.js'].map((file) => readFile(path.join(candidateRoot, file))),
    );
    const current = {
      manifest: crypto.createHash('sha256').update(manifest).digest('hex'),
      index: crypto.createHash('sha256').update(index).digest('hex'),
      mainJs: crypto.createHash('sha256').update(mainJs).digest('hex'),
    };
    return Object.keys(REVIEWED_CANDIDATE_HASHES).every(
      (key) => current[key as keyof typeof current] === REVIEWED_CANDIDATE_HASHES[key as keyof typeof REVIEWED_CANDIDATE_HASHES],
    );
  } catch {
    return false;
  }
}

export function handleDiscoveryRawBodyMiddleware(ctx: ServerRouteContext): express.RequestHandler {
  const { repository, nativeDiscovery, readOnly, assertWritable, isDiscoveryRequest } = ctx;
  return (req, res, next) => {
    express.raw({ type: 'application/json', limit: 8 * 1024 })(req, res, (error) => {
      if (!error) return next();
      if (!isDiscoveryRequest(req)) {
        return res.status(403).json({ error: 'NATIVE_DISCOVERY_HOST_ORIGIN_REQUIRED', ...DISCOVERY_DISABLED });
      }
      const bearer = extractBearerToken(req.get('authorization'));
      const code = typeof error === 'object' && error !== null ? (error as { type?: unknown }).type : undefined;
      const uncertain = code === 'request.aborted' || code === 'request.size.invalid';
      const status = code === 'entity.too.large' ? 413 : 400;
      const reason = uncertain ? 'discovery-outcome-uncertain' : 'discovery-report-invalid';
      const handleReject = async () => {
        assertWritable();
        await nativeDiscovery.rejectInput(bearer, uncertain, req.ip || 'loopback');
        if (!res.headersSent && !res.destroyed) {
          res.status(status).json({ error: 'NATIVE_DISCOVERY_REPORT_REFUSED', reason, ...DISCOVERY_DISABLED });
        }
      };
      const operation = readOnly ? handleReject() : withProjectWriterOperation(repository, handleReject);
      void operation.catch((rejectError: unknown) => {
        if (res.headersSent || res.destroyed) return;
        if (isProjectWriterAuthorityError(rejectError)) {
          res.status(503).json({ error: rejectError.message });
          return;
        }
        res.status(status).json({ error: 'NATIVE_DISCOVERY_REPORT_REFUSED', reason, ...DISCOVERY_DISABLED });
      });
    });
  };
}

function hasExactKeys(body: unknown, allowedKeys: string[]): body is Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const bodyKeys = Object.keys(body);
  return bodyKeys.length === allowedKeys.length && bodyKeys.every((key) => allowedKeys.includes(key));
}

export function validateDiscoveryActivationInput(body: unknown): {
  error?: string;
  expectedHostVersion?: string;
  expectedUxpVersion?: string;
} {
  const keys = ['expectedHostVersion', 'expectedUxpVersion', 'confirmZeroDocumentDiscovery'];
  if (!hasExactKeys(body, keys)) return { error: 'EXPLICIT_ZERO_DOCUMENT_DISCOVERY_CONFIRMATION_REQUIRED' };
  const { expectedHostVersion, expectedUxpVersion, confirmZeroDocumentDiscovery } = body;
  if (
    typeof expectedHostVersion !== 'string' ||
    typeof expectedUxpVersion !== 'string' ||
    confirmZeroDocumentDiscovery !== true
  ) {
    return { error: 'EXPLICIT_ZERO_DOCUMENT_DISCOVERY_CONFIRMATION_REQUIRED' };
  }
  const versionPattern = /^\d+\.\d+(?:\.\d+){0,2}$/;
  const hostValid =
    expectedHostVersion.length >= 1 && expectedHostVersion.length <= 32 && versionPattern.test(expectedHostVersion);
  const uxpValid =
    expectedUxpVersion.length >= 1 &&
    expectedUxpVersion.length <= 32 &&
    UxpRuntimeVersionSchema.safeParse(expectedUxpVersion).success;
  if (!hostValid || !uxpValid) return { error: 'NATIVE_DISCOVERY_VERSION_FORMAT_INVALID' };
  return { expectedHostVersion, expectedUxpVersion };
}

export function isValidPilotActivationBody(
  body: unknown,
): body is { jobId: string; expectedHostVersion: string; expectedUxpVersion: string; confirmReadOnly: true } {
  const allowedKeys = ['jobId', 'expectedHostVersion', 'expectedUxpVersion', 'confirmReadOnly'];
  if (!hasExactKeys(body, allowedKeys)) return false;
  return (
    typeof body.jobId === 'string' &&
    typeof body.expectedHostVersion === 'string' &&
    typeof body.expectedUxpVersion === 'string' &&
    body.confirmReadOnly === true
  );
}
