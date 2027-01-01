import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import JSZip from 'jszip';
import { createAppServer, listenLocalOnly } from '../server.ts';
import { startHostReadIpc } from '../src/server/mcp/host-read-ipc.ts';
import { startStdioMcpServer } from '../src/server/mcp/stdio.ts';
import { createLeasedTestProjectRepository, releaseLeasedTestProjectRepository } from './helpers/project-repository.ts';

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const folio = '<w:ftr xmlns:w="' + word + '"><w:p><w:fldSimple w:instr=" PAGE ">' +
  '<w:r><w:t>7258</w:t></w:r></w:fldSimple></w:p></w:ftr>';
const body = '<w:p><w:pPr><w:spacing w:after="100"/></w:pPr>' +
  '<w:r><w:rPr><w:b/><w:bCs/><w:sz w:val="22"/></w:rPr><w:t>🪶Özel</w:t><w:footnoteReference w:id="1"/></w:r>' +
  '<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>2</w:t></w:r></w:p>' +
  '<w:tbl><w:tr><w:tc><w:p><w:r><w:rPr><w:i/></w:rPr><w:t>Hücre</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
  '<w:p><w:r><w:drawing><wp:inline><wp:extent cx="1270000" cy="381000"/>' +
  '<wps:wsp><wps:spPr><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>' +
  '<a:ln w="9525"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln></wps:spPr>' +
  '<wps:txbx><w:txbxContent><w:p><w:r><w:rPr><w:i/></w:rPr><w:t>Kutu</w:t></w:r></w:p></w:txbxContent></wps:txbx>' +
  '<wps:bodyPr rot="0" lIns="91440" rIns="91440" tIns="45720" bIns="45720"/></wps:wsp></wp:inline></w:drawing></w:r></w:p>';

async function setup(t: TestContext, footer = folio, source = body) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'fw-transfer-')));
  const repo = await createLeasedTestProjectRepository(root);
  t.after(async () => {
    await releaseLeasedTestProjectRepository(repo);
    await rm(root, { recursive: true, force: true });
  });
  await repo.ensureInitialized();
  const { projectId } = repo.createProject({ name: 'Review', publicationTitle: 'Test' });
  const zip = new JSZip();
  zip.file('word/document.xml', '<w:document xmlns:w="' + word + '" xmlns:r="' + rel + '" ' +
    'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
    'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><w:body>' + source +
    '<w:sectPr><w:footerReference w:type="default" r:id="privateId"/></w:sectPr></w:body></w:document>');
  zip.file('word/footer1.xml', footer);
  zip.file('word/_rels/document.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="privateId" Type="' + rel + '/footer" Target="footer1.xml"/></Relationships>');
  zip.file('word/footnotes.xml', '<w:footnotes xmlns:w="' + word + '"><w:footnote w:id="1">' +
    '<w:p><w:r><w:rPr><w:u/></w:rPr><w:footnoteRef/><w:t>Dipnot</w:t></w:r></w:p></w:footnote></w:footnotes>');
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  const { file } = await repo.ingestBuffer(projectId, 'private-title.docx', bytes, false);
  const input = { projectId, fileId: file.fileId, sourceSha256: file.sha256, view: 'nativeTransfer' };
  const app = await createAppServer({ dataRoot: root, projectRepository: repo, agentProposalsEnabled: false, localMode: 'manual' });
  const listener = listenLocalOnly(app, 0);
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  const { port } = listener.address() as AddressInfo;
  const hostIpc = await startHostReadIpc({
    dataRoot: root,
    repository: repo,
    port,
    agentProposalsEnabled: false,
  });
  t.after(async () => {
    await hostIpc.close();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  });
  const [local, host] = InMemoryTransport.createLinkedPair();
  const started = await startStdioMcpServer({ env: { FOLIOWEAVE_DATA_DIR: root }, transport: host });
  const client = new Client({ name: 'test-word-transfer', version: '1.0.0' });
  await client.connect(local);
  t.after(async () => { await client.close(); await started.server.close(); });
  async function inspect(options = {}, error = false) {
    const result = await client.callTool({ name: 'inspect_word_objects', arguments: { ...input, ...options } });
    const text = (result.content as Array<{ text: string }>)[0].text;
    assert.equal(Boolean(result.isError), error, text);
    assert.doesNotMatch(text, /Özel|Hücre|Dipnot|Kutu|Künye|privateId|private-title|word\/|\/Users\/|\/private\//);
    return JSON.parse(text);
  }
  return { inspect, input, root };
}

