import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { VerifiedFileDigest } from '../backup-verifier.ts';
import {
  APPROVAL_CLAIMS_AUDIT_FILE,
  AUDIT_ARCHIVE_DIR,
  ApprovalClaimsAuditSnapshotSchema,
  EXECUTION_AUTHORITY_AUDIT_FILE,
  ExecutionAuthorityAuditSnapshotSchema,
  MAX_MANIFEST_BYTES,
  RESTORED_AUDIT_ARCHIVE_DIR,
} from './backup-contracts.ts';
import {
  exists,
  readPrivateFile,
  requirePrivateDirectory,
} from './backup-fs.ts';

export type AuditArchiveDirName = typeof AUDIT_ARCHIVE_DIR | typeof RESTORED_AUDIT_ARCHIVE_DIR;

function verifyPreVerifiedAuditDigest(params: {
  bytes: Buffer;
  digestKey: string;
  verifiedDigests?: ReadonlyMap<string, VerifiedFileDigest>;
  onFileHashed?: (relativePath: string) => void;
}): void {
  const preVerified = params.verifiedDigests?.get(params.digestKey);
  if (preVerified === undefined) return;
  const actualSha256 = createHash('sha256').update(params.bytes).digest('hex');
  params.onFileHashed?.(params.digestKey);
  if (params.bytes.length !== preVerified.sizeBytes || actualSha256 !== preVerified.sha256) {
    throw new Error(`Audit archive integrity check failed: ${params.digestKey}`);
  }
}

function validateAuditSnapshotJson(fileName: string, bytes: Buffer): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error(`Audit archive snapshot is invalid JSON: ${fileName}`);
  }
  const schema = fileName === EXECUTION_AUTHORITY_AUDIT_FILE
    ? ExecutionAuthorityAuditSnapshotSchema
    : ApprovalClaimsAuditSnapshotSchema;
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Audit archive snapshot violates schema: ${fileName}`);
  }
}

function isSupportedAuditFileName(name: string): boolean {
  return name === EXECUTION_AUTHORITY_AUDIT_FILE || name === APPROVAL_CLAIMS_AUDIT_FILE;
}

export async function verifyAuditArchiveStore(params: {
  payloadRoot: string;
  auditDirName: AuditArchiveDirName;
  maxFileBytes: number;
  verifiedDigests?: ReadonlyMap<string, VerifiedFileDigest>;
  onFileHashed?: (relativePath: string) => void;
}): Promise<void> {
  const { payloadRoot, auditDirName, maxFileBytes, verifiedDigests, onFileHashed } = params;
  const alternateDir = auditDirName === AUDIT_ARCHIVE_DIR ? RESTORED_AUDIT_ARCHIVE_DIR : AUDIT_ARCHIVE_DIR;
  if (await exists(join(payloadRoot, alternateDir))) {
    throw new Error(`Unexpected audit archive directory in payload: ${alternateDir}`);
  }
  const auditDirPath = join(payloadRoot, auditDirName);
  if (!(await exists(auditDirPath))) return;

  await requirePrivateDirectory(auditDirPath, `${auditDirName} audit archive`);
  const entries = (await readdir(auditDirPath)).sort();
  if (entries.length === 0) {
    throw new Error(`Audit archive directory must not be empty: ${auditDirName}`);
  }
  const boundedBytes = Math.min(maxFileBytes, MAX_MANIFEST_BYTES);
  for (const name of entries) {
    if (!isSupportedAuditFileName(name)) {
      throw new Error(`Audit archive contains an unsupported entry: ${auditDirName}/${name}`);
    }
    const relPath = `${auditDirName}/${name}`;
    const bytes = await readPrivateFile(join(auditDirPath, name), boundedBytes, relPath);
    verifyPreVerifiedAuditDigest({ bytes, digestKey: relPath, verifiedDigests, onFileHashed });
    validateAuditSnapshotJson(name, bytes);
  }
}
