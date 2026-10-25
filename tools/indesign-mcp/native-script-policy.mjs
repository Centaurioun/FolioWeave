import { createHash } from 'node:crypto';

export const ZERO_DOCUMENT_GUARD = 'if (app.documents.length !== 0) throw new Error("FolioWeave zero-document guard refused native dispatch");';

export function verifyNativeScriptHash(code, expectedSha256) {
  if (typeof code !== 'string' || !code || typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256)) {
    throw new Error('FolioWeave refused unapproved native script');
  }
  const actualSha256 = createHash('sha256').update(code).digest('hex');
  if (actualSha256 !== expectedSha256) throw new Error('FolioWeave refused unapproved native script');
  return true;
}

export function addZeroDocumentGuard(code) {
  return `${ZERO_DOCUMENT_GUARD}\n${code}`;
}
