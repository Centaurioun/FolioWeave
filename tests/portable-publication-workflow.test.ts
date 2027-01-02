import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { buildSyntheticIdmlBuffer } from '../packages/fixtures/src/index.ts';
import { exportPortablePublicationProfileBundle } from '../packages/design-dna/src/publication-profile.ts';
import { registerPublicationDesign } from '../src/server/mcp/publication-design.ts';
import { startStdioMcpServer } from '../src/server/mcp/stdio.ts';
import { persistProfileFile, readProfileFile, type ProfileStorage } from '../src/server/production/profile-files.ts';
import { prepareReferenceEra } from '../src/server/reference-era.ts';
import { reviewReferenceIntake } from '../src/server/production/reference-intake.ts';
import {
  acquireProjectWriterLease,
  getLeaseWriterFenceToken,
  getProjectWriterFenceToken,
  type WriterFencePolicy,
} from '../src/server/writer-authority.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const digest = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');

async function temp(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fw-profile-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function project(t: TestContext, issnOrCode = 'T01') {
  const root = await temp(t);
  const repo = await createLeasedTestProjectRepository(root);
  t.after(() => releaseLeasedTestProjectRepository(repo));
  const { projectId } = repo.createProject({ name: 'Synthetic', publicationTitle: 'Dergi', issnOrCode });
  for (const variant of ['minimal-valid', 'three-active-stories', 'turkish-multipage-base'] as const) {
    await repo.ingestBuffer(projectId, 'PRIVATE-' + variant + '.idml', await buildSyntheticIdmlBuffer(variant), false);
  }
  const dna = repo.getDesignDnaSummary(projectId)!;
  const fencePolicy: WriterFencePolicy = { mode: 'fenced', token: getProjectWriterFenceToken(repo) };
  const storage = { root, inbox: await temp(t), writable: true as const, fencePolicy };
  const client = new Client({ name: 'profile-client', version: '1' });
  const [local, host] = InMemoryTransport.createLinkedPair();
  const server = new McpServer({ name: 'profile-server', version: '1' });
  registerPublicationDesign(server, async () => repo, storage);
  await server.connect(host);
  await client.connect(local);
  t.after(async () => { await client.close(); await server.close(); });
  const selection = { projectId, eraId: dna.activeEraId, expectedVersion: dna.stateVersion };
  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: { ...selection, ...args } });
    const text = (result.content as Array<{text: string}>)[0].text;
    if (result.isError) throw new Error(text);
    return JSON.parse(text);
  }
  return { root, repo, projectId, dna, call, storage, selection };
}

