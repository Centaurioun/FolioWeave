import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createReadSessionAuthority } from '../src/server/mcp/read-session-authority.ts';
import { listenReadIpc } from '../src/server/mcp/read-ipc-auth.ts';
import { READ_SCHEMA_VERSION, type ReadBinding, type ReadIdentity, type ReadSnapshotSource } from '../src/server/mcp/read-contract.ts';
import { runIsolatedCodexProbe } from './r65-codex-app-server-probe.ts';

// One explicit synthetic attempt. This never uses a user repository, credentials,
// model turn or native host. Preserve the private temporary root for inspection.
async function qualify() {
  let root: string | undefined;
  let bridgeSha256: string | undefined;
  let cleanupFailed = false;
  try {
    if (process.argv[2] !== '--authorize-synthetic-r65-once' || process.argv.length !== 3) {
      throw new Error('EXPLICIT_SYNTHETIC_OPT_IN_REQUIRED');
    }
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'fw-r65-codex-')));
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
        result = await runIsolatedCodexProbe({ authorization: 'R65_SYNTHETIC_ONLY', root, bridgeSha256,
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
    process.stdout.write(JSON.stringify({ outcome: 'PASS', bridgeSha256, result, retainedRoot: root }) + '\n');
  } catch (error) {
    // Keep only the numeric process identity needed for manual reconciliation.
    const message = error instanceof Error ? error.message : '';
    const pid = /^(?:PROBE_PROCESS_GROUP_NOT_QUIESCENT|SANDBOX_PREFLIGHT_GROUP_NOT_QUIESCENT: PROBE_PROCESS_GROUP_NOT_QUIESCENT) pid=([1-9][0-9]{0,9})(?: |$)/.exec(message)?.[1];
    const prefix = /^SANDBOX_PREFLIGHT_GROUP_NOT_QUIESCENT: (?:PROBE_PROCESS_GROUP_NOT_QUIESCENT pid=[1-9][0-9]{0,9}|PROBE_PROCESS_GROUP_UNAVAILABLE) /.exec(message);
    const split = root ? message.lastIndexOf(' ' + path.join(root, 'preflight-')) : -1;
    const protectedDir = prefix && split > prefix[0].length ? message.slice(prefix[0].length, split) : '';
    const writeCanary = split > 0 ? message.slice(split + 1) : '';
    const canaries = root && protectedDir && path.dirname(protectedDir) === path.dirname(root) &&
      /^fw65-protected-[A-Za-z0-9]{6}$/.test(path.basename(protectedDir)) && path.dirname(writeCanary) === root &&
      /^preflight-[0-9a-f-]{36}$/.test(path.basename(writeCanary)) ? [protectedDir, writeCanary] : undefined;
    process.stdout.write(JSON.stringify({ outcome: 'NOT_QUALIFIED', code: pid || canaries ? 'PROCESS_GROUP_NOT_QUIESCENT' : 'PROBE_FAILED',
      ...(pid ? { pid: Number(pid) } : {}), ...(canaries ? { retainedCanaries: canaries } : {}),
      ...(cleanupFailed ? { cleanupFailed: true } : {}),
      bridgeSha256, retainedRoot: root }) + '\n');
    process.exitCode = 1;
  }
}

await qualify();
