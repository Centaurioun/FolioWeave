import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readlinkSync, readSync, readdirSync, realpathSync, writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';

export type R67ReceiptCode = 'PASS' | 'PREFLIGHT_FAILED' | 'PROBE_FAILED' | 'CLEANUP_FAILED' | 'UNKNOWN_OUTCOME';
export type R67Receipt = { outcome: 'passed' | 'failed' | 'uncertain'; code: R67ReceiptCode };
export type R67ClaimOptions = { repoPath: string; head: string; tree: string; author: string };

const hex40 = /^[a-f0-9]{40}$/;
const hex64 = /^[a-f0-9]{64}$/;
const identity = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const fail = (code: string): never => { throw new Error('R67_RESERVATION_' + code); };
const uid = () => {
  if (typeof process.getuid !== 'function') return fail('UNSUPPORTED_OWNER');
  return process.getuid();
};
function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}
function validReceipt(value: unknown): value is R67Receipt {
  if (!exact(value, ['outcome', 'code'])) return false;
  return (value.outcome === 'passed' && value.code === 'PASS') ||
    (value.outcome === 'failed' && (value.code === 'PREFLIGHT_FAILED' || value.code === 'PROBE_FAILED')) ||
    (value.outcome === 'uncertain' && (value.code === 'CLEANUP_FAILED' || value.code === 'UNKNOWN_OUTCOME'));
}
function syncDir(dir: string) {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function checkDir(dir: string, privateMode: boolean) {
  if (!path.isAbsolute(dir) || realpathSync(dir) !== dir) fail('UNSAFE_DIRECTORY');
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== uid() || (privateMode ? (st.mode & 0o777) !== 0o700 : (st.mode & 0o022) !== 0)) {
    fail('UNSAFE_DIRECTORY');
  }
}
function ensureRoot(root: string) {
  const parent = path.dirname(root);
  checkDir(parent, false);
  try {
    mkdirSync(root, { mode: 0o700 });
    syncDir(parent);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  checkDir(root, true);
}
function readPrivate(root: string, name: string): { value: Record<string, unknown>; digest: string } | undefined {
  checkDir(root, true);
  const file = path.join(root, name);
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const st = fstatSync(fd);
    const ls = lstatSync(file);
    if (!st.isFile() || st.uid !== uid() || (st.mode & 0o777) !== 0o600 || st.nlink !== 1 ||
        st.size < 1 || st.size > 8192 || st.dev !== ls.dev || st.ino !== ls.ino || !ls.isFile()) fail('UNSAFE_FILE');
    const data = readFileSync(fd);
    if (data.length !== st.size) fail('FILE_CHANGED');
    const value: unknown = JSON.parse(data.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('INVALID_RECORD');
    return { value: value as Record<string, unknown>, digest: sha(data) };
  } finally { closeSync(fd); }
}
function writeOnce(root: string, name: string, value: object) {
  checkDir(root, true);
  const data = Buffer.from(JSON.stringify(value) + '\n');
  if (data.length > 8192) fail('RECORD_TOO_LARGE');
  const fd = openSync(path.join(root, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  // A partially written or unsynced file is never removed. Recovery must fail closed.
  syncDir(root);
  return sha(data);
}
function verifyRepo(options: R67ClaimOptions, root: string) {
  const { repoPath, head, tree, author } = options;
  if (typeof repoPath !== 'string' || !path.isAbsolute(repoPath) || realpathSync(repoPath) !== repoPath ||
      !hex40.test(head) || !hex40.test(tree) || !identity.test(author)) fail('INVALID_IDENTITY');
  const rel = path.relative(repoPath, root);
  if (!rel || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))) fail('ROOT_IN_REPOSITORY');
  const git = (...args: string[]) => execFileSync('/usr/bin/git', [
    '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args,
  ], { cwd: repoPath, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: {
    PATH: '/usr/bin:/bin', HOME: userInfo().homedir, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0',
  } }).trim();
  if (git('rev-parse', '--show-toplevel') !== repoPath || git('rev-parse', 'HEAD') !== head ||
      git('rev-parse', 'HEAD^{tree}') !== tree || git('status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=none')) {
    fail('REPOSITORY_MISMATCH');
  }
  // Status can omit assume-unchanged and skip-worktree entries. Compare every
  // tracked working-tree blob to the index without relying on Git's stat cache.
  const entries = git('ls-files', '--stage', '-z').split('\0').filter(Boolean);
  for (const entry of entries) {
    const match = /^(100644|100755|120000) ([a-f0-9]{40}) 0\t(.+)$/s.exec(entry);
    if (!match) return fail('UNSUPPORTED_TRACKED_ENTRY');
    const [, mode, expected, name] = match;
    const file = path.join(repoPath, name!);
    if (path.relative(repoPath, file).startsWith('..' + path.sep) ||
        realpathSync(path.dirname(file)) !== path.dirname(file)) fail('UNSAFE_TRACKED_PATH');
    const st = lstatSync(file);
    const hash = createHash('sha1');
    if (mode === '120000') {
      if (!st.isSymbolicLink()) fail('TRACKED_CONTENT_MISMATCH');
      const target = readlinkSync(file, { encoding: 'buffer' });
      hash.update('blob ' + target.length + '\0').update(target);
    } else {
      if (!st.isFile() || Boolean(st.mode & 0o100) !== (mode === '100755')) fail('TRACKED_CONTENT_MISMATCH');
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const opened = fstatSync(fd);
        if (opened.dev !== st.dev || opened.ino !== st.ino || !opened.isFile()) fail('TRACKED_CONTENT_MISMATCH');
        hash.update('blob ' + opened.size + '\0');
        const chunk = Buffer.allocUnsafe(64 * 1024);
        let count = 0;
        for (;;) {
          const n = readSync(fd, chunk);
          if (!n) break;
          count += n;
          hash.update(chunk.subarray(0, n));
        }
        if (count !== opened.size) fail('TRACKED_CONTENT_MISMATCH');
      } finally { closeSync(fd); }
    }
    if (hash.digest('hex') !== expected) fail('TRACKED_CONTENT_MISMATCH');
  }
}
type ClaimRecord = {
  version: 1; campaign: 'R67'; ordinal: number; runId: string; head: string; tree: string;
  author: string; priorReceiptSha256: string | null; reviewSha256: string | null;
};
function parseClaim(value: Record<string, unknown>, ordinal: number): ClaimRecord {
  if (!exact(value, ['version','campaign','ordinal','runId','head','tree','author','priorReceiptSha256','reviewSha256']) ||
      value.version !== 1 || value.campaign !== 'R67' || value.ordinal !== ordinal ||
      typeof value.runId !== 'string' || !uuid.test(value.runId) ||
      typeof value.head !== 'string' || !hex40.test(value.head) ||
      typeof value.tree !== 'string' || !hex40.test(value.tree) ||
      typeof value.author !== 'string' || !identity.test(value.author) ||
      (ordinal === 1 ? value.priorReceiptSha256 !== null || value.reviewSha256 !== null :
        typeof value.priorReceiptSha256 !== 'string' || !hex64.test(value.priorReceiptSha256) ||
        typeof value.reviewSha256 !== 'string' || !hex64.test(value.reviewSha256))) fail('INVALID_CLAIM');
  return value as ClaimRecord;
}
function readTerminal(root: string, claim: ClaimRecord) {
  const record = readPrivate(root, 'terminal-' + claim.ordinal + '.json');
  if (!record) return undefined;
  const v = record.value;
  if (!exact(v, ['version','campaign','ordinal','runId','head','tree','receipt']) ||
      v.version !== 1 || v.campaign !== 'R67' || v.ordinal !== claim.ordinal || v.runId !== claim.runId ||
      v.head !== claim.head || v.tree !== claim.tree || !validReceipt(v.receipt)) fail('INVALID_TERMINAL');
  return { receipt: v.receipt as R67Receipt, digest: record.digest };
}
function readReview(root: string, ordinal: number, candidate: Pick<ClaimRecord, 'head'|'tree'|'author'>, priorDigest: string) {
  const record = readPrivate(root, 'review-' + ordinal + '.json');
  if (!record) return fail('REVIEW_REQUIRED');
  const v = record.value;
  if (!exact(v, ['version','ordinal','head','tree','author','reviewer','priorReceiptSha256','decision']) ||
      v.version !== 1 || v.ordinal !== ordinal || v.head !== candidate.head || v.tree !== candidate.tree ||
      v.author !== candidate.author || typeof v.reviewer !== 'string' || !identity.test(v.reviewer) ||
      v.reviewer === candidate.author || v.priorReceiptSha256 !== priorDigest || v.decision !== 'approved') fail('INVALID_REVIEW');
  return record.digest;
}
function claimAtRoot(root: string, options: R67ClaimOptions) {
  verifyRepo(options, root);
  ensureRoot(root);
  // Unexpected entries or gaps are evidence of an incomplete or altered campaign.
  const names = readdirSync(root);
  if (names.some(name => !/^(claim|terminal|review)-[1-3]\.json$/.test(name))) fail('UNEXPECTED_RECORD');
  let previous: { claim: ClaimRecord; digest: string } | undefined;
  const usedHeads = new Set<string>(), usedTrees = new Set<string>();
  let ordinal = 1;
  for (; ordinal <= 3; ordinal++) {
    const record = readPrivate(root, 'claim-' + ordinal + '.json');
    if (!record) {
      if (names.some(n => n.startsWith('terminal-' + ordinal + '.') ||
        (n.startsWith('claim-') || n.startsWith('terminal-') || n.startsWith('review-')) &&
        Number(n.match(/-(\d)\./)?.[1]) > ordinal)) fail('RECORD_GAP');
      break;
    }
    const claim = parseClaim(record.value, ordinal);
    if (usedHeads.has(claim.head) || usedTrees.has(claim.tree)) fail('CORRECTION_REQUIRED');
    usedHeads.add(claim.head); usedTrees.add(claim.tree);
    if (previous) {
      if (claim.priorReceiptSha256 !== previous.digest || claim.head === previous.claim.head || claim.tree === previous.claim.tree ||
          claim.reviewSha256 !== readReview(root, ordinal, claim, previous.digest)) fail('BROKEN_CHAIN');
    }
    const terminal = readTerminal(root, claim);
    if (!terminal) return fail('PENDING_HOLD');
    if (terminal.receipt.outcome !== 'failed') return fail('TERMINAL_HOLD');
    previous = { claim, digest: terminal.digest };
  }
  if (ordinal > 3) return fail('LIMIT_REACHED');
  let reviewSha256: string | null = null;
  if (previous) {
    if (usedHeads.has(options.head) || usedTrees.has(options.tree)) fail('CORRECTION_REQUIRED');
    reviewSha256 = readReview(root, ordinal, options, previous.digest);
  }
  const claim: ClaimRecord = {
    version: 1, campaign: 'R67', ordinal, runId: randomUUID(), head: options.head, tree: options.tree,
    author: options.author, priorReceiptSha256: previous?.digest ?? null, reviewSha256,
  };
  // Exclusive creation is the cross-process arbitration point. Never unlink this file.
  writeOnce(root, 'claim-' + ordinal + '.json', claim);
  verifyRepo(options, root);
  return Object.freeze({
    ordinal, runId: claim.runId,
    finish(receipt: R67Receipt): { sha256: string } {
      if (!validReceipt(receipt)) return fail('INVALID_RECEIPT');
      const current = readPrivate(root, 'claim-' + ordinal + '.json');
      if (!current || JSON.stringify(parseClaim(current.value, ordinal)) !== JSON.stringify(claim)) fail('CLAIM_CHANGED');
      const digest = writeOnce(root, 'terminal-' + ordinal + '.json', {
        version: 1, campaign: 'R67', ordinal, runId: claim.runId, head: claim.head, tree: claim.tree,
        receipt: { outcome: receipt.outcome, code: receipt.code },
      });
      return { sha256: digest };
    },
  });
}