test('nativeTransfer reports projected PAGE, typography and UTF-16 emphasis candidates without source content', async t => {
  const { inspect, input, root } = await setup(t);
  const first = await inspect({ limit: 1 });
  assert.equal(first.summary.state, 'candidate');
  assert.equal(first.summary.placementVerified, false);
  assert.equal(first.summary.editorReviewRequired, true);
  assert.equal(first.summary.mappedTemplateRequired, true);
  assert.equal(first.summary.templateOverrides, 2);
  assert.equal(first.summary.marginFolios, 1);
  assert.equal(first.summary.emphasisRanges, 5);
  assert.equal(first.summary.sourceSha256, input.sourceSha256);
  assert.match(first.summary.lossReportDigest, /^[a-f0-9]{64}$/);
  assert.equal(first.nextOffset, 1);
  assert.deepEqual(first.items, [{
    kind: 'margin-folio', margin: 'footer', fieldType: 'simple', referenceCount: 1,
    sourcePartSha256: createHash('sha256').update(folio).digest('hex'), replacement: 'template-folio',
  }]);
  const rest = await inspect({ offset: 1, expectedSnapshot: first.snapshot });
  assert.equal(rest.nextOffset, null);
  assert.deepEqual(rest.items, [
    { kind: 'template-override', property: 'paragraph/spacing' },
    { kind: 'source-metadata', property: 'run/bCs/mirrored' },
    { kind: 'template-override', property: 'run/sz' },
    { kind: 'emphasis', blockPosition: 1, container: 'body', startUtf16: 0, endUtf16: 6, bold: true },
    { kind: 'emphasis', blockPosition: 1, container: 'body', startUtf16: 6, endUtf16: 7, position: 'superscript' },
    { kind: 'emphasis', blockPosition: 1, container: 'footnote', ordinal: 1, startUtf16: 0, endUtf16: 6, underline: true },
    { kind: 'emphasis', blockPosition: 2, container: 'table-cell', row: 1, column: 1, startUtf16: 0, endUtf16: 5, italic: true },
    { kind: 'emphasis', blockPosition: 3, container: 'text-box', ordinal: 1, startUtf16: 0, endUtf16: 4, italic: true },
  ]);
  const cli = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'tools/folioweave.ts', 'word', 'objects', '-'], {
      cwd: process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, FOLIOWEAVE_DATA_DIR: root, FOLIOWEAVE_LOCAL_MODE: 'manual' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.stdin.write(JSON.stringify({ ...input, limit: 1 }));
    child.stdin.end();
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI timed out')); }, 30_000);
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
    child.once('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), { tool: 'inspect_word_objects', ok: true, data: first });
  const findings = await inspect({ view: 'findings' });
  assert.ok(findings.items.some((row: { part: string }) => row.part === 'footer'));
  assert.equal(await inspect({ offset: 1 }, true), 'RESTART_PAGINATION');
  assert.equal(await inspect({ offset: 1, expectedSnapshot: findings.snapshot }, true), 'RESTART_PAGINATION');
  assert.equal(await inspect({ sourceSha256: 'a'.repeat(64) }, true), 'WORD_OBJECTS_UNAVAILABLE');
});

test('nativeTransfer blocks authored footer text and unsupported emphasis without partial approval', async t => {
  for (const [footer, source] of [
    [folio.replace('7258', 'Künye'), body],
    [folio, body.replace('<w:b/><w:bCs/>', '<w:u w:val="double"/>')],
  ]) {
    const { inspect } = await setup(t, footer, source);
    const result = await inspect();
    assert.equal(result.summary.state, 'blocked-review');
    assert.equal(result.summary.placementVerified, false);
    assert.equal(result.summary.editorReviewRequired, true);
    assert.equal(result.summary.reason, 'NATIVE_ARTICLE_CONTENT_REQUIRES_REVIEW');
    assert.deepEqual(result.items, []);
    assert.equal(result.total, 0);
  }
});
