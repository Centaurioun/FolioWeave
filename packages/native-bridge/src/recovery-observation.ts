import {createHash} from 'node:crypto';
import path from 'node:path';
import {verifyAndHashRegularFile} from './appleevent-runner.ts';
export interface ArtifactObservation {
  readonly path: string;
  readonly present: boolean;
  readonly sha256?: string;
  readonly sizeBytes?: number;
}

export function sealReconciliationDetails(details: Record<string, unknown>): Record<string, unknown> {
  return { ...details, evidenceDigest: createHash('sha256').update(JSON.stringify(details), 'utf8').digest('hex') };
}

export function validReconciliationDigest(details: Record<string, unknown>): boolean {
  const { evidenceDigest, ...body } = details;
  return typeof evidenceDigest === 'string' && /^[a-f0-9]{64}$/.test(evidenceDigest) &&
    createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex') === evidenceDigest;
}

export async function observeArtifact(filePath: string): Promise<ArtifactObservation> {
  try {
    const digest = await verifyAndHashRegularFile(filePath);
    return { path: digest.canonicalPath, present: true, sha256: digest.sha256, sizeBytes: digest.sizeBytes };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { path: path.resolve(filePath), present: false };
    }
    throw error;
  }
}