function createIssuer(root: string) {
  const issued = new WeakMap<object, R67ClaimOptions>();
  return {
    claim(options: R67ClaimOptions) {
      const copy = Object.freeze({ ...options });
      const attempt = claimAtRoot(root, copy);
      issued.set(attempt, copy);
      return attempt;
    },
    consume(attempt: ReturnType<typeof claimAtRoot>, runId: string) {
      const options = issued.get(attempt);
      if (!options) return fail('INVALID_CAPABILITY');
      issued.delete(attempt);
      verifyRepo(options, root);
      const record = readPrivate(root, 'claim-' + attempt.ordinal + '.json');
      if (!record) return fail('CLAIM_CHANGED');
      if (attempt.runId !== runId || readPrivate(root, 'terminal-' + attempt.ordinal + '.json')) fail('CLAIM_CHANGED');
      const claim = parseClaim(record.value, attempt.ordinal);
      if (claim.runId !== runId || claim.head !== options.head || claim.tree !== options.tree || claim.author !== options.author) fail('CLAIM_CHANGED');
    },
  };
}
// The campaign location is fixed for the OS account and survives checkout/temp cleanup.
let productionIssuer: ReturnType<typeof createIssuer> | undefined;
function issuer() {
  if (!productionIssuer) {
    const home = userInfo().homedir;
    checkDir(home, false);
    productionIssuer = createIssuer(path.join(home, '.folioweave-r67-campaign'));
  }
  return productionIssuer;
}
export function claimR67Attempt(options: R67ClaimOptions) { return issuer().claim(options); }
export function consumeR67Attempt(attempt: ReturnType<typeof claimR67Attempt>, runId: string) {
  issuer().consume(attempt, runId);
}

// Synthetic tests only. Restrict the injectable root to a fresh named temp fixture.
export function createR67ReservationForTest(root: string) {
  const temp = realpathSync(tmpdir());
  if (!path.isAbsolute(root) || path.dirname(path.dirname(root)) !== temp ||
      !path.basename(path.dirname(root)).startsWith('r67-test-') || path.basename(root) !== 'campaign') fail('INVALID_TEST_ROOT');
  return (options: R67ClaimOptions) => claimAtRoot(root, options);
}
export function createR67IssuerForTest(root: string) {
  createR67ReservationForTest(root);
  return createIssuer(root);
}
