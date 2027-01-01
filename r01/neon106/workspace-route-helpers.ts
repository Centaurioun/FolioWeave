import type express from 'express';
import type { z } from 'zod';
import {
  buildNonIdmlZipBuffer,
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../../packages/fixtures/src/index.ts';
import { StoryFlowServiceError } from '../../src/server/story-flow-service.ts';
import { isProjectWriterAuthorityError } from '../../src/server/writer-authority.ts';
import { expectedSourceMimeType, type ServerRouteContext } from '../server-context.ts';

const PDF_SIGNATURE = Buffer.from('%PDF-', 'ascii');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const SYNTHETIC_FIXTURES: Record<string, () => Promise<Buffer> | Buffer> = {
  'minimal-valid.idml': () => buildSyntheticIdmlBuffer('minimal-valid'),
  'two-stories.idml': () => buildSyntheticIdmlBuffer('two-stories-with-orphan'),
  'threaded-story.idml': () => buildSyntheticIdmlBuffer('threaded-story'),
  'broken-ref.idml': () => buildSyntheticIdmlBuffer('broken-ref'),
  'xxe-attack.idml': () => buildSyntheticIdmlBuffer('xxe-attack'),
  'nested-groups-and-master.idml': () => buildSyntheticIdmlBuffer('nested-groups-and-master'),
  'thread-anomalies.idml': () => buildSyntheticIdmlBuffer('thread-anomalies'),
  'non-idml.zip': () => buildNonIdmlZipBuffer(),
  'simple-article.docx': () => buildSyntheticDocxBuffer('simple-article'),
  'plain-article.docx': () => buildSyntheticDocxBuffer('plain-article'),
  'complex-article.docx': () => buildSyntheticDocxBuffer('complex-article'),
  'revisions-and-formatting.docx': () => buildSyntheticDocxBuffer('revisions-and-formatting'),
  'sample-source-proof.pdf': () => buildSampleSourceProofPdfBuffer(),
};

export async function handleStoryFlowEndpoint<TResult>(ctx: {
  server: ServerRouteContext;
  req: express.Request;
  res: express.Response;
  run: () => Promise<TResult>;
  exceedsLimit: (result: TResult) => boolean;
  fallbackError: string;
}) {
  const { server, req, res, run, exceedsLimit, fallbackError } = ctx;
  if (!server.isStandardLoopbackApiRequest(req)) {
    return res.status(403).json({ error: 'STORY_FLOW_LOCAL_ORIGIN_REQUIRED' });
  }
  res.setHeader('Cache-Control', 'no-store');
  try {
    const result = await run();
    if (exceedsLimit(result)) {
      return res.status(413).json({ error: 'STORY_FLOW_RESPONSE_LIMIT_EXCEEDED' });
    }
    return res.json(result);
  } catch (error) {
    if (error instanceof StoryFlowServiceError) return res.status(error.status).json({ error: error.code });
    return res.status(422).json({ error: fallbackError });
  }
}

function resolveDesignDnaMutationErrorStatus(
  message: string,
  notFoundPrefixes: readonly string[],
): 404 | 422 | 503 {
  if (
    message.startsWith('REPOSITORY_READ_ONLY') ||
    message.startsWith('PROJECT_WRITER_') ||
    message.startsWith('PERSISTENCE_STATE_UNCERTAIN_RESTART_REQUIRED')
  ) {
    return 503;
  }
  return notFoundPrefixes.some((prefix) => message.startsWith(prefix)) ? 404 : 422;
}

export function handleDesignDnaMutation<TSchema extends z.ZodTypeAny>(ctx: {
  server: ServerRouteContext;
  req: express.Request;
  res: express.Response;
  schema: TSchema;
  notFoundPrefixes: string[];
  successStatus?: number;
  execute: (data: z.infer<TSchema>) => unknown;
}) {
  const { server, req, res, schema, notFoundPrefixes, successStatus = 200, execute } = ctx;
  if (!server.isStandardLoopbackApiRequest(req)) {
    return res.status(403).json({ error: 'DESIGN_DNA_LOCAL_ORIGIN_REQUIRED' });
  }
  res.setHeader('Cache-Control', 'no-store');
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join(' | '),
    });
  }
  try {
    const result = execute(parsed.data);
    const payload =
      result && typeof result === 'object'
        ? { ...(result as Record<string, unknown>), projectRevision: server.repository.getProjectRevision(req.params.projectId) }
        : result;
    return res.status(successStatus).json(payload);
  } catch (err) {
    if (isProjectWriterAuthorityError(err)) throw err;
    const message = (err as Error).message;
    if (message.startsWith('DESIGN_DNA_VERSION_CONFLICT')) {
      return res.status(409).json({
        error: message,
        currentStateVersion: server.repository.getDesignDnaSummary(req.params.projectId)?.stateVersion ?? null,
      });
    }
    const status = resolveDesignDnaMutationErrorStatus(message, notFoundPrefixes);
    return res.status(status).json({ error: message });
  }
}