test('MCP exports three verified IDML references, reopens an immutable draft and holds stale snapshots', async t => {
  const { root, repo, projectId, dna, call } = await project(t);
  const live = await call('inspect_publication_profile');
  assert.equal(live.sourceDigests.length, 3);
  assert.ok(live.layouts > 0);
  await assert.rejects(call('export_publication_profile', { expectedDigest: digest('other') }), /PROFILE_CHANGED/);
  const output = await call('export_publication_profile', { expectedDigest: live.expectedDigest });
  const file = join(root, 'publication-profiles-v1', output.fileName);
  const bytes = await readFile(file);
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  assert.equal(digest(bytes), output.bundleSha256);
  assert.doesNotMatch(bytes.toString(), /PRIVATE-|reviewNote|reviewedBy/);
  const { bundleSha256 } = output;
  const draft = await call('import_publication_profile', { bundleSha256 });
  assert.equal(draft.approved, false);
  assert.equal(draft.applied, false);
  assert.equal(draft.nativeLayoutVerified, false);
  const reopen = await call('inspect_publication_profile', { draftSha256: draft.draftSha256 });
  assert.equal(reopen.status, 'imported-draft');
  assert.equal(reopen.bundleSha256, bundleSha256);
  const rows = await call('inspect_publication_profile', { draftSha256: draft.draftSha256, view: 'layouts' });
  assert.equal(rows.total, live.layouts);
  assert.ok(rows.items.every((item: { sourceSha256: string }) =>
    live.sourceDigests.some((s: { sha256: string }) => s.sha256 === item.sourceSha256)));
  assert.doesNotMatch(JSON.stringify(rows.items), /PRIVATE-|\.idml/);
  assert.equal((await call('import_publication_profile', { bundleSha256 })).draftSha256, draft.draftSha256);
  assert.equal(repo.getDesignDnaSummary(projectId)!.stateVersion, dna.stateVersion);
  const layout = dna.archetypes[0];
  repo.reviewDesignDnaArchetype(projectId, layout.archetypeId, {
    decision: 'approved', reason: 'PRIVATE-review', actorId: 'tester', expectedStateVersion: dna.stateVersion,
  });
  await assert.rejects(call('import_publication_profile', { bundleSha256 }), /PROFILE_CHANGED/);
  await assert.rejects(call('inspect_publication_profile', {
    draftSha256: draft.draftSha256, expectedVersion: dna.stateVersion + 1,
  }), /PROFILE_CHANGED/);
  const expectedVersion = dna.stateVersion + 1;
  const reviewed = await call('inspect_publication_profile', { expectedVersion });
  const redacted = await call('export_publication_profile', { expectedVersion, expectedDigest: reviewed.expectedDigest });
  const portable = await readFile(join(root, 'publication-profiles-v1', redacted.fileName), 'utf8');
  assert.doesNotMatch(portable, /PRIVATE-|reviewNote|reviewedBy|"approved"/);
  await repo.ingestBuffer(projectId, 'new.idml', await buildSyntheticIdmlBuffer('threaded-story'), false);
  const next = repo.getDesignDnaSummary(projectId)!;
  assert.ok(next.archetypes.some(a => a.archetypeId === layout.archetypeId));
  assert.ok(next.archetypes.every(a => a.status !== 'approved'));
  assert.deepEqual(await readFile(file), bytes);
});

test('private inbox import checks bytes, issue identity, source set and authority across two workspaces', async t => {
  const origin = await project(t);
  const target = await project(t);
  const other = await project(t, 'T02');
  const { expectedDigest } = await origin.call('inspect_publication_profile');
  const { fileName, bundleSha256 } = await origin.call('export_publication_profile', { expectedDigest });
  const file = join(origin.root, 'publication-profiles-v1', fileName);
  const copy = join(target.storage.inbox, fileName);
  const request = { source: 'inbox', bundleSha256 };
  await copyFile(file, copy);
  await copyFile(file, join(other.storage.inbox, fileName));
  assert.equal((await target.call('import_publication_profile', request)).status, 'imported-draft');
  await assert.rejects(other.call('import_publication_profile', request));
  const profile = JSON.parse(await readFile(copy, 'utf8')).profile;
  const stage = async (item: unknown) => {
    const data = JSON.stringify(item);
    const hash = digest(data);
    await writeFile(join(target.storage.inbox, 'profile-' + hash + '.json'), data, { mode: 0o600 });
    return target.call('import_publication_profile', { ...request, bundleSha256: hash });
  };
  const claimed = exportPortablePublicationProfileBundle({ ...profile, approvalStatus: 'editor-reviewed' });
  const result = await stage(claimed);
  assert.equal(result.approved, false);
  const draft = JSON.parse(await readFile(join(target.root, 'publication-profiles-v1', result.fileName), 'utf8'));
  assert.equal(draft.profile.approvalStatus, 'draft');
  await assert.rejects(stage(exportPortablePublicationProfileBundle({
    ...profile, sourceDigests: [...profile.sourceDigests, profile.sourceDigests[0]],
  })), /PROFILE_REFERENCE_CHANGED/);
  profile.layoutArchetypes[0].provenance.sourceSha256 = digest('other-reference');
  await assert.rejects(stage(exportPortablePublicationProfileBundle(profile)), /PROFILE_REFERENCE_CHANGED/);
  await writeFile(copy, '{}');
  await assert.rejects(target.call('import_publication_profile', request), /PROFILE_FILE_CHANGED/);
  await rm(copy);
  await symlink(file, copy);
  await assert.rejects(target.call('import_publication_profile', request));
});

