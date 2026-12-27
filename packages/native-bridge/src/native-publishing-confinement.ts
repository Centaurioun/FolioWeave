import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  COORDINATED_HOST_LOCK_PATH,
  resolveMachineWideLockFilePath,
} from './durable-host-lock.ts';

const SAFE_RUN_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function assertValidRunId(runId: string): void {
  if (
    typeof runId !== 'string' ||
    !SAFE_RUN_ID_REGEX.test(runId) ||
    runId.includes('..')
  ) {
    throw new Error(
      `PUBLISHING_RUN_ID_INVALID: runId must match ${SAFE_RUN_ID_REGEX.source} and contain no traversal or separator characters`,
    );
  }
}

export async function assertPrivateNonSymlinkDirectory(dirPath: string, errorCode: string): Promise<void> {
  const st = await lstat(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`${errorCode}: directory must exist, be a real directory, and not be a symlink (${dirPath})`);
  }
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (currentUid !== null && st.uid !== currentUid) {
    throw new Error(`${errorCode}: directory must be owned by the current user (${dirPath})`);
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error(`${errorCode}: directory permissions must not allow group/other access (${dirPath})`);
  }
}

async function isAllowedSystemDirSymlink(candidatePath: string, uid: number): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  const expectedTarget =
    candidatePath === '/tmp' ? '/private/tmp' :
    candidatePath === '/var' ? '/private/var' :
    null;
  if (!expectedTarget) return false;
  if (typeof process.getuid === 'function' && uid !== 0) return false;
  const resolved = await realpath(candidatePath).catch(() => null);
  return resolved === expectedTarget;
}

export async function assertNoSymlinkAncestors(dirPath: string, errorCode: string): Promise<void> {
  const resolved = path.resolve(dirPath);
  const { root } = path.parse(resolved);
  const relative = path.relative(root, resolved);
  if (!relative) return;
  let current = root;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    const st = await lstat(current).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (!st) break;
    if (st.isSymbolicLink() && !(await isAllowedSystemDirSymlink(current, st.uid))) {
      throw new Error(`${errorCode}: symlink ancestor is forbidden (${current})`);
    }
  }
}

export async function resolveConfinedOutputPath(
  workspaceRoot: string,
  outputDir: string | undefined,
  runId: string,
  authorizedOutputRoot?: string,
): Promise<{ canonicalAuthorizedRoot: string; targetDir: string; rel: string; usingDefaultPublishingRoot: boolean }> {
  assertValidRunId(runId);
  const resolvedWorkspace = await realpath(path.resolve(workspaceRoot));
  let canonicalAuthorizedRoot: string;
  let usingDefaultPublishingRoot = false;
  if (authorizedOutputRoot) {
    const resolvedAuth = path.resolve(authorizedOutputRoot);
    const existingAuth = await lstat(resolvedAuth).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null;
      throw err;
    });
    if (existingAuth) {
      await assertPrivateNonSymlinkDirectory(resolvedAuth, 'PUBLISHING_DIR_UNSAFE');
    }
    canonicalAuthorizedRoot = existingAuth ? await realpath(resolvedAuth) : resolvedAuth;
  } else {
    usingDefaultPublishingRoot = true;
    canonicalAuthorizedRoot = path.join(resolvedWorkspace, '.local', 'artifacts', 'publishing');
  }

  const targetDir = outputDir
    ? path.resolve(outputDir)
    : path.join(canonicalAuthorizedRoot, runId);
  const rel = path.relative(canonicalAuthorizedRoot, targetDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `PUBLISHING_DIR_OUT_OF_BOUNDS: target output directory (${targetDir}) must be strictly inside authorized publishing root (${canonicalAuthorizedRoot})`,
    );
  }
  return { canonicalAuthorizedRoot, targetDir, rel, usingDefaultPublishingRoot };
}

