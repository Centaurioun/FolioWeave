import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { nativeProofDependencies, renderProofPage } from '../packages/native-bridge/src/r05/pdf-inspector.ts';
import { registerProduction } from '../src/server/mcp/production.ts';
import { sha256Hex } from '../src/server/production/delivery-files.ts';
import { measureProofPage } from '../src/server/production/native-proof-page-review.ts';
import { createEmptyNativeStageLedger } from '../src/server/production/neon106/native-run-stages.ts';
import { closeAllProofChannels, revokeProof, shareProof } from '../src/server/production/proof-channel.ts';
import { fingerprint } from '../src/server/agent-proposal-store.ts';
import { proofReview } from '../src/server/production/proof-review.ts';
import { runVisualProofVerification, type RunVisualProofVerificationInput } from '../src/server/production/visual-proof-verification.ts';
import type { ProjectRepository } from '../src/server/repository.ts';
import { buildValidTwoPagePdfBuffer } from './helpers/m7-native-mock.ts';

const hash = 'a'.repeat(64);
const key = { projectId: 'synthetic', planId: 'plan', compositionId: 'composition', derivativeSha256: hash };

async function workspace(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fw-proof-coverage-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function png(pageNumber: number) {
  const bytes = Buffer.from('synthetic-page-' + pageNumber);
  return { bytes, metadata: { pageNumber, pageLabel: null, pngSha256: sha256Hex(bytes), widthPx: 64, heightPx: 64, dpi: 72 } };
}

async function inputFixture(t: TestContext): Promise<RunVisualProofVerificationInput> {
  const pdfPath = join(await workspace(t), 'proof.pdf');
  await writeFile(pdfPath, buildValidTwoPagePdfBuffer());
  return {
    proofOrigin: 'rendered-png-proof', pdfPath, totalPages: 2, articleSpans: [],
    preflightMetrics: { oversetStories: 0, missingFonts: 0, brokenLinks: 0, lowResolutionImages: 0, emptyFrames: 0 },
    tooling: {
      inspectPdf: async () => ({ pageCount: 2, pagesText: ['private manuscript', '  '], extractionMethod: 'fixture' }),
      inspectFonts: async () => ({ ok: true, method: 'pdffonts', fontCount: 1, unembeddedCount: 0, missingExpectedFont: false }),
      renderPngs: async () => [png(1), png(2)],
    },
  };
}

test('proof preflight rejects missing, duplicate, swapped, extra and digest-mismatched pages', async t => {
  const input = await inputFixture(t);
  for (const pages of [
    [png(1)], [png(1), png(1)], [png(2), png(1)], [png(1), png(2), png(3)],
    [png(1), { ...png(2), bytes: png(1).bytes }],
  ]) {
    const report = await runVisualProofVerification({ ...input, tooling: { ...input.tooling, renderPngs: async () => pages } });
    assert.equal(report.preflight.passed, false);
    assert.equal(report.nativeLayoutVerified, false);
    assert.ok(report.errors.some(error => error.includes('PNG page count')));
  }
  await assert.rejects(runVisualProofVerification({ ...input, totalPages: Infinity }), /INVALID_VISUAL_PROOF_PAGE_COUNT/);
});

test('proof distinguishes no extracted text, absent metrics, unavailable tools and a stale PDF', async t => {
  const input = await inputFixture(t);
  const report = await runVisualProofVerification(input);
  assert.deepEqual(report.textCoverage, { withText: 1, withoutText: 1, unassessed: 0, noTextPages: [2], truncated: false });
  assert.equal(report.nativeLayoutVerified, false, 'an injected renderer cannot attest a native layout');
  assert.equal(report.proofClassification, 'unverified-origin');
  assert.equal(report.renderedProofVerified, false);
  assert.equal(report.visualApprovalRequired, true);
  const unmeasured = await runVisualProofVerification({ ...input, preflightMetrics: undefined });
  assert.equal(unmeasured.preflight.passed, false);
  const unavailable = await runVisualProofVerification({ ...input, tooling: { ...input.tooling,
    inspectPdf: async () => { throw new Error('private path'); }, inspectFonts: async () => { throw new Error('private name'); },
  } });
  assert.equal(unavailable.textCoverage.unassessed, 2);
  assert.equal(unavailable.preflight.passed, false);
  assert.doesNotMatch(JSON.stringify(unavailable), /private/);
  const stale = await runVisualProofVerification({ ...input, tooling: { ...input.tooling,
    renderPngs: async () => {
      await writeFile(input.pdfPath, buildValidTwoPagePdfBuffer({ includeUnembeddedFont: true }));
      return [png(1), png(2)];
    },
  } });
  assert.equal(stale.textCoverage.unassessed, 2);
  assert.equal(stale.renderedPages.length, 0);
  assert.equal(stale.preflight.passed, false);
  assert.equal(stale.publicationApproved, false);
});

test('draft re-renders exactly one synthetic PDF page, reporting different pixels and unembedded fonts separately', async t => {
  const { pdfinfo, pdftotext } = await nativeProofDependencies();
  if (!pdfinfo || !pdftotext) return t.skip('Poppler PDF text tools unavailable');
  const pdf = buildValidTwoPagePdfBuffer({ includeUnembeddedFont: true });
  const pdfPath = join(await workspace(t), 'proof.pdf');
  await writeFile(pdfPath, pdf);
  const rendered = await renderProofPage(pdf, 2, 2, 1920).catch((error: Error) => {
    if (error.message === 'PROOF_RENDERER_UNAVAILABLE') return undefined;
    throw error;
  });
  if (!rendered) return t.skip('Poppler renderer unavailable');
  const standalone = await runVisualProofVerification({ proofOrigin: 'rendered-png-proof', pdfPath, totalPages: 2, articleSpans: [] });
  assert.equal(standalone.renderedProofVerified, true);
  assert.equal(standalone.proofClassification, 'rendered-unverified-origin');
  assert.equal(standalone.nativeLayoutVerified, false);
  const ledger = createEmptyNativeStageLedger({ ...key, runRef: hash, planVersion: 1 });
  const page = { ...png(2).metadata, pngSha256: sha256Hex(rendered) };
  const selection = { pdfPath, pageCount: 2, page, stage: 'native_proof_render' as const };
  const measured = await measureProofPage(selection, pdf, ledger);
  assert.equal(measured.renderComparison, 'matched');
  assert.equal(measured.pageText, 'extracted');
  assert.equal(measured.otherPageRendersUnchecked, 1);
  assert.equal(measured.visualReview, 'required');
  assert.equal(measured.overset, 'not-measured');
  assert.equal(measured.imageQc, null);
  assert.ok(measured.reasons.includes(measured.fonts.state === 'measured' ? 'UNEMBEDDED_FONTS' : 'FONT_EMBEDDING_UNASSESSED'));
  assert.doesNotMatch(JSON.stringify(measured), /Proof Page|Helvetica|proof\.pdf/);
  const changed = await measureProofPage({ ...selection, page: png(2).metadata }, pdf, ledger);
  assert.equal(changed.renderComparison, 'different');
  assert.ok(changed.reasons.includes('PAGE_RENDER_DIFFERS'));
  const mismatch = await measureProofPage({ ...selection, pageCount: 3 }, pdf, ledger);
  assert.equal(mismatch.pageText, 'unassessed');
  assert.equal(mismatch.measuredPdfPages, 2);
  assert.ok(mismatch.reasons.includes('PDF_PAGE_COUNT_MISMATCH'));
});

function receiptFixture() {
  return {
    pages: 14, pdf: { sha256: hash }, reopenedLinkRoots: { inside: 0, outside: 0, unresolved: 0 },
    graphicReview: { total: 0, measured: 0, lowestResolutions: [] },
    fitChanges: [{ position: 1, tracking: -5, attempts: 1 }], images: [{ pageIndex: 13 }],
    spreadPages: [[1], [2, 3, 4], [5, 6, 7, 8, 9, 10, 11, 12], [13, 14]],
    articles: [{ position: 1, firstComposedPageIndex: 1, lastComposedPageIndex: 12,
      occupiedPageIndices: [1, 12], emptyFrameCount: 0, unmeasuredFrameCount: 0, singleLineFramePageIndices: [12] }],
  } as unknown as Parameters<typeof proofReview>[0];
}

test('frame coverage uses measured indices and actual spreads, leaving gaps unassessed', () => {
  const receipt = receiptFixture();
  const first = proofReview(receipt, 0, 300);
  assert.equal(first.pageCoverage.observed, 3);
  assert.equal(first.pageCoverage.unassessed, 11);
  assert.equal(first.pageCoverage.items.length, 12);
  assert.deepEqual(first.pageCoverage.items[1].reasons, ['opening', 'TRACKING_ADJUSTED', 'adjusted-spread']);
  assert.deepEqual(first.pageCoverage.items[3], { page: 4, occupancy: 'unassessed', reasons: ['adjusted-spread'] });
  assert.equal(first.pageCoverage.nextOffset, 12);
  assert.equal(first.nextOffset, null, 'findings have their own cursor');
  receipt.articles[0].occupiedPageIndices!.push(14);
  assert.throws(() => proofReview(receipt, 0, 300), /PAGE_OUTSIDE_PROOF/);
});

test('review_native_proof can fetch the last coverage window when there are only two findings', async t => {
  const root = await workspace(t);
  const { grant } = await shareProof(root, 'synthetic-editor', false, () => true,
    async query => proofReview(receiptFixture(), query.offset, query.minimumPpi!));
  t.after(() => revokeProof('synthetic-editor', grant));
  const composition = { ...key, schemaVersion: '1.0.0', planVersion: 1, jobId: 'job',
    idmlSourceFileId: 'layout', idmlSourceSha256: hash, requestDigest: hash, lifecycleStatus: 'completed',
    derivativeArtifactId: 'derivative', qcArtifactId: 'qc', classification: 'structurally-composed',
    warnings: [], overset: 'not-measured', nativeLayoutVerified: false,
    articles: [{ articleId: 'a', docxFileId: 'd', docxSha256: hash, targetStoryId: 'story', blocks: [] }],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const repository = { getProject: () => ({ isSampleData: false }), getIssueComposition: () => composition,
    getIssuePlan: () => ({ ...key, version: 1, articles: composition.articles }) } as unknown as ProjectRepository;
  const server = new McpServer({ name: 'synthetic-proof', version: '1' });
  registerProduction(server, async () => repository, { root, proposals: false, inbox: false });
  const client = new Client({ name: 'synthetic-client', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });
  async function review(offset: number) {
    const reply = await client.callTool({ name: 'review_native_proof', arguments: { ...key, expectedVersion: 1, grant, offset } });
    const text = (reply.content as Array<{ text: string }>)[0].text;
    assert.notEqual(reply.isError, true, text);
    assert.ok(Buffer.byteLength(text) < 24576);
    return JSON.parse(text).data as ReturnType<typeof proofReview>;
  }
  const first = await review(0);
  const last = await review(first.pageCoverage.nextOffset!);
  assert.deepEqual(last.pageCoverage.items.map(item => item.page), [13, 14]);
  assert.ok(last.pageCoverage.items[0].reasons.includes('SINGLE_LINE_FRAME'));
  assert.equal(last.pageCoverage.nextOffset, null);
  assert.equal(last.publicationApproved, false);
});

test('closeAllProofChannels tears down proof review sockets and removes /tmp/fw-proof-* directories', async t => {
  const root = await workspace(t);
  t.after(() => closeAllProofChannels());
  const { grant } = await shareProof(root, 'synthetic-editor', false, () => true,
    async query => proofReview(receiptFixture(), query.offset, query.minimumPpi!));
  const folder = '/tmp/fw-proof-' + fingerprint(grant).slice(0, 48);
  assert.equal(existsSync(join(folder, 'p')), true);
  await closeAllProofChannels();
  assert.equal(existsSync(folder), false);
});