test('duplicate IDML copies do not create extra source votes or archetypes', async t => {
  const { repo, projectId, dna, call } = await project(t);
  await repo.ingestBuffer(projectId, 'copy.idml', await buildSyntheticIdmlBuffer('minimal-valid'), false);
  const next = repo.getDesignDnaSummary(projectId)!;
  assert.equal(next.archetypes.length, dna.archetypes.length);
  const result = await call('inspect_publication_profile', { expectedVersion: next.stateVersion });
  assert.equal(result.sourceDigests.length, 3);
  assert.ok(next.rules.every(rule => rule.supportCount <= 3));
});

test('equivalent fixed selections retain the source era without changing the target library', async t => {
  const select = ({ repo, projectId, dna }: Awaited<ReturnType<typeof project>>) => {
    const references = repo.getProjectOverview(projectId)!.files.map(f => ({ fileId: f.fileId, sourceSha256: f.sha256 }));
    const expectedStateVersion = dna.stateVersion;
    const { eraId } = prepareReferenceEra(repo, { projectId, references, expectedStateVersion, label: 'Series' });
    const { designDna } = repo.extractDesignDna(projectId, { eraId, expectedStateVersion, selectedReferences: references });
    return { eraId, expectedVersion: designDna.stateVersion };
  };
  const origin = await project(t);
  const target = await project(t);
  const source = select(origin);
  const destination = select(target);
  assert.notEqual(source.eraId, destination.eraId);
  const { expectedDigest } = await origin.call('inspect_publication_profile', source);
  const { fileName, bundleSha256 } = await origin.call('export_publication_profile', { ...source, expectedDigest });
  await copyFile(join(origin.root, 'publication-profiles-v1', fileName), join(target.storage.inbox, fileName));
  const draft = await target.call('import_publication_profile', { ...destination, bundleSha256, source: 'inbox' });
  assert.equal(draft.sourceEraId, source.eraId);
  assert.equal(draft.eraId, destination.eraId);
  assert.equal(draft.sourceEraDiffers, true);
  assert.equal(draft.applied, false);
  const reopened = await target.call('inspect_publication_profile', { ...destination, draftSha256: draft.draftSha256 });
  assert.equal(reopened.sourceEraId, source.eraId);
  assert.equal(target.repo.getDesignDnaSummary(target.projectId)!.stateVersion, destination.expectedVersion);
});

test('reference intake separates declared cover, print, interior, ambiguous and reserved sources', () => {
  const variants = [
    [1, 'cover', 'cover', 'idml'], [1, 'print', 'print', 'indd'],
    [1, 'interior', 'one', 'indd'], [1, 'interior', 'one', 'indd'],
    [2, 'interior', 'two', 'idml'], [2, 'interior', 'two-copy', 'idml'],
    [3, 'interior', 'three', 'idml'], [4, 'interior', 'four', 'idml'],
    [5, 'cover', 'four', 'indd'], [6, 'interior', 'six', 'idml'], [6, 'print', 'six', 'idml'],
  ] as const;
  const rows = variants.map(([issue, role, value, kind], index) => ({
    issue, role, reference: digest(String(index)), sha256: digest(value), kind, size: 100,
  }));
  const result = reviewReferenceIntake({ snapshot: digest('snap'), candidates: rows, reservedIssues: [5] }, rows);
  assert.deepEqual(result.items.map(item => item.state), [
    'non-interior', 'non-interior', 'requires-idml-export', 'requires-idml-export',
    'edition-review', 'edition-review', 'inspect-idml', 'reserved', 'reserved', 'role-conflict', 'role-conflict',
  ]);
  assert.equal(result.distinctInteriorsForInspection, 1);
  assert.deepEqual(result.pendingInteriorExports, [digest('one')]);
  assert.equal(result.nativeExportAuthorized, false);
  assert.equal(result.interiorsVerified, false);
});