function isJpegBuffer(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9;
}

function matchesContentSignature(file: { kind: string; mimeType: string }, buf: Buffer): boolean {
  if (file.kind === 'pdf') return buf.subarray(0, PDF_SIGNATURE.length).equals(PDF_SIGNATURE);
  if (file.kind !== 'image') return false;
  if (file.mimeType === 'image/png') return buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
  return file.mimeType === 'image/jpeg' && isJpegBuffer(buf);
}

export function evaluateFileDownloadPolicy(
  file: { kind: string; mimeType: string; status: string },
  buf: Buffer,
  inlineRequested: boolean,
): { contentType: string; allowInline: boolean } {
  const imageMimeMatches = file.kind === 'image' && (file.mimeType === 'image/png' || file.mimeType === 'image/jpeg');
  const fileMimeMatchesKind = file.kind === 'image' ? imageMimeMatches : expectedSourceMimeType(file.kind) === file.mimeType;
  const signatureMatches = matchesContentSignature(file, buf);
  const supportedStatus = file.status === 'parsed' || file.status === 'partially-parsed';
  const requiresSignature = file.kind === 'pdf' || file.kind === 'image';
  const trustedMetadata = supportedStatus && fileMimeMatchesKind && (!requiresSignature || signatureMatches);
  const allowInline = inlineRequested && file.status === 'parsed' && requiresSignature && fileMimeMatchesKind && signatureMatches;
  return {
    contentType: trustedMetadata ? file.mimeType : 'application/octet-stream',
    allowInline,
  };
}

export function detectArtifactFormat(bytes: Buffer): { extension: string; contentType: string } {
  const isZip = bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50;
  if (isZip) {
    const firstNameLength = bytes.length >= 30 ? bytes.readUInt16LE(26) : 0;
    const firstExtraLength = bytes.length >= 30 ? bytes.readUInt16LE(28) : 0;
    const firstEntryName = firstNameLength ? bytes.toString('utf8', 30, 30 + firstNameLength) : '';
    const firstEntryStart = 30 + firstNameLength + firstExtraLength;
    const firstEntrySize = bytes.length >= 22 ? bytes.readUInt32LE(18) : 0;
    const isIdml =
      firstEntryName === 'mimetype' &&
      bytes.readUInt16LE(8) === 0 &&
      bytes.subarray(firstEntryStart, firstEntryStart + firstEntrySize).toString('utf8') ===
        'application/vnd.adobe.indesign-idml-package';
    if (isIdml) return { extension: 'idml', contentType: 'application/vnd.adobe.indesign-idml-package' };
    return { extension: 'zip', contentType: 'application/zip' };
  }
  const isJson = /^[\s\uFEFF]*[\[{]/.test(bytes.subarray(0, 128).toString('utf8'));
  if (isJson) return { extension: 'json', contentType: 'application/json; charset=utf-8' };
  return { extension: 'bin', contentType: 'application/octet-stream' };
}
