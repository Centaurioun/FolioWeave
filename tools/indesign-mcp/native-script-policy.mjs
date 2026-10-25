import { createHash } from 'node:crypto';

export const ZERO_DOCUMENT_GUARD = 'if (app.documents.length !== 0) throw new Error("FolioWeave zero-document guard refused native dispatch");';
const APPROVED_HANDLER_PATTERNS = Object.freeze({
  listOpen: /async listOpen\(_args, _extra\) \{\s*const code = `([\s\S]*?)`;\s*const response = await this\.executor\.execute\(code\);/,
  listFonts: /async listFonts\(_args, _extra\) \{\s*const code = `([\s\S]*?)`;\s*const response = await this\.executor\.execute\(code\);/,
});

export function extractUpstreamReadOnlyScript(source, methodName) {
  if (!Object.hasOwn(APPROVED_HANDLER_PATTERNS, methodName)) throw new Error('FolioWeave refused an unapproved handler method');
  if (typeof source !== 'string') throw new Error('FolioWeave pinned handler shape mismatch');
  const match = source.match(APPROVED_HANDLER_PATTERNS[methodName]);
  if (!match) throw new Error('FolioWeave pinned handler shape mismatch');
  return match[1];
}

export function verifyNativeScriptHash(code, expectedSha256) {
  const approved = typeof expectedSha256 === 'string' ? [expectedSha256] : expectedSha256;
  if (typeof code !== 'string' || !code || !Array.isArray(approved) || approved.length === 0 ||
      approved.some(value => typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))) {
    throw new Error('FolioWeave refused unapproved native script');
  }
  const actualSha256 = createHash('sha256').update(code).digest('hex');
  if (!approved.includes(actualSha256)) throw new Error('FolioWeave refused unapproved native script');
  return true;
}

export function addZeroDocumentGuard(code) {
  return `${ZERO_DOCUMENT_GUARD}\n${code}`;
}