test('MCP stdio keeps publication-profiles-v1 read-only even with proposals enabled while readProfileFile stays functional', async t => {
  const { root, storage, selection, call } = await project(t);
  const live = await call('inspect_publication_profile');
  const [local, host] = InMemoryTransport.createLinkedPair();
  const { server } = await startStdioMcpServer({
    transport: host,
    env: { FOLIOWEAVE_DATA_DIR: root, FOLIOWEAVE_INBOX_DIR: storage.inbox, FOLIOWEAVE_AGENT_PROPOSALS: '1' },
  });
  const stdioClient = new Client({ name: 'stdio-ro-client', version: '1' });
  await stdioClient.connect(local);
  t.after(async () => { await stdioClient.close(); await server.close(); });
  const toolNames = (await stdioClient.listTools()).tools.map(tool => tool.name);
  assert.ok(toolNames.includes('inspect_publication_profile'));
  assert.equal(toolNames.includes('export_publication_profile'), false);
  assert.equal(toolNames.includes('import_publication_profile'), false);
  const stdioInspect = await stdioClient.callTool({ name: 'inspect_publication_profile', arguments: selection });
  assert.equal(stdioInspect.isError, false);
  assert.equal(JSON.parse((stdioInspect.content as Array<{ text: string }>)[0].text).expectedDigest, live.expectedDigest);
  assert.equal((await readdir(root)).includes('publication-profiles-v1'), false);

  const exported = await call('export_publication_profile', { expectedDigest: live.expectedDigest });
  await copyFile(join(root, 'publication-profiles-v1', exported.fileName), join(storage.inbox!, exported.fileName));
  const readOnlyStorage: ProfileStorage = { root, inbox: storage.inbox, writable: false };
  const fromLocal = await readProfileFile(readOnlyStorage, 'profile', exported.bundleSha256, 'local');
  const fromInbox = await readProfileFile(readOnlyStorage, 'profile', exported.bundleSha256, 'inbox');
  assert.deepEqual(fromLocal, fromInbox);
});

test('persistProfileFile rejects read-only storage and missing or revoked fence tokens before linking', async t => {
  const root = await temp(t);
  const readOnly: ProfileStorage = { root, writable: false };
  const unfenced: WriterFencePolicy = { mode: 'explicit-unfenced', reason: 'unit-test' };
  await assert.rejects(persistProfileFile(readOnly, 'profile', { ok: true }, unfenced), /PROFILE_STORAGE_READ_ONLY/);

  const lease = await acquireProjectWriterLease(root, { createRoot: false });
  const fencePolicy: WriterFencePolicy = { mode: 'fenced', token: getLeaseWriterFenceToken(lease) };
  const writableStorage: ProfileStorage = { root, writable: true, fencePolicy };
  await assert.rejects(
    persistProfileFile(writableStorage, 'profile', { ok: true }, undefined as unknown as WriterFencePolicy),
    /PROJECT_WRITER_AUTHORITY_REQUIRED/,
  );
  assert.equal((await readdir(root)).includes('publication-profiles-v1'), false);

  const saved = await persistProfileFile(writableStorage, 'profile', { ok: true }, fencePolicy);
  assert.equal(saved.validationStatus, 'structural-draft');
  await lease.release();
  await assert.rejects(
    persistProfileFile(writableStorage, 'profile', { ok: false }, fencePolicy),
    /PROJECT_WRITER_AUTHORITY_RELEASED/,
  );
  const files = await readdir(join(root, 'publication-profiles-v1'));
  assert.deepEqual(files, [saved.fileName]);
});
