import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerInbox } from '../src/server/mcp/inbox.ts';
import { readInboxSelection } from '../src/server/agent-inbox-source.ts';
import { printedFolios } from '../src/server/production/printed-folios.ts';
import { readNativeDelivery } from '../src/server/native-issue-delivery.ts';

const digest = (v: string) => createHash('sha256').update(v).digest('hex');
const temp = async () => realpath(await mkdtemp(join(tmpdir(), 'fw-issue-')));

test('MCP inbox separates identical basenames and rejects replaced parents', async (t) => {
  const root = await temp();
  const workspace = root + '-workspace';
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const folder of ['a', 'b']) {
    await mkdir(join(root, folder), { mode: 0o700 });
    await writeFile(join(root, folder, 'İz.docx'), folder);
  }
  await writeFile(join(root, 'a', 'İz.png'), 'image');
  await symlink(join(root, 'a'), join(root, 'alias'));
  const server = new McpServer({ name: 'inbox', version: '1' });
  await registerInbox(server, root, workspace);
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  async function query(name: string, args: Record<string, unknown>) {
    const response = await client.callTool({ name, arguments: args });
    assert.ok(!response.isError, JSON.stringify(response.content));
    return JSON.parse((response.content as { text: string }[])[0].text);
  }
  const preview = await query('preview_inbox', {});
  assert.equal(preview.total, 3);
  assert.equal(preview.rejected, 1);
  type Row = { kind: string; reference: string; folderRef: string };
  const rows: Row[] = preview.items;
  const image = rows.find((r) => r.kind === 'png')!;
  const docs = rows.filter((r) => r.kind === 'docx');
  const doc = docs.find((r) => r.folderRef === image.folderRef)!;
  const suggestion = await query('suggest_inbox_images', {
    snapshot: preview.snapshot,
    images: [image.reference],
    manuscripts: docs.map((r) => r.reference),
  });
  assert.equal(suggestion.items[0].manuscript, doc.reference);
  const read = () => readInboxSelection(root, workspace, 'İz.docx', doc.reference, ['a']);
  assert.equal((await read()).sha256, digest('a'));
  await rename(join(root, 'a'), join(root, 'old'));
  await mkdir(join(root, 'a'));
  await rename(join(root, 'old', 'İz.docx'), join(root, 'a', 'İz.docx'));
  await assert.rejects(read);
  await assert.rejects(readInboxSelection(root, workspace, 'İz.docx', doc.reference, ['..']));
});

test('caller observations require matching proof and measured article starts', () => {
  const proof = {
    pages: 2,
    pdfSha256: digest('pdf'),
    pageLabels: ['i', '1'],
    imagePageIndices: [],
    articles: [{ position: 1, firstComposedPageIndex: 1, lastComposedPageIndex: 1, unmeasuredFrameCount: 0 }],
  };
  const input = {
    pdfSha256: proof.pdfSha256,
    observations: [{ physicalPage: 2, printedObservation: '2', expectedHidden: false }],
    contents: [{ position: 1, label: '1' }],
  };
  const report = printedFolios(proof, input);
  assert.equal(report.summary.unverifiedPageCount, 1);
  assert.ok(report.findings.some((f) => f.code === 'TOC_PRINTED_MISMATCH' && f.physicalPage === 2));
  assert.throws(() => printedFolios(proof, { ...input, pdfSha256: digest('other') }), /STALE_PROOF/);
});

test('synthetic signed delivery rehashes extracted files and refuses changed artifacts', async (t) => {
  const root = await temp();
  t.after(() => rm(root, { recursive: true, force: true }));
  const runId = 'r59-' + digest('run'),
    jobId = randomUUID(),
    composed = digest('layout'),
    key = randomUUID();
  const dir = join(root, '.local', 'artifacts', 'publishing', runId);
  await mkdir(join(dir, 'Links'), { recursive: true });
  const doc = join(dir, 'derivative-' + runId + '.indd');
  await writeFile(doc, 'doc');
  await writeFile(join(dir, 'proof-' + runId + '.pdf'), 'pdf');
  await writeFile(join(dir, 'Links', 'fw-' + digest('png') + '.png'), 'png');
  const body = JSON.stringify({
    runId,
    jobId,
    composed,
    pages: 1,
    graphicReview: null,
    indd: { sha256: digest('doc'), sizeBytes: 3 },
    pdf: { sha256: digest('pdf'), sizeBytes: 3 },
    images: [{ sha256: digest('png'), pageIndex: 0, frameRef: digest('frame'), ext: 'png', fit: 'contain' }],
    articles: [
      {
        position: 1,
        frameCount: 1,
        emptyFrameCount: 0,
        unmeasuredFrameCount: 0,
        firstComposedPageIndex: 0,
        lastComposedPageIndex: 0,
        singleLineFramePageIndices: [],
      },
    ],
  });
  const mac = createHmac('sha256', key).update('folioweave-native-delivery-v1\0').update(body).digest('hex');
  await writeFile(join(dir, 'editor-delivery-v1.json'), JSON.stringify({ body, mac }));
  const pack = () => readNativeDelivery(root, key, runId, jobId, composed, 'package');
  const output = await pack();
  assert.ok('verifiedEntries' in output && output.verifiedEntries === 4);
  await writeFile(doc, 'bad');
  await assert.rejects(pack);
});
