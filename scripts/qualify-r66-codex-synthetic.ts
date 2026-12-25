import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createReadSessionAuthority } from '../src/server/mcp/read-session-authority.ts';
import { listenReadIpc } from '../src/server/mcp/read-ipc-auth.ts';
import { READ_SCHEMA_VERSION, type ReadBinding, type ReadIdentity, type ReadSnapshotSource } from '../src/server/mcp/read-contract.ts';
import { ProbeFailure, ProbeReceiptSchema, ProbeFailureSchema, createProbeJournal, createProbeRoot, validateProbeSocketPaths } from './r66-codex-probe-diagnostics.ts';
import { createProbeReceipt, runIsolatedCodexProbe } from './r66-codex-app-server-probe.ts';

// One explicit synthetic attempt. This never uses a user repository, credentials,
// model turn or native host. Preserve the private temporary root for inspection.
async function qualify() {
  let root: string | undefined;
  let bridgeSha256: string | undefined;
  let cleanupFailed = false;
  const receipt = createProbeReceipt();
  try {
    if (process.argv[2] !== '--authorize-synthetic-r66-once' || process.argv.length !== 3) {
      throw new Error('EXPLICIT_SYNTHETIC_OPT_IN_REQUIRED');
    }
    root = createProbeRoot(receipt.runId);
    validateProbeSocketPaths(root, path.join(root,'read.sock'));
    const journal = createProbeJournal(root, receipt.runId);
    const bridge = path.join(root, 'bridge.mjs');
    execFileSync(path.resolve('node_modules/.bin/esbuild'), [
      'scripts/r65-read-ipc-bridge.ts', '--bundle', '--platform=node', '--format=esm',
      '--banner:js=import {createRequire} from "node:module"; const require=createRequire(import.meta.url);',
      `--outfile=${bridge}`,
    ], {
      stdio: 'pipe',
      env: { PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter), TMPDIR: tmpdir() },
    });
    chmodSync(bridge, 0o600);
    bridgeSha256 = createHash('sha256').update(readFileSync(bridge)).digest('hex');
    const binding: ReadBinding = { workspaceId: 'workspace-1', serviceId: 'service-1', runtimeVersion: 'runtime-1',
      schemaVersion: READ_SCHEMA_VERSION, authorityGeneration: 'generation-1' };
    const identity: ReadIdentity = { binding, actorId: 'actor-1',
      capabilities: ['system_status', 'list_projects', 'get_project_overview', 'get_job_status'],
      projectIds: ['project-1'], jobIds: ['job-1'] };
    const authority = createReadSessionAuthority({ binding });
    let result: Awaited<ReturnType<typeof runIsolatedCodexProbe>>;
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
      let probeFailed = false;
      try {
        result = await runIsolatedCodexProbe({ authorization: 'R66_SYNTHETIC_ONLY', root, bridgeSha256, receipt, journal,
          ipcConfig: { socketPath, binding, sessionId: 'session-1', secret },
          fixture: { projectId: 'project-1', jobId: 'job-1', forbiddenProjectId: 'project-2' } });
      } catch (error) {
        probeFailed = true;
        throw error;
      } finally {
        try { await host.close(); } catch (error) { cleanupFailed = true; if (!probeFailed) throw error; }
      }
    } finally {
      authority.close();
    }
    process.stdout.write(JSON.stringify({ outcome:'PASS', receipt:ProbeReceiptSchema.parse(receipt), result }) + '\n');
  } catch (error) {
    const failure = error instanceof ProbeFailure ? error.toJSON() :
      new ProbeFailure(receipt.stage, 'preflight_failed', receipt.requestId, receipt.elapsedMs).toJSON();
    process.stdout.write(JSON.stringify({ outcome:'NOT_QUALIFIED', failure:ProbeFailureSchema.parse(failure), receipt:ProbeReceiptSchema.parse(receipt), cleanupFailed }) + '\n');
    process.exitCode = 1;
  }
}
await qualify();