async function rollbackCreatedClaims(
  createdClaims: ReadonlyArray<{ claimPath: string; dev: number; ino: number; requestDigest: string }>,
): Promise<void> {
  for (let i = createdClaims.length - 1; i >= 0; i -= 1) {
    const entry = createdClaims[i];
    try {
      const lst = await lstat(entry.claimPath);
      if (
        lst.isSymbolicLink() ||
        !lst.isFile() ||
        Number(lst.dev) !== entry.dev ||
        Number(lst.ino) !== entry.ino ||
        lst.nlink !== 1
      ) {
        continue;
      }
      const fh = await open(entry.claimPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      try {
        const fst = await fh.stat();
        if (Number(fst.dev) !== entry.dev || Number(fst.ino) !== entry.ino || fst.nlink !== 1) {
          continue;
        }
        const raw = await fh.readFile('utf8');
        const parsed = JSON.parse(raw) as { requestDigest?: unknown };
        if (parsed.requestDigest !== entry.requestDigest) {
          continue;
        }
      } finally {
        await fh.close();
      }
      await unlink(entry.claimPath);
    } catch {
      // Never mask the original claim failure with a best-effort rollback error.
    }
  }
}

export async function claimDurableNativeInvocation(
  jobId: string,
  operationId: string,
  requestDigest: string,
  coordinated = false,
  lockFilePath?: string,
): Promise<void> {
  const lockDirectoryPath = path.dirname(
    coordinated ? COORDINATED_HOST_LOCK_PATH : (lockFilePath ?? resolveMachineWideLockFilePath()),
  );
  await assertNoSymlinkAncestors(lockDirectoryPath, 'NATIVE_JOB_CLAIM_STORE_UNSAFE');
  await mkdir(lockDirectoryPath, { recursive: true, mode: 0o700 });
  await assertPrivateNonSymlinkDirectory(lockDirectoryPath, 'NATIVE_JOB_CLAIM_STORE_UNSAFE');

  const claimsDirectoryPath = path.join(lockDirectoryPath, 'native-job-claims');
  await mkdir(claimsDirectoryPath, { recursive: true, mode: 0o700 });
  await assertPrivateNonSymlinkDirectory(claimsDirectoryPath, 'NATIVE_JOB_CLAIM_STORE_UNSAFE');

  const createdClaims: Array<{ claimPath: string; dev: number; ino: number; requestDigest: string }> = [];
  try {
    for (const [claimType, claimValue] of [['job', jobId], ['approval', operationId]] as const) {
      const claimPath = path.join(claimsDirectoryPath, `${claimType}-${createHash('sha256').update(claimValue).digest('hex')}.json`);
      let handle: Awaited<ReturnType<typeof open>>;
      try {
        handle = await open(
          claimPath,
          fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW ?? 0),
          0o600,
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
          throw new Error(`NATIVE_JOB_REPLAY_REFUSED: durable ${claimType} claim already exists`);
        }
        throw error;
      }
      try {
        await handle.writeFile(`${JSON.stringify({ claimType, claimValue, requestDigest, claimedAt: new Date().toISOString() })}\n`, 'utf8');
        await handle.sync();
        const st = await handle.stat();
        createdClaims.push({
          claimPath,
          dev: Number(st.dev),
          ino: Number(st.ino),
          requestDigest,
        });
      } finally {
        await handle.close();
      }
      const directory = await open(claimsDirectoryPath, fsConstants.O_RDONLY);
      try { await directory.sync(); } finally { await directory.close(); }
    }
  } catch (error) {
    if (createdClaims.length > 0) {
      await rollbackCreatedClaims(createdClaims);
    }
    throw error;
  }
}

export async function ensureSafePublishingDirectory(
  workspaceRoot: string,
  outputDir?: string,
  runId?: string,
  authorizedOutputRoot?: string,
): Promise<string> {
  const effectiveRunId = runId ?? `publish-${Date.now().toString(16)}-${randomUUID().slice(0, 8)}`;
  const { canonicalAuthorizedRoot, targetDir, rel, usingDefaultPublishingRoot } = await resolveConfinedOutputPath(
    workspaceRoot,
    outputDir,
    effectiveRunId,
    authorizedOutputRoot,
  );

  const resolvedRoot = await realpath(path.resolve(workspaceRoot));
  if (usingDefaultPublishingRoot) {
    const ancestors = [
      path.join(resolvedRoot, '.local'),
      path.join(resolvedRoot, '.local', 'artifacts'),
      canonicalAuthorizedRoot,
    ];
    for (const dir of ancestors) {
      await mkdir(dir, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
        if (err?.code !== 'EEXIST') throw err;
      });
      await assertPrivateNonSymlinkDirectory(dir, 'PUBLISHING_DIR_UNSAFE');
    }
  } else {
    await assertNoSymlinkAncestors(canonicalAuthorizedRoot, 'PUBLISHING_DIR_UNSAFE');
    await mkdir(canonicalAuthorizedRoot, { recursive: true, mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
      if (err?.code !== 'EEXIST') throw err;
    });
    await assertPrivateNonSymlinkDirectory(canonicalAuthorizedRoot, 'PUBLISHING_DIR_UNSAFE');
  }

  let current = canonicalAuthorizedRoot;
  for (const segment of rel.split(path.sep)) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      throw new Error(`PUBLISHING_DIR_OUT_OF_BOUNDS: traversal segment rejected in output directory (${targetDir})`);
    }
    current = path.join(current, segment);
    await mkdir(current, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
      if (err?.code !== 'EEXIST') throw err;
    });
    await assertPrivateNonSymlinkDirectory(current, 'PUBLISHING_DIR_UNSAFE');
  }

  const canonicalTarget = await realpath(targetDir);
  if (canonicalTarget !== targetDir) {
    throw new Error(`PUBLISHING_DIR_UNSAFE: target directory resolved through a symlink or alias (${targetDir} -> ${canonicalTarget})`);
  }
  const canonicalRel = path.relative(canonicalAuthorizedRoot, canonicalTarget);
  if (!canonicalRel || canonicalRel.startsWith('..') || path.isAbsolute(canonicalRel)) {
    throw new Error(`PUBLISHING_DIR_OUT_OF_BOUNDS: canonical target directory escaped authorized publishing root (${canonicalTarget})`);
  }
  return canonicalTarget;
}
