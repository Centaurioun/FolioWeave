import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createReadSessionAuthority } from '../src/server/mcp/read-session-authority.ts';
import { listenReadIpc } from '../src/server/mcp/read-ipc-auth.ts';
import { READ_SCHEMA_VERSION, type ReadBinding, type ReadIdentity, type ReadSnapshotSource } from '../src/server/mcp/read-contract.ts';
import { ProbeFailure, ProbeReceiptSchema, ProbeFailureSchema, R67DiagnosticSchema, createProbeJournal, createProbeRoot, validateProbeSocketPaths, type R67Diagnostic } from './r67-codex-probe-diagnostics.ts';
import { createProbeReceipt, runIsolatedCodexProbe } from './r67-codex-app-server-probe.ts';
import { claimR67Attempt, type R67Receipt } from './r67-attempt-reservation.ts';

const ESBUILD_SHA256 = '3e030ee2aa86ad3c33e5e95ae0e53bb03de40e0da35c9b1180a67de4a497cae5';
const BRIDGE_SHA256 = '667b55615b38fadabcca5a8c10fc253eacf7a10785c621a92cb4cc16f56a315f';
const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

// Explicit one-shot synthetic qualification. A durable claim precedes all
// process launches; an interrupted process leaves a pending hold.
async function qualify() {
  if (process.argv.length !== 3 || process.argv[2] !== '--authorize-r67-synthetic') {
    process.stderr.write('R67_EXPLICIT_OPT_IN_REQUIRED\n');
    process.exitCode = 1;
    return;
  }
  const repoPath = realpathSync(process.cwd());
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: repoPath, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
  let claim: ReturnType<typeof claimR67Attempt>;
  try {
    claim = claimR67Attempt({ repoPath, head: git('rev-parse','HEAD'), tree: git('rev-parse','HEAD^{tree}'), author: 'r67-lead' });
  } catch {
    process.stderr.write('R67_RESERVATION_BLOCKED\n');
    process.exitCode = 1;
    return;
  }
  const receipt = createProbeReceipt();
  receipt.runId = claim.runId;
  let terminal: R67Receipt = { outcome: 'failed', code: 'PREFLIGHT_FAILED' };
  let failure: ReturnType<ProbeFailure['toJSON']> | undefined;
  let diagnostic: R67Diagnostic | undefined;
  let result: Awaited<ReturnType<typeof runIsolatedCodexProbe>> | undefined;
  let cleanupFailed = false;
  try {
    const root = createProbeRoot(receipt.runId);
    validateProbeSocketPaths(root, path.join(root,'read.sock'));
    const journal = createProbeJournal(root, receipt.runId);
    const bridge = path.join(root, 'bridge.mjs');
    if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('UNSUPPORTED_BUILD_HOST');
    const esbuild = realpathSync(path.resolve('node_modules/@esbuild/darwin-arm64/bin/esbuild'));
    if (sha256(esbuild) !== ESBUILD_SHA256) throw new Error('BUILD_TOOL_MISMATCH');
    execFileSync(esbuild, [
      'scripts/r65-read-ipc-bridge.ts', '--bundle', '--platform=node', '--format=esm', '--minify',
      '--banner:js=import {createRequire} from "node:module"; const require=createRequire(import.meta.url);',
      `--outfile=${bridge}`,
    ], { stdio: 'pipe', env: { PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter), TMPDIR: tmpdir() } });
    chmodSync(bridge, 0o600);
    const bridgeSha256 = sha256(bridge);
    if (bridgeSha256 !== BRIDGE_SHA256) throw new Error('BRIDGE_DIGEST_MISMATCH');
    const binding: ReadBinding = { workspaceId: 'workspace-1', serviceId: 'service-1', runtimeVersion: 'runtime-1',
      schemaVersion: READ_SCHEMA_VERSION, authorityGeneration: 'generation-1' };
    const identity: ReadIdentity = { binding, actorId: 'actor-1',
      capabilities: ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'], projectIds: ['project-1'], jobIds: ['job-1'] };
    const authority = createReadSessionAuthority({ binding });
    try {
      const readCredential = authority.issue(identity, 60_000);
      const secret = randomBytes(32).toString('base64url');
      const socketPath = path.join(root, 'read.sock');
      const source: ReadSnapshotSource = { async read(id) {
        return { binding, actorId: id.actorId, revision: 'revision-1',
          projects: id.projectIds.map(projectId => ({ projectId, name: 'Synthetic project', publicationTitle: 'Synthetic issue',
            createdAt: '2026-01-01T00:00:00.000Z', isSampleData: true, fileCount: 1, issuePlanCount: 0 })),
          jobs: id.jobIds.map(jobId => ({ jobId, projectId: id.projectIds[0]!, ownerActorId: id.actorId, state: 'SUCCEEDED' as const })) };
      } };
      const host = await listenReadIpc({ socketPath, binding, authority, source,
        resolveSession: id => id === 'session-1' ? { secret, readCredential } : null });
      try {
        terminal = { outcome: 'uncertain', code: 'UNKNOWN_OUTCOME' };
        result = await runIsolatedCodexProbe({ authorization: 'R67_SYNTHETIC_ONLY', attempt: claim, root, bridgeSha256, receipt, journal,
          onDiagnostic: record => { if (!diagnostic) diagnostic = R67DiagnosticSchema.parse(record); },
          ipcConfig: { socketPath, binding, sessionId: 'session-1', secret },
          fixture: { projectId: 'project-1', jobId: 'job-1', forbiddenProjectId: 'project-2' } });
        terminal = { outcome: 'passed', code: 'PASS' };
      } finally {
        try { await host.close(); } catch { cleanupFailed = true; terminal = { outcome: 'uncertain', code: 'CLEANUP_FAILED' }; }
      }
    } finally { authority.close(); }
  } catch (error) {
    failure = error instanceof ProbeFailure ? error.toJSON() :
      new ProbeFailure(receipt.stage, 'preflight_failed', receipt.requestId, receipt.elapsedMs).toJSON();
    // Only a positively closed process permits a retry after a probe failure.
    if (!cleanupFailed) terminal = receipt.cleanup === 'closed' ? { outcome: 'failed', code: 'PROBE_FAILED' } :
      terminal.outcome === 'uncertain' ? terminal : { outcome: 'failed', code: 'PREFLIGHT_FAILED' };
  }
  try {
    const terminalDigest = claim.finish(terminal).sha256;
    process.stdout.write(JSON.stringify({ outcome: terminal.outcome, code: terminal.code, ordinal: claim.ordinal,
      terminalSha256: terminalDigest, receipt: ProbeReceiptSchema.parse(receipt),
      ...(failure ? { failure: ProbeFailureSchema.parse(failure) } : {}),
      ...(diagnostic ? { diagnostic: R67DiagnosticSchema.parse(diagnostic) } : {}), ...(result ? { result } : {}) }) + '\n');
    if (terminal.outcome !== 'passed') process.exitCode = 1;
  } catch {
    process.stderr.write('R67_TERMINAL_RECORD_UNCONFIRMED\n');
    process.exitCode = 1;
  }
}
await qualify();
