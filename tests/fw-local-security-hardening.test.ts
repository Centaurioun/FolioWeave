import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import JSZip from 'jszip';
import {
  inspectIdmlBuffer,
  inspectRawZipCentralDirectory,
  isUnsafeArchivePath,
  loadAndValidateZipArchive,
  type ZipSecurityLimits,
} from '../packages/idml-core/src/index.ts';
import { createAppServer } from '../server.ts';
import { LOCAL_API_TOKEN_HEADER } from '../src/server/local-api-token.ts';
import { LocalPairing } from '../src/server/local-pairing.ts';
import {
  APP_DISPOSITIONS,
  ApplicationManifestSchema,
  BackupManifestSchema,
  LOCAL_DATA_LEASE_BOUNDARY,
  LocalDataLeaseConflictError,
  acquireLocalDataLease,
  createApplicationBackup,
  createLocalBackup,
  inspectLocalDataLeaseLockFile,
  restoreApplicationBackup,
  restoreLocalBackup,
} from '../src/server/local-backup.ts';
import {
  AIConsentGrants,
  AI_CONSENT_DISCLOSURE_VERSION,
  AI_CONSENT_TTL_MS,
  validateAIConsentOptIn,
} from '../src/server/ai-consent.ts';
import { isSafeLocalMutationRequest } from '../src/server/request-origin.ts';
import {
  createLeasedTestProjectRepository,
  releaseLeasedTestProjectRepository,
} from './helpers/project-repository.ts';
import { LocalArtifactStore } from '../src/server/artifact-store.ts';
import { NativeJobStore } from '../src/server/native-job-store.ts';
import { buildSampleSourceProofPdfBuffer, buildSyntheticDocxBuffer, buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import {
  createBoundedXmlEntityDecoder,
  parseSafeDocxXml,
  SAFE_DOCX_XML_ENTITY_LIMITS,
} from '../packages/docx-core/src/safe-xml-parser.ts';

const VALID_SECRET = 'fw-hardening-secret-at-least-32-chars-01';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

// ---------------------------------------------------------------------------
// 1. LocalPairing Hardening (FW-06-002)
// ---------------------------------------------------------------------------

test('FW-06-002: LocalPairing rejects non-string, oversized, and control-char candidate secrets fail-closed without throwing', () => {
  let now = 1_000_000;
  const pairing = new LocalPairing(VALID_SECRET, {
    now: () => now,
    maxAttempts: 4,
    attemptWindowMs: 10_000,
    maxCandidateLength: 128,
  });

  // Non-string runtime inputs fail closed and never throw TypeError from crypto.createHash
  assert.equal(pairing.pair(null as unknown as string), null);
  assert.equal(pairing.pair(undefined as unknown as string), null);
  assert.equal(pairing.pair(12345 as unknown as string), null);
  assert.equal(pairing.pair({ secret: VALID_SECRET } as unknown as string), null);

  // 4 invalid-type attempts hit maxAttempts=4 and trigger lockout even for valid secret
  assert.equal(pairing.pair(VALID_SECRET), null);

  // Recover after lockout window
  now += 10_000;
  assert.ok(pairing.pair(VALID_SECRET));

  // Oversized and control-char inputs also fail closed and trigger lockout
  assert.equal(pairing.pair('x'.repeat(129)), null);
  assert.equal(pairing.pair(`${VALID_SECRET}\0`), null);
  assert.equal(pairing.pair(`${VALID_SECRET}\n`), null);
  assert.equal(pairing.pair('x'.repeat(10_000)), null);
  assert.equal(pairing.pair(VALID_SECRET), null, 'invalid/oversized candidates count toward lockout');

  // Oversized configured secret disables pairing fail-closed
  assert.equal(new LocalPairing('k'.repeat(129), { maxCandidateLength: 128 }).enabled, false);
});

test('FW-06-002: LocalPairing enforces full lockout duration from triggering failure and sweeps expired sessions on pair() and authenticate()', () => {
  let now = 2_000_000;
  const pairing = new LocalPairing(VALID_SECRET, {
    now: () => now,
    sessionTtlMs: 500,
    maxAttempts: 3,
    attemptWindowMs: 1_000,
    lockoutMs: 2_000,
  });

  // Spread 3 failed attempts near the end of attemptWindowMs
  assert.equal(pairing.pair('wrong-1'), null);
  now += 900;
  assert.equal(pairing.pair('wrong-2'), null);
  assert.equal(pairing.pair('wrong-3'), null);

  // Even after original attemptWindowMs (1000ms) elapses, full lockoutMs (2000ms) holds from 3rd failure
  now += 150;
  assert.equal(pairing.pair(VALID_SECRET), null);
  now += 1_849;
  assert.equal(pairing.pair(VALID_SECRET), null);
  now += 1;
  const s1 = pairing.pair(VALID_SECRET);
  assert.ok(s1);

  // Create a second session slightly later so s1 expires before s2
  now += 300;
  const s2 = pairing.pair(VALID_SECRET);
  assert.ok(s2);
  assert.equal(pairing.activeSessionCount, 2);

  // Advance so s1 expires (500ms) while s2 (at 200ms age) stays alive
  now += 200;
  // Calling pair() sweeps expired s1 even before authenticate(s1) is called
  const s3 = pairing.pair(VALID_SECRET);
  assert.ok(s3);
  assert.equal(pairing.activeSessionCount, 2, 'expired s1 was swept during pair(), leaving s2 and s3');
  assert.equal(pairing.authenticate(s1.sessionToken), null);
  assert.ok(pairing.authenticate(s2.sessionToken));

  // Malformed tokens in authenticate/revoke never throw
  assert.equal(pairing.authenticate(null as unknown as string), null);
  assert.equal(pairing.authenticate('a'.repeat(512)), null);
  assert.equal(pairing.authenticate('bad\0token'), null);
  pairing.revokeSession(null as unknown as string);
  assert.ok(pairing.authenticate(s3.sessionToken));
});

// ---------------------------------------------------------------------------
// 2. Lease Diagnostics & Backup Hardening (FW-02-004, FW-06-003, FW-06-005, FW-05-008)
// ---------------------------------------------------------------------------

test('FW-02-004 & FW-06-005/FW-05-008: acquireLocalDataLease exposes structured EEXIST diagnostics without stealing locks and documents boundaries', async (t) => {
  assert.equal(LOCAL_DATA_LEASE_BOUNDARY.isolationModel, 'single-user-local-os-account');
  assert.equal(LOCAL_DATA_LEASE_BOUNDARY.filesystemRequirement, 'local-posix-o-excl-non-network');
  assert.equal(LOCAL_DATA_LEASE_BOUNDARY.networkFilesystemsSupported, false);
  assert.equal(LOCAL_DATA_LEASE_BOUNDARY.autoBreakStaleLocks, false);

  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-lease-diag-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');

  // Filesystem root is refused
  await assert.rejects(acquireLocalDataLease('/'), /filesystem root/i);

  const lease = await acquireLocalDataLease(dataRoot, { createRoot: true });
  const lockRaw = await readFile(lease.lockPath, 'utf8');
  const lockParsed = JSON.parse(lockRaw) as { pid: number; hostname: string; acquiredAt: string; lockPath: string };
  assert.equal(lockParsed.pid, process.pid);
  assert.equal(lockParsed.hostname, os.hostname() || 'unknown');
  assert.ok(!Number.isNaN(Date.parse(lockParsed.acquiredAt)));
  assert.equal(lockParsed.lockPath, lease.lockPath);

  // Concurrent acquisition fails with LocalDataLeaseConflictError and leaves lock intact
  let conflict: unknown;
  try {
    await acquireLocalDataLease(dataRoot);
    assert.fail('expected acquireLocalDataLease to reject on EEXIST');
  } catch (error) {
    conflict = error;
  }
  assert.ok(conflict instanceof LocalDataLeaseConflictError);
  assert.equal(conflict.code, 'EEXIST');
  assert.equal(conflict.diagnostics.code, 'EEXIST');
  assert.equal(conflict.diagnostics.lockPath, lease.lockPath);
  assert.equal(conflict.diagnostics.pid, process.pid);
  assert.equal(conflict.diagnostics.hostname, os.hostname() || 'unknown');
  assert.equal(conflict.diagnostics.acquiredAt, lockParsed.acquiredAt);
  assert.equal(conflict.diagnostics.status, 'parsed-json');
  assert.match(conflict.message, new RegExp(`pid=${process.pid}`));
  assert.match(conflict.message, /active or has a stale lease/);
  assert.equal(await readFile(lease.lockPath, 'utf8'), lockRaw, 'conflict must never steal or alter lock file');

  await lease.release();

  // Legacy numeric PID lock file diagnostic (read-only, untouched)
  await writeFile(lease.lockPath, '98765\n', { mode: 0o600 });
  const legacyDiag = inspectLocalDataLeaseLockFile(lease.lockPath);
  assert.equal(legacyDiag.status, 'legacy-pid');
  assert.equal(legacyDiag.pid, 98765);
  assert.equal(legacyDiag.hostname, null);
  assert.equal(legacyDiag.acquiredAt, null);
  await assert.rejects(acquireLocalDataLease(dataRoot), (err: unknown) =>
    err instanceof LocalDataLeaseConflictError && err.diagnostics.pid === 98765 && err.diagnostics.status === 'legacy-pid',
  );
  assert.equal(await readFile(lease.lockPath, 'utf8'), '98765\n');
  await rm(lease.lockPath);

  // Symlinked lock path is refused without following target
  const decoyTarget = path.join(root, 'decoy.txt');
  await writeFile(decoyTarget, JSON.stringify({ pid: 42, hostname: 'decoy', acquiredAt: new Date().toISOString() }));
  await symlink(decoyTarget, lease.lockPath);
  await assert.rejects(acquireLocalDataLease(dataRoot), (err: unknown) =>
    err instanceof LocalDataLeaseConflictError &&
    err.diagnostics.status === 'symlink-or-nonregular' &&
    err.diagnostics.pid === null,
  );
  await rm(lease.lockPath);
});

test('FW-06-003: backup manifests enforce strict schemas and restore preserves no-overwrite semantics', async (t) => {
  const validUuid = randomUUID();
  const validTimestamp = new Date().toISOString();
  assert.equal(
    BackupManifestSchema.safeParse({
      schemaVersion: 2,
      format: 'folioweave-local-backup-v1',
      backupId: validUuid,
      createdAt: validTimestamp,
      fileCount: 1,
      totalBytes: 10,
      files: [{ path: 'workspace-v1.json', sha256: SHA_A, sizeBytes: 10 }],
    }).success,
    false,
  );
  assert.equal(
    ApplicationManifestSchema.safeParse({
      schemaVersion: 1,
      format: 'folioweave-application-backup-v1',
      backupId: validUuid,
      createdAt: validTimestamp,
      fileCount: 1,
      totalBytes: 10,
      stores: APP_DISPOSITIONS,
      files: [{ path: 'projects-v1/workspace-v1.json', sha256: SHA_A, sizeBytes: 10 }],
      unexpectedExtra: true,
    }).success,
    false,
  );

  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-backup-hardening-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceAppRoot = path.join(root, 'source');
  const sourceRoot = path.join(sourceAppRoot, 'projects-v1');
  const backupPath = path.join(root, 'backup');
  const repository = await createLeasedTestProjectRepository(sourceAppRoot);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Hardening', publicationTitle: 'Test' });
  await repository.ingestBuffer(project.projectId, 'doc.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  await releaseLeasedTestProjectRepository(repository);
  await createLocalBackup(sourceRoot, backupPath);

  // Existing empty directory must NEVER be overwritten by restoreLocalBackup
  const existingEmptyDir = path.join(root, 'existing-empty');
  await mkdir(existingEmptyDir, { mode: 0o700 });
  await assert.rejects(restoreLocalBackup(backupPath, existingEmptyDir), /exist/i);
  assert.ok((await lstat(existingEmptyDir)).isDirectory());

  // Existing regular file must NEVER be overwritten by restoreLocalBackup
  const existingFile = path.join(root, 'existing-file');
  await writeFile(existingFile, 'preserve-me', { mode: 0o600 });
  await assert.rejects(restoreLocalBackup(backupPath, existingFile), /exist/i);
  assert.equal(await readFile(existingFile, 'utf8'), 'preserve-me');

  // Application backup refuses directory path entries masquerading in manifest.files
  const dataRoot = path.join(root, 'app-data');
  const appBundle = path.join(root, 'app-bundle');
  await mkdir(dataRoot, { mode: 0o700 });
  const appRepo = await createLeasedTestProjectRepository(dataRoot);
  await appRepo.ensureInitialized();
  await new LocalArtifactStore(path.join(dataRoot, 'artifacts-v1')).load();
  await new NativeJobStore(path.join(dataRoot, 'native-jobs-v1')).load();
  await releaseLeasedTestProjectRepository(appRepo);
  await createApplicationBackup(dataRoot, appBundle);

  const manifestPath = path.join(appBundle, 'application-backup-manifest-v1.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    fileCount: number;
    totalBytes: number;
    files: Array<{ path: string; sha256: string; sizeBytes: number }>;
  };
  manifest.files.push({ path: 'projects-v1', sha256: createHash('sha256').update('').digest('hex'), sizeBytes: 0 });
  manifest.fileCount = manifest.files.length;
  await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
  await chmod(manifestPath, 0o600);
  await assert.rejects(restoreApplicationBackup(appBundle, path.join(root, 'app-restored')), /unsupported store path/i);
});

// ---------------------------------------------------------------------------
// 3. Origin & AI Consent Hardening (FW-06-006)
// ---------------------------------------------------------------------------

test('FW-06-006: isSafeLocalMutationRequest rejects spoofed multi-headers, non-loopback hosts, DNS rebinding aliases, and bad Referer', () => {
  // Valid positive cases
  assert.equal(isSafeLocalMutationRequest({
    method: 'POST',
    host: '127.0.0.1:3000',
    origin: 'http://127.0.0.1:3000',
    referer: 'http://127.0.0.1:3000/issue/plan?tab=1',
    fetchSite: 'same-origin',
  }), true);
  // Express 4 style request where req.host strips port, but req.headers.host preserves it
  assert.equal(isSafeLocalMutationRequest({
    method: 'POST',
    host: '127.0.0.1',
    headers: {
      host: '127.0.0.1:3000',
      origin: 'http://127.0.0.1:3000',
      referer: 'http://127.0.0.1:3000/workbench',
      'sec-fetch-site': 'same-origin',
    },
  }), true);
  assert.equal(isSafeLocalMutationRequest({ method: 'HEAD', host: '127.0.0.1:3000' }), true);
  assert.equal(isSafeLocalMutationRequest({ method: 'HEAD', host: '127.0.0.1:3000', origin: 'https://attacker.example' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'HEAD', origin: 'https://attacker.example' }), false);

  // Negative: multi-header arrays and comma-separated header spoofing
  assert.equal(isSafeLocalMutationRequest({
    method: 'POST',
    host: ['127.0.0.1:3000', 'attacker.example:3000'],
    origin: 'http://127.0.0.1:3000',
  }), false);
  assert.equal(isSafeLocalMutationRequest({
    method: 'POST',
    host: '127.0.0.1:3000',
    origin: ['http://127.0.0.1:3000', 'https://attacker.example'],
  }), false);
  assert.equal(isSafeLocalMutationRequest({
    method: 'POST',
    host: '127.0.0.1:3000',
    origin: 'http://127.0.0.1:3000, https://attacker.example',
  }), false);
  assert.equal(isSafeLocalMutationRequest({
    method: 'POST',
    host: '127.0.0.1:3000',
    fetchSite: 'same-origin, cross-site',
  }), false);
  assert.equal(isSafeLocalMutationRequest({
    method: 'POST',
    headers: {
      host: '127.0.0.1:3000',
      Origin: 'http://127.0.0.1:3000',
      origin: 'https://attacker.example',
    },
  }), false);

  // Negative: DNS rebinding / non-loopback / IP alias / missing port / empty headers
  assert.equal(isSafeLocalMutationRequest({ method: 'POST', host: 'attacker.example:3000' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'POST', host: 'localhost:3000' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'POST', host: '0x7f000001:3000', origin: 'http://0x7f000001:3000' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'POST', host: '127.1:3000', origin: 'http://127.1:3000' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'POST', host: '127.0.0.1:3000', origin: '' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'POST', host: '', origin: 'http://127.0.0.1:3000' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'POST', host: '127.0.0.1:3000', origin: 'null' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'POST', origin: 'http://127.0.0.1:3000' }), false);

  // Negative: Referer validation (external, port mismatch, userinfo, missing host)
  assert.equal(isSafeLocalMutationRequest({
    method: 'POST',
    host: '127.0.0.1:3000',
    referer: 'https://attacker.example/csrf.html',
  }), false);
  assert.equal(isSafeLocalMutationRequest({
    method: 'POST',
    host: '127.0.0.1:3000',
    referer: 'http://127.0.0.1:3001/other-port',
  }), false);
  assert.equal(isSafeLocalMutationRequest({
    method: 'POST',
    host: '127.0.0.1:3000',
    referer: 'http://user@127.0.0.1:3000/page',
  }), false);
  assert.equal(isSafeLocalMutationRequest({
    method: 'POST',
    referer: 'http://127.0.0.1:3000/page',
  }), false);

  // Negative: invalid method or control characters
  assert.equal(isSafeLocalMutationRequest({ method: '' }), false);
  assert.equal(isSafeLocalMutationRequest({ method: 'POST', host: '127.0.0.1:3000\r\nX-Evil: 1' }), false);
});

test('FW-06-006: AIConsentGrants enforces explicit opt-in, strict scope validation, and bounded single-use lifecycle locally', () => {
  assert.equal(validateAIConsentOptIn({ confirmed: true, disclosureVersion: AI_CONSENT_DISCLOSURE_VERSION }), true);
  assert.equal(validateAIConsentOptIn({ confirmed: false, disclosureVersion: AI_CONSENT_DISCLOSURE_VERSION }), false);
  assert.equal(validateAIConsentOptIn({ confirmed: true, disclosureVersion: 'wrong-version' }), false);
  assert.equal(validateAIConsentOptIn(null), false);

  let now = 5_000_000;
  const grants = new AIConsentGrants(() => now);

  assert.throws(
    () => grants.issue('proj-1', 'art-1', SHA_A, { confirmed: false, disclosureVersion: AI_CONSENT_DISCLOSURE_VERSION }),
    /AI_DISCLOSURE_CONFIRMATION_REQUIRED/,
  );
  assert.throws(
    () => grants.issue('proj-1', 'art-1', SHA_A, { confirmed: true, disclosureVersion: 'legacy-v0' }),
    /AI_DISCLOSURE_CONFIRMATION_REQUIRED/,
  );
  assert.throws(() => grants.issue('', 'art-1', SHA_A), /INVALID_AI_CONSENT_SCOPE/);
  assert.throws(() => grants.issue('proj-1', 'art with spaces', SHA_A), /INVALID_AI_CONSENT_SCOPE/);
  assert.throws(() => grants.issue('proj-1', 'art-1', 'not-a-sha256'), /INVALID_AI_CONSENT_SCOPE/);

  const t1 = grants.issue('proj-1', 'art-1', SHA_A, { confirmed: true, disclosureVersion: AI_CONSENT_DISCLOSURE_VERSION });
  const t2 = grants.issue('proj-1', 'art-2', SHA_B);
  assert.equal(grants.activeGrantCount, 2);

  // Non-string or oversized token fails closed without burning valid grants
  assert.equal(grants.consume(null as unknown as string, 'proj-1', 'art-1', SHA_A), false);
  assert.equal(grants.consume('x'.repeat(512), 'proj-1', 'art-1', SHA_A), false);
  assert.equal(grants.activeGrantCount, 2);

  // Scope mismatch burns t1 fail-closed
  assert.equal(grants.consume(t1, 'proj-1', 'art-2', SHA_A), false);
  assert.equal(grants.consume(t1, 'proj-1', 'art-1', SHA_A), false);
  assert.equal(grants.activeGrantCount, 1);

  // Expiration sweeps remaining grant t2 on lookup/revoke
  now += AI_CONSENT_TTL_MS;
  assert.equal(grants.revoke('non-existent'), false);
  assert.equal(grants.activeGrantCount, 0);
  assert.equal(grants.consume(t2, 'proj-1', 'art-2', SHA_B), false);
});

// ---------------------------------------------------------------------------
// 4. Upload Validation, Download Header Hardening & Plan Export Sanitization
// ---------------------------------------------------------------------------

test('download route blocks rejected files, sets nosniff + sandbox CSP, and restricts ?inline=1 to validated PDF/image', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-download-hardening-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectsRoot = path.join(root, 'projects-v1');
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  const project = repository.createProject({ name: 'Download Hardening', publicationTitle: 'Journal' });

  const pdfRes = await repository.ingestBuffer(project.projectId, 'proof.pdf', buildSampleSourceProofPdfBuffer(), false);
  const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const pngRes = await repository.ingestBuffer(project.projectId, 'photo.png', validPng, false);
  const docxRes = await repository.ingestBuffer(project.projectId, 'article.docx', await buildSyntheticDocxBuffer('simple-article'), false);
  const idmlRes = await repository.ingestBuffer(project.projectId, 'layout.idml', await buildSyntheticIdmlBuffer('minimal-valid'), false);
  await assert.rejects(repository.ingestBuffer(project.projectId, 'bad.docx', Buffer.from('corrupt-docx'), false));
  const rejectedFile = repository.getWorkspaceSnapshot(project.projectId)!.files.find((f) => f.originalName === 'bad.docx')!;
  assert.equal(rejectedFile.status, 'rejected');

  const app = await createAppServer({ projectRepository: repository, dataRoot: root });
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const localApiToken = app.locals.localApiToken as string;
  assert.ok(localApiToken, 'app.locals.localApiToken must be initialized');
  const sameOriginHeaders = {
    Origin: baseUrl,
    'Sec-Fetch-Site': 'same-origin',
    [LOCAL_API_TOKEN_HEADER]: localApiToken,
  };

  // Rejected file must be refused with 403 even with ?inline=1
  const rejectedDownload = await fetch(`${baseUrl}/api/files/${rejectedFile.fileId}/download?inline=1`, {
    headers: sameOriginHeaders,
  });
  assert.equal(rejectedDownload.status, 403);

  // Validated PDF allows ?inline=1 with nosniff + sandbox CSP
  const pdfInline = await fetch(`${baseUrl}/api/files/${pdfRes.file.fileId}/download?inline=1`, {
    headers: sameOriginHeaders,
  });
  assert.equal(pdfInline.status, 200);
  assert.equal(pdfInline.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(pdfInline.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.match(pdfInline.headers.get('content-disposition') ?? '', /^inline; filename="proof\.pdf"$/);

  // Validated PNG allows ?inline=1 with nosniff + sandbox CSP
  const pngInline = await fetch(`${baseUrl}/api/files/${pngRes.file.fileId}/download?inline=1`, {
    headers: sameOriginHeaders,
  });
  assert.equal(pngInline.status, 200);
  assert.equal(pngInline.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(pngInline.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.match(pngInline.headers.get('content-disposition') ?? '', /^inline; filename="photo\.png"$/);

  // Non-PDF/image files (DOCX, IDML) must force attachment even when ?inline=1 is requested
  for (const file of [docxRes.file, idmlRes.file]) {
    const resp = await fetch(`${baseUrl}/api/files/${file.fileId}/download?inline=1`, {
      headers: sameOriginHeaders,
    });
    assert.equal(resp.status, 200);
    assert.equal(resp.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(resp.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.match(resp.headers.get('content-disposition') ?? '', /^attachment; filename="/);
  }

  // Forged PNG upload over HTTP returns 422 and writes no .blob
  const blobsBefore = new Set(await readdir(path.join(projectsRoot, 'source-bytes')));
  const form = new FormData();
  form.append('file', new Blob(['<svg onload=alert(1)>'], { type: 'image/png' }), 'evil.png');
  const forgedUpload = await fetch(`${baseUrl}/api/projects/${project.projectId}/files`, {
    method: 'POST',
    headers: sameOriginHeaders,
    body: form,
  });
  assert.equal(forgedUpload.status, 422);
  assert.deepEqual(new Set(await readdir(path.join(projectsRoot, 'source-bytes'))), blobsBefore);
});

test('POST /api/issue-plans restricts planId to safe ASCII and export sanitizes legacy malicious planId without ERR_INVALID_CHAR', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fw-planid-hardening-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectsRoot = path.join(root, 'projects-v1');
  const seedRepo = await createLeasedTestProjectRepository(root);
  await seedRepo.ensureInitialized();
  const project = seedRepo.createProject({ name: 'Plan Export Security', publicationTitle: 'Journal' });

  // Inject a legacy malicious planId directly into workspace-v1.json to verify compatibility & safe export
  const legacyMaliciousPlanId = 'legacy"; filename="evil.html\r\nX-Injected: 1';
  const manifestPath = path.join(projectsRoot, 'workspace-v1.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    issuePlans: Array<[string, Record<string, unknown>]>;
  };
  const basePlan = manifest.issuePlans.find(([, value]) => value.projectId === project.projectId)![1];
  manifest.issuePlans.push([legacyMaliciousPlanId, { ...basePlan, planId: legacyMaliciousPlanId }]);
  await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 });

  await releaseLeasedTestProjectRepository(seedRepo);
  const repository = await createLeasedTestProjectRepository(root);
  await repository.ensureInitialized();
  assert.ok(repository.getIssuePlan(legacyMaliciousPlanId), 'legacy persisted planId must remain readable');

  const app = await createAppServer({ projectRepository: repository, dataRoot: root });
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const localApiToken = app.locals.localApiToken as string;
  assert.ok(localApiToken, 'app.locals.localApiToken must be initialized');
  const sameOriginHeaders = {
    Origin: baseUrl,
    'Sec-Fetch-Site': 'same-origin',
    [LOCAL_API_TOKEN_HEADER]: localApiToken,
  };

  // Valid ASCII planId succeeds
  const validCreate = await fetch(`${baseUrl}/api/issue-plans`, {
    method: 'POST',
    headers: { ...sameOriginHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId: project.projectId, planId: 'Issue_2026-01.v1' }),
  });
  assert.equal(validCreate.status, 201);

  // Invalid / malicious planIds are rejected with 400
  for (const badPlanId of [
    'bad"; filename="x.html',
    'bad\r\nX-Evil: 1',
    '../traversal',
    'contains spaces',
    'a'.repeat(129),
  ]) {
    const res = await fetch(`${baseUrl}/api/issue-plans`, {
      method: 'POST',
      headers: { ...sameOriginHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: project.projectId, planId: badPlanId }),
    });
    assert.equal(res.status, 400, `expected 400 for invalid planId: ${JSON.stringify(badPlanId)}`);
  }

  // Exporting legacy malicious planId succeeds without ERR_INVALID_CHAR and sanitizes Content-Disposition
  const exported = await fetch(`${baseUrl}/api/issue-plans/${encodeURIComponent(legacyMaliciousPlanId)}/export`, {
    headers: sameOriginHeaders,
  });
  assert.equal(exported.status, 200);
  assert.equal(exported.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(exported.headers.get('content-security-policy'), "default-src 'none'; sandbox");
  assert.equal(exported.headers.get('x-injected'), null);
  const disposition = exported.headers.get('content-disposition') ?? '';
  assert.match(disposition, /^attachment; filename="issue-plan-[A-Za-z0-9._-]+-v1-[a-f0-9]{10}\.json"$/);
  const exportedBody = await exported.json() as { issuePlan: { planId: string } };
  assert.equal(exportedBody.issuePlan.planId, legacyMaliciousPlanId);
});

// ---------------------------------------------------------------------------
// 5. Shared ZIP Loader & IDML .rels XXE Hardening
// ---------------------------------------------------------------------------

function locateZipEocd(buffer: Buffer): { eocdOffset: number; cdOffset: number; cdSize: number; totalEntries: number } {
  const minEocdOffset = Math.max(0, buffer.byteLength - 65557);
  for (let i = buffer.byteLength - 22; i >= minEocdOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      return {
        eocdOffset: i,
        totalEntries: buffer.readUInt16LE(i + 10),
        cdSize: buffer.readUInt32LE(i + 12),
        cdOffset: buffer.readUInt32LE(i + 16),
      };
    }
  }
  throw new Error('EOCD not found in test fixture');
}

const TEST_IDML_ZIP_LIMITS: ZipSecurityLimits = {
  archiveLabel: 'IDML',
  maxCompressedBytes: 10 * 1024 * 1024,
  maxUncompressedBytes: 20 * 1024 * 1024,
  maxSingleEntryUncompressedBytes: 10 * 1024 * 1024,
  maxEntries: 500,
  maxCompressionRatio: 120,
};

const TEST_DOCX_ZIP_LIMITS: ZipSecurityLimits = {
  ...TEST_IDML_ZIP_LIMITS,
  archiveLabel: 'DOCX',
};

test('ZIP loader rejects duplicate Central Directory entry names pre-decompression', async () => {
  const zip = new JSZip();
  zip.file('Stories/Story_1.xml', '<Story Self="s1">benign</Story>');
  zip.file('Stories/Story_2.xml', '<Story Self="s1">tampered</Story>');
  const baseBuffer = await zip.generateAsync({ type: 'nodebuffer' });

  // Mutate the second Central Directory entry name to collide with the first
  const duplicateBuffer = Buffer.from(baseBuffer);
  const { cdOffset, cdSize } = locateZipEocd(duplicateBuffer);
  const cdSlice = duplicateBuffer.subarray(cdOffset, cdOffset + cdSize);
  const secondNameIdx = cdSlice.indexOf('Stories/Story_2.xml');
  assert.ok(secondNameIdx >= 0, 'second entry name must exist in Central Directory');
  duplicateBuffer.write('Stories/Story_1.xml', cdOffset + secondNameIdx, 'utf8');

  assert.throws(
    () => inspectRawZipCentralDirectory(duplicateBuffer, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(duplicateBuffer, TEST_DOCX_ZIP_LIMITS),
    /BOZUK_DOCX_ARSIVI/,
  );
});

test('ZIP loader rejects corrupted Central Directory signatures, truncated counts, trailing bytes, out-of-bounds headers, and ZIP64 sentinels', async () => {
  const zip = new JSZip();
  zip.file('designmap.xml', '<Document DOMVersion="19.0" Self="d"/>');
  zip.file('Stories/Story_a.xml', '<Story Self="a"/>');
  const baseBuffer = await zip.generateAsync({ type: 'nodebuffer' });
  const { eocdOffset, cdOffset, totalEntries } = locateZipEocd(baseBuffer);
  assert.ok(totalEntries >= 2, 'fixture must contain at least 2 entries');

  // 1. Bad Central Directory signature on second entry (previously silently broke out of loop)
  const firstFileNameLen = baseBuffer.readUInt16LE(cdOffset + 28);
  const firstExtraLen = baseBuffer.readUInt16LE(cdOffset + 30);
  const firstCommentLen = baseBuffer.readUInt16LE(cdOffset + 32);
  const secondHeaderOffset = cdOffset + 46 + firstFileNameLen + firstExtraLen + firstCommentLen;
  const badSigBuffer = Buffer.from(baseBuffer);
  badSigBuffer.writeUInt32LE(0xdeadbeef, secondHeaderOffset);
  assert.throws(
    () => inspectRawZipCentralDirectory(badSigBuffer, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );

  // 2. Truncated entry count: EOCD declares more entries than present in Central Directory
  const truncatedCountBuffer = Buffer.from(baseBuffer);
  truncatedCountBuffer.writeUInt16LE(totalEntries + 1, eocdOffset + 10);
  assert.throws(
    () => inspectRawZipCentralDirectory(truncatedCountBuffer, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );

  // 3. Trailing bytes / uninspected entries: EOCD declares fewer entries than Central Directory size holds
  const trailingBytesBuffer = Buffer.from(baseBuffer);
  trailingBytesBuffer.writeUInt16LE(totalEntries - 1, eocdOffset + 10);
  assert.throws(
    () => inspectRawZipCentralDirectory(trailingBytesBuffer, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );

  // 4. Out-of-bounds entry length (extraLen pushes nextOffset past cdOffset + cdSize)
  const badBoundsBuffer = Buffer.from(baseBuffer);
  badBoundsBuffer.writeUInt16LE(0x0400, cdOffset + 30);
  assert.throws(
    () => inspectRawZipCentralDirectory(badBoundsBuffer, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );

  // 5. ZIP64 sentinel headers (0xFFFF disk/entry counts and 0xFFFFFFFF directory bounds)
  const zip64DiskNumberBuffer = Buffer.from(baseBuffer);
  zip64DiskNumberBuffer.writeUInt16LE(0xffff, eocdOffset + 4);
  assert.throws(
    () => inspectRawZipCentralDirectory(zip64DiskNumberBuffer, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI.*ZIP64/,
  );

  const zip64CdStartDiskBuffer = Buffer.from(baseBuffer);
  zip64CdStartDiskBuffer.writeUInt16LE(0xffff, eocdOffset + 6);
  assert.throws(
    () => inspectRawZipCentralDirectory(zip64CdStartDiskBuffer, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI.*ZIP64/,
  );

  const zip64EntriesOnDiskBuffer = Buffer.from(baseBuffer);
  zip64EntriesOnDiskBuffer.writeUInt16LE(0xffff, eocdOffset + 8);
  assert.throws(
    () => inspectRawZipCentralDirectory(zip64EntriesOnDiskBuffer, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI.*ZIP64/,
  );

  const zip64EntriesBuffer = Buffer.from(baseBuffer);
  zip64EntriesBuffer.writeUInt16LE(0xffff, eocdOffset + 10);
  assert.throws(
    () => inspectRawZipCentralDirectory(zip64EntriesBuffer, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI.*ZIP64/,
  );

  const zip64CdSizeBuffer = Buffer.from(baseBuffer);
  zip64CdSizeBuffer.writeUInt32LE(0xffffffff, eocdOffset + 12);
  assert.throws(
    () => inspectRawZipCentralDirectory(zip64CdSizeBuffer, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI.*ZIP64/,
  );

  const zip64CdOffsetBuffer = Buffer.from(baseBuffer);
  zip64CdOffsetBuffer.writeUInt32LE(0xffffffff, eocdOffset + 16);
  assert.throws(
    () => inspectRawZipCentralDirectory(zip64CdOffsetBuffer, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI.*ZIP64/,
  );
});

test('FW-STITCH-REF-001: ZIP loader enforces single-disk EOCD policy (zero disk numbers and matching entry counts) before JSZip loading', async () => {
  const validIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const validDocx = await buildSyntheticDocxBuffer('simple-article');
  const { eocdOffset: idmlEocdOffset, totalEntries: idmlTotalEntries } = locateZipEocd(validIdml);
  const { eocdOffset: docxEocdOffset, totalEntries: docxTotalEntries } = locateZipEocd(validDocx);
  assert.ok(idmlTotalEntries >= 2, 'valid IDML fixture must contain at least 2 entries');
  assert.ok(docxTotalEntries >= 2, 'valid DOCX fixture must contain at least 2 entries');

  // 1. Nonzero EOCD disk number (offset +4)
  const nonzeroDiskIdml = Buffer.from(validIdml);
  nonzeroDiskIdml.writeUInt16LE(1, idmlEocdOffset + 4);
  assert.throws(
    () => inspectRawZipCentralDirectory(nonzeroDiskIdml, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(nonzeroDiskIdml, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );

  const nonzeroDiskDocx = Buffer.from(validDocx);
  nonzeroDiskDocx.writeUInt16LE(2, docxEocdOffset + 4);
  assert.throws(
    () => inspectRawZipCentralDirectory(nonzeroDiskDocx, TEST_DOCX_ZIP_LIMITS),
    /BOZUK_DOCX_ARSIVI/,
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(nonzeroDiskDocx, TEST_DOCX_ZIP_LIMITS),
    /BOZUK_DOCX_ARSIVI/,
  );

  // 2. Nonzero Central Directory start disk number (offset +6)
  const nonzeroCdStartDiskIdml = Buffer.from(validIdml);
  nonzeroCdStartDiskIdml.writeUInt16LE(1, idmlEocdOffset + 6);
  assert.throws(
    () => inspectRawZipCentralDirectory(nonzeroCdStartDiskIdml, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(nonzeroCdStartDiskIdml, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );

  const nonzeroCdStartDiskDocx = Buffer.from(validDocx);
  nonzeroCdStartDiskDocx.writeUInt16LE(3, docxEocdOffset + 6);
  assert.throws(
    () => inspectRawZipCentralDirectory(nonzeroCdStartDiskDocx, TEST_DOCX_ZIP_LIMITS),
    /BOZUK_DOCX_ARSIVI/,
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(nonzeroCdStartDiskDocx, TEST_DOCX_ZIP_LIMITS),
    /BOZUK_DOCX_ARSIVI/,
  );

  // 3. Inconsistent entries-on-this-disk (offset +8) < declared total entries (offset +10)
  const fewerEntriesOnDiskIdml = Buffer.from(validIdml);
  fewerEntriesOnDiskIdml.writeUInt16LE(idmlTotalEntries - 1, idmlEocdOffset + 8);
  assert.throws(
    () => inspectRawZipCentralDirectory(fewerEntriesOnDiskIdml, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(fewerEntriesOnDiskIdml, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );

  // 4. Inconsistent entries-on-this-disk (offset +8) > declared total entries (offset +10)
  const moreEntriesOnDiskDocx = Buffer.from(validDocx);
  moreEntriesOnDiskDocx.writeUInt16LE(docxTotalEntries + 1, docxEocdOffset + 8);
  assert.throws(
    () => inspectRawZipCentralDirectory(moreEntriesOnDiskDocx, TEST_DOCX_ZIP_LIMITS),
    /BOZUK_DOCX_ARSIVI/,
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(moreEntriesOnDiskDocx, TEST_DOCX_ZIP_LIMITS),
    /BOZUK_DOCX_ARSIVI/,
  );

  // 5. Post-loop Central Directory integrity still rejects when both EOCD counts match each other but disagree with actual CD records
  const matchingMismatchIdml = Buffer.from(validIdml);
  matchingMismatchIdml.writeUInt16LE(idmlTotalEntries - 1, idmlEocdOffset + 8);
  matchingMismatchIdml.writeUInt16LE(idmlTotalEntries - 1, idmlEocdOffset + 10);
  assert.throws(
    () => inspectRawZipCentralDirectory(matchingMismatchIdml, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );

  // 6. Positive: ordinary single-disk IDML and DOCX archives remain accepted
  const multipageIdml = await buildSyntheticIdmlBuffer('turkish-multipage-base');
  const multipageDocx = await buildSyntheticDocxBuffer('turkish-multipage-article');
  assert.doesNotThrow(() => inspectRawZipCentralDirectory(validIdml, TEST_IDML_ZIP_LIMITS));
  assert.doesNotThrow(() => inspectRawZipCentralDirectory(validDocx, TEST_DOCX_ZIP_LIMITS));
  assert.doesNotThrow(() => inspectRawZipCentralDirectory(multipageIdml, TEST_IDML_ZIP_LIMITS));
  assert.doesNotThrow(() => inspectRawZipCentralDirectory(multipageDocx, TEST_DOCX_ZIP_LIMITS));
  const loadedMultipageIdml = await loadAndValidateZipArchive(multipageIdml, TEST_IDML_ZIP_LIMITS);
  const loadedMultipageDocx = await loadAndValidateZipArchive(multipageDocx, TEST_DOCX_ZIP_LIMITS);
  assert.ok(loadedMultipageIdml.entries.has('designmap.xml'));
  assert.ok(loadedMultipageDocx.entries.has('word/document.xml'));
});

test('inspectIdmlBuffer rejects DOCTYPE/ENTITY declarations in .rels and case-variant .RELS/.XML entries while accepting valid IDML/DOCX fixtures', async () => {
  const validIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const validDocx = await buildSyntheticDocxBuffer('simple-article');

  // Positive: valid IDML and DOCX fixtures pass Central Directory, loader, and IDML inspector
  assert.doesNotThrow(() => inspectRawZipCentralDirectory(validIdml, TEST_IDML_ZIP_LIMITS));
  assert.doesNotThrow(() => inspectRawZipCentralDirectory(validDocx, TEST_DOCX_ZIP_LIMITS));
  const loadedIdml = await loadAndValidateZipArchive(validIdml, TEST_IDML_ZIP_LIMITS);
  const loadedDocx = await loadAndValidateZipArchive(validDocx, TEST_DOCX_ZIP_LIMITS);
  assert.ok(loadedIdml.entries.has('designmap.xml'));
  assert.ok(loadedDocx.entries.has('word/document.xml'));

  // Positive: benign .rels entry inside an IDML archive is accepted
  const benignRelsZip = await JSZip.loadAsync(validIdml);
  benignRelsZip.file('Resources/links.rels', '<?xml version="1.0"?><Relationships/>');
  const benignReport = await inspectIdmlBuffer(await benignRelsZip.generateAsync({ type: 'nodebuffer' }), {
    fileId: 'benign-rels',
    fileName: 'benign-rels.idml',
  });
  assert.equal(benignReport.status, 'parsed');

  // Negative: DOCTYPE / ENTITY declarations in .rels, uppercase .RELS, and uppercase .XML must fail with GUVENLIK_IHLALI_XXE
  const xxePayload = '<!DOCTYPE Relationships [<!ENTITY unsafe "synthetic">]><Relationships/>';
  for (const entryPath of ['Resources/links.rels', 'Resources/LINKS.RELS', 'Resources/CUSTOM.XML']) {
    const evilZip = await JSZip.loadAsync(validIdml);
    evilZip.file(entryPath, xxePayload);
    const evilBuffer = await evilZip.generateAsync({ type: 'nodebuffer' });
    await assert.rejects(
      () => inspectIdmlBuffer(evilBuffer, { fileId: `xxe-${entryPath}`, fileName: 'xxe.idml' }),
      /GUVENLIK_IHLALI_XXE/,
    );
  }
});

test('ZIP loader rejects decoy EOCD comments, trailing bytes, and Central Directory ranges overlapping or passing eocdOffset', async () => {
  const validIdml = await buildSyntheticIdmlBuffer('minimal-valid');
  const { eocdOffset, cdOffset, cdSize } = locateZipEocd(validIdml);

  // 1. Trailing bytes appended after EOCD without matching commentLen
  const trailingBytes = Buffer.concat([validIdml, Buffer.from('trailing')]);
  assert.throws(
    () => inspectRawZipCentralDirectory(trailingBytes, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(trailingBytes, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );

  // 2. Decoy EOCD signature embedded inside a ZIP archive comment (unaligned decoy)
  const unalignedDecoyComment = Buffer.concat([
    Buffer.from('comment-prefix-'),
    Buffer.from([0x50, 0x4b, 0x05, 0x06]),
    Buffer.alloc(24, 0),
  ]);
  const withUnalignedDecoy = Buffer.concat([validIdml, unalignedDecoyComment]);
  withUnalignedDecoy.writeUInt16LE(unalignedDecoyComment.byteLength, eocdOffset + 20);
  assert.throws(
    () => inspectRawZipCentralDirectory(withUnalignedDecoy, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(withUnalignedDecoy, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );

  // 3. Aligned forged EOCD record appended inside a ZIP archive comment (commentLen=0 on forged EOCD)
  const forgedEocd = Buffer.alloc(22, 0);
  forgedEocd.writeUInt32LE(0x06054b50, 0);
  forgedEocd.writeUInt16LE(1, 8);
  forgedEocd.writeUInt16LE(1, 10);
  forgedEocd.writeUInt32LE(cdSize, 12);
  forgedEocd.writeUInt32LE(cdOffset, 16);
  forgedEocd.writeUInt16LE(0, 20);
  const withAlignedDecoy = Buffer.concat([validIdml, forgedEocd]);
  withAlignedDecoy.writeUInt16LE(forgedEocd.byteLength, eocdOffset + 20);
  assert.throws(
    () => inspectRawZipCentralDirectory(withAlignedDecoy, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(withAlignedDecoy, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );

  // 4. Central Directory extending past eocdOffset (cdOffset + cdSize > eocdOffset, still <= buffer.byteLength)
  const normalComment = Buffer.from('benign-archive-comment-padding-1234', 'utf8');
  const withComment = Buffer.concat([validIdml, normalComment]);
  withComment.writeUInt16LE(normalComment.byteLength, eocdOffset + 20);
  // Sanity: a benign comment without decoy EOCD bytes is accepted
  assert.doesNotThrow(() => inspectRawZipCentralDirectory(withComment, TEST_IDML_ZIP_LIMITS));
  // Now expand cdSize so cdOffset + cdSize overlaps into EOCD/comment while remaining <= buffer.byteLength
  const overlappingCd = Buffer.from(withComment);
  overlappingCd.writeUInt32LE(cdSize + 4, eocdOffset + 12);
  assert.throws(
    () => inspectRawZipCentralDirectory(overlappingCd, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(overlappingCd, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );
});

test('ZIP loader validates Local File Header parity and streaming CRC-32 for IDML and DOCX archives', async () => {
  const zip = new JSZip();
  zip.file('designmap.xml', '<Document DOMVersion="19.0" Self="d"/>', { compression: 'STORE' });
  zip.file('Stories/Story_1.xml', '<Story Self="s1">Merhaba FolioWeave Tipografi</Story>', {
    compression: 'DEFLATE',
  });
  const baseBuffer = await zip.generateAsync({ type: 'nodebuffer' });
  const manifest = inspectRawZipCentralDirectory(baseBuffer, TEST_IDML_ZIP_LIMITS);

  // Verify typed Central Directory manifest fields
  const storedEntry = manifest.find((entry) => entry.path === 'designmap.xml');
  const deflatedEntry = manifest.find((entry) => entry.path === 'Stories/Story_1.xml');
  const dirEntry = manifest.find((entry) => entry.path === 'Stories/');
  assert.ok(storedEntry && deflatedEntry && dirEntry);
  assert.equal(storedEntry.isDirectory, false);
  assert.equal(storedEntry.compressionMethod, 0);
  assert.equal(deflatedEntry.isDirectory, false);
  assert.equal(deflatedEntry.compressionMethod, 8);
  assert.equal(dirEntry.isDirectory, true);
  assert.equal(dirEntry.uncompressedSize, 0);

  // 1. Corrupt stored entry payload bytes -> streaming CRC-32 mismatch inside loadAndValidateZipArchive
  const lfhNameLen = baseBuffer.readUInt16LE(storedEntry.localHeaderOffset + 26);
  const lfhExtraLen = baseBuffer.readUInt16LE(storedEntry.localHeaderOffset + 28);
  const storedDataOffset = storedEntry.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
  const badCrcStored = Buffer.from(baseBuffer);
  badCrcStored[storedDataOffset] = badCrcStored[storedDataOffset]! ^ 0x01;
  await assert.rejects(
    () => loadAndValidateZipArchive(badCrcStored, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI.*CRC-32/,
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(badCrcStored, TEST_DOCX_ZIP_LIMITS),
    /BOZUK_DOCX_ARSIVI.*CRC-32/,
  );

  // 2. Corrupt LFH signature
  const badLfhSig = Buffer.from(baseBuffer);
  badLfhSig.writeUInt32LE(0xdeadbeef, storedEntry.localHeaderOffset);
  assert.throws(
    () => inspectRawZipCentralDirectory(badLfhSig, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );

  // 3. LFH filename divergence (same length, different UTF-8 name)
  const badLfhName = Buffer.from(baseBuffer);
  badLfhName.write('designmaX.xml', storedEntry.localHeaderOffset + 30, 'utf8');
  assert.throws(
    () => inspectRawZipCentralDirectory(badLfhName, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(badLfhName, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );

  // 4. LFH compression method divergence
  const badLfhMethod = Buffer.from(baseBuffer);
  badLfhMethod.writeUInt16LE(8, storedEntry.localHeaderOffset + 8);
  assert.throws(
    () => inspectRawZipCentralDirectory(badLfhMethod, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );

  // 5. LFH CRC-32 divergence when data-descriptor bit 3 is unset
  const badLfhCrc = Buffer.from(baseBuffer);
  badLfhCrc.writeUInt32LE((storedEntry.crc32 ^ 0xffffffff) >>> 0, storedEntry.localHeaderOffset + 14);
  assert.throws(
    () => inspectRawZipCentralDirectory(badLfhCrc, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );

  // 6. LFH data-descriptor bit 3 mismatch against CD
  const badLfhBit3 = Buffer.from(baseBuffer);
  badLfhBit3.writeUInt16LE(storedEntry.generalPurposeBitFlag | 0x0008, storedEntry.localHeaderOffset + 6);
  assert.throws(
    () => inspectRawZipCentralDirectory(badLfhBit3, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );
});

test('ZIP loader rejects empty path segments, file entries ending with /, and case-colliding duplicates while allowing valid zero-byte directory entries', async () => {
  // Direct unit checks on isUnsafeArchivePath
  assert.equal(isUnsafeArchivePath('Stories//Story_1.xml'), true);
  assert.equal(isUnsafeArchivePath('Stories/Story_1.xml/'), true);
  assert.equal(isUnsafeArchivePath('Stories/'), true);
  assert.equal(isUnsafeArchivePath('Stories/', { allowDirectoryTrailingSlash: true }), false);
  assert.equal(isUnsafeArchivePath('Stories//', { allowDirectoryTrailingSlash: true }), true);
  assert.equal(isUnsafeArchivePath('/', { allowDirectoryTrailingSlash: true }), true);
  assert.equal(isUnsafeArchivePath('Stories/Story_1.xml'), false);

  // 1. Archive containing empty segment Stories//Story_1.xml
  const emptySegZip = new JSZip();
  emptySegZip.file('Stories/X/Story_1.xml', '<Story Self="s1"/>', { createFolders: false });
  const emptySegBuf = Buffer.from(await emptySegZip.generateAsync({ type: 'nodebuffer' }));
  // Replace "Stories/X/Story_1.xml" -> "Stories///Story_1.xml" (same byte length 21) in both LFH and CD
  let idx = emptySegBuf.indexOf('Stories/X/Story_1.xml');
  while (idx !== -1) {
    emptySegBuf.write('Stories///Story_1.xml', idx, 'utf8');
    idx = emptySegBuf.indexOf('Stories/X/Story_1.xml', idx + 1);
  }
  assert.throws(
    () => inspectRawZipCentralDirectory(emptySegBuf, TEST_IDML_ZIP_LIMITS),
    /GUVENSIZ_ARSIV_YOLU/,
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(emptySegBuf, TEST_DOCX_ZIP_LIMITS),
    /GUVENSIZ_ARSIV_YOLU/,
  );

  // 2. Archive containing a non-directory file entry ending with '/'
  const trailingSlashZip = new JSZip();
  trailingSlashZip.file('Stories/Story_1.xmlx', '<Story Self="s1">payload</Story>', {
    createFolders: false,
  });
  const trailingSlashBuf = Buffer.from(await trailingSlashZip.generateAsync({ type: 'nodebuffer' }));
  let tIdx = trailingSlashBuf.indexOf('Stories/Story_1.xmlx');
  while (tIdx !== -1) {
    trailingSlashBuf.write('Stories/Story_1.xml/', tIdx, 'utf8');
    tIdx = trailingSlashBuf.indexOf('Stories/Story_1.xmlx', tIdx + 1);
  }
  assert.throws(
    () => inspectRawZipCentralDirectory(trailingSlashBuf, TEST_IDML_ZIP_LIMITS),
    /GUVENSIZ_ARSIV_YOLU/,
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(trailingSlashBuf, TEST_DOCX_ZIP_LIMITS),
    /GUVENSIZ_ARSIV_YOLU/,
  );

  // 3. Archive containing case-colliding entries (Stories/Story_1.xml and stories/story_1.xml)
  const caseZip = new JSZip();
  caseZip.file('Stories/Story_1.xml', '<Story Self="s1">first</Story>', { createFolders: false });
  caseZip.file('stories/story_1.xml', '<Story Self="s1">second</Story>', { createFolders: false });
  const caseBuf = await caseZip.generateAsync({ type: 'nodebuffer' });
  assert.throws(
    () => inspectRawZipCentralDirectory(caseBuf, TEST_IDML_ZIP_LIMITS),
    /BOZUK_IDML_ARSIVI/,
  );
  await assert.rejects(
    () => loadAndValidateZipArchive(caseBuf, TEST_DOCX_ZIP_LIMITS),
    /BOZUK_DOCX_ARSIVI/,
  );

  // 4. Positive: archive with valid zero-byte directory entry passes
  const dirZip = new JSZip();
  dirZip.folder('Stories');
  dirZip.file('Stories/Story_1.xml', '<Story Self="s1">ok</Story>');
  const dirBuf = await dirZip.generateAsync({ type: 'nodebuffer' });
  const loaded = await loadAndValidateZipArchive(dirBuf, TEST_IDML_ZIP_LIMITS);
  assert.equal(loaded.entries.size, 1);
  assert.equal(loaded.entries.get('Stories/Story_1.xml')?.buffer.toString('utf8'), '<Story Self="s1">ok</Story>');
});

// ---------------------------------------------------------------------------
// 5. Gated DOCX XML Entity Decoding Hardening
// ---------------------------------------------------------------------------

test('parseSafeDocxXml rejects DOCTYPE/ENTITY/ELEMENT/ATTLIST with GUVENLIK_IHLALI_XXE before parsing and enforces expansion caps', () => {
  const maliciousPayloads = [
    '<!DOCTYPE doc [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:document><w:t>&xxe;</w:t></w:document>',
    '<!ENTITY xxe "boom"><w:document/>',
    '<!ELEMENT w:t (#PCDATA)><w:document/>',
    '<!ATTLIST w:t xml:space CDATA #IMPLIED><w:document/>',
  ];

  for (const payload of maliciousPayloads) {
    assert.throws(
      () => parseSafeDocxXml(payload, 'word/document.xml'),
      /GUVENLIK_IHLALI_XXE/,
    );
  }

  // Excessive entity count hits default maxTotalExpansions (10,000)
  const overDefaultCount = `<w:t>${'&amp;'.repeat(SAFE_DOCX_XML_ENTITY_LIMITS.maxTotalExpansions + 1)}</w:t>`;
  assert.throws(
    () => parseSafeDocxXml(overDefaultCount, 'word/document.xml'),
    /GUVENLIK_IHLALI_XML_ENTITY_LIMIT|expansion count limit exceeded/i,
  );

  // Custom smaller maxExpandedLength cap is enforced
  const overLength = `<w:t>${'&#x1F44B;'.repeat(6)}</w:t>`;
  assert.throws(
    () => parseSafeDocxXml(overLength, 'word/document.xml', { maxExpandedLength: 10 }),
    /GUVENLIK_IHLALI_XML_ENTITY_LIMIT|length limit exceeded/i,
  );

  // Valid bounded payload decodes predefined XML entities and numeric refs, leaves HTML entities raw
  const parsed = parseSafeDocxXml<Array<Record<string, unknown>>>(
    '<w:t>Linotype &amp; Tipo &#8212; &#000000065; &#x00000041; &nbsp;</w:t>',
    'word/document.xml',
  );
  const children = parsed[0]['w:t'] as Array<Record<string, unknown>>;
  assert.equal(children[0]['#text'], 'Linotype & Tipo — A A &nbsp;');
});

test('createBoundedXmlEntityDecoder supports leading zeroes, enforces limits, preserves single-pass/HTML entities, and fails closed on invalid numeric references', () => {
  const decoder = createBoundedXmlEntityDecoder();

  // Long zero-padded decimal and hexadecimal references beyond 7/6 digits
  assert.equal(decoder.decode('&#000000065;'), 'A');
  assert.equal(decoder.decode('&#x00000041;'), 'A');
  assert.equal(decoder.decode(`&#${'0'.repeat(64)}8212;`), '—');
  assert.equal(decoder.decode(`&#x${'0'.repeat(64)}1F4D6;`), '📖');
  assert.equal(decoder.decode('&#0000001114111;'), String.fromCodePoint(0x10ffff));
  assert.equal(decoder.decode('&#x00000010FFFF;'), String.fromCodePoint(0x10ffff));
  assert.equal(decoder.decode('&#000000009;&#000000010;&#x0000000d;'), '\t\n\r');

  // HTML named entities stay untouched and single-pass decoding never re-parses &amp;#...;
  assert.equal(
    decoder.decode('&nbsp; &mdash; &amp;#000000065; &amp;#x00000041; &amp;#x110000; &amp;#; &amp;amp;'),
    '&nbsp; &mdash; &#000000065; &#x00000041; &#x110000; &#; &amp;',
  );

  // Malformed, out-of-range, oversized, surrogate, and XML 1.0-illegal numeric references fail closed
  const invalidNumericRefs = [
    '&#;',
    '&#x;',
    '&#xZZ;',
    '&#X41;',
    '&#-65;',
    '&#12a;',
    '&#65',
    '&#x41',
    '&#0;',
    '&#00000000;',
    '&#x0;',
    '&#x00000000;',
    '&#x0B;',
    '&#x0C;',
    '&#x1F;',
    '&#xD800;',
    '&#x000000D800;',
    '&#xDFFF;',
    '&#55296;',
    '&#xFFFE;',
    '&#xFFFF;',
    '&#1114112;',
    '&#000000001114112;',
    '&#x110000;',
    '&#x000000110000;',
    '&#99999999;',
    `&#${'9'.repeat(128)};`,
    `&#x${'F'.repeat(128)};`,
  ];

  for (const invalidRef of invalidNumericRefs) {
    assert.throws(
      () => createBoundedXmlEntityDecoder().decode(`metin ${invalidRef} son`),
      /GUVENLIK_IHLALI_XML_NUMERIC_ENTITY/,
      `expected decoder to fail closed for ${invalidRef}`,
    );
    assert.throws(
      () => parseSafeDocxXml(`<w:t>${invalidRef}</w:t>`, 'word/document.xml'),
      /GUVENLIK_IHLALI_XML_NUMERIC_ENTITY/,
      `expected parseSafeDocxXml to fail closed for ${invalidRef}`,
    );
  }

  // Expansion-count and expanded-length limits still apply to zero-padded numeric references
  const countBounded = createBoundedXmlEntityDecoder({ maxTotalExpansions: 2 });
  assert.equal(countBounded.decode('&#000000065;&#x00000042;'), 'AB');
  assert.throws(
    () => countBounded.decode('&#000000067;'),
    /GUVENLIK_IHLALI_XML_ENTITY_LIMIT/,
  );

  const lengthBounded = createBoundedXmlEntityDecoder({ maxExpandedLength: 3 });
  assert.equal(lengthBounded.decode('&#x0000001F4D6;'), '📖'); // UTF-16 length 2
  assert.throws(
    () => lengthBounded.decode('&#x0000001F4D6;'), // cumulative length 4 > 3
    /GUVENLIK_IHLALI_XML_ENTITY_LIMIT/,
  );
});
