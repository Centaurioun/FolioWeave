import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { nextEditorialAction } from '../src/hooks/r27/editorialGuide.ts';
import { IssueNextAction } from '../src/components/IssueNextAction.tsx';
import { PublicationTemplates } from '../src/components/PublicationTemplates.tsx';
import { buildProductionSteps, issueOutputState } from '../src/hooks/r27/workbenchMetadata.ts';
import { readDraftResult } from '../src/hooks/useAutomaticDraft.tsx';
import type { WorkspaceSnapshot } from '../src/lib/api.ts';
import type { IssueCompositionRecordV2, VersionedIssuePlan } from '../packages/contracts/src/index.ts';

const projectId = 'synthetic-project';
const word = { fileId: 'doc', projectId, kind: 'docx', status: 'parsed', sha256: 'a'.repeat(64), isSampleData: false };
const layout = { ...word, fileId: 'idml', kind: 'idml', sha256: 'b'.repeat(64) };

function workspace(): WorkspaceSnapshot {
  return {
    project: { projectId, isSampleData: false },
    files: [{ ...word }, { ...layout }],
    articles: [{ articleId: 'article', sourceFileId: word.fileId, sourceSha256: word.sha256, isSampleData: false }],
    idmlReports: {
      idml: {
        ...layout,
        stories: [{ storyId: 'story', isActive: true, storyContext: 'document-active', editSafety: 'safe-editable', unsupportedConstructs: [] }],
        textFrames: [{ parentStoryId: 'story', parentStoryResolved: true, isVisible: true, spreadType: 'document-spread' }],
      },
    },
    issuePlans: [], issueCompositions: [],
  } as unknown as WorkspaceSnapshot;
}

function plan(): VersionedIssuePlan {
  return {
    projectId, planId: 'plan', version: 3, status: 'proposed', isSampleData: false,
    articles: [{ articleId: 'article', position: 1, targetStoryId: 'story', targetIssueFileId: 'idml', bindingStatus: 'confirmed' }],
  } as VersionedIssuePlan;
}

function output(): IssueCompositionRecordV2 {
  const now = '2026-01-01T00:00:00Z';
  return {
    schemaVersion: '1.0.0', compositionId: 'synthetic-issue', jobId: 'job', projectId, planId: 'plan', planVersion: 3,
    idmlSourceFileId: layout.fileId, idmlSourceSha256: layout.sha256,
    articles: [{ articleId: 'article', targetStoryId: 'story', docxFileId: word.fileId, docxSha256: word.sha256, blocks: [] }],
    requestDigest: 'c'.repeat(64), lifecycleStatus: 'completed', derivativeArtifactId: 'idml-copy',
    derivativeSha256: 'd'.repeat(64), qcArtifactId: 'qc', classification: 'structurally-composed', warnings: [],
    overset: 'not-measured', nativeLayoutVerified: false, createdAt: now, updatedAt: now,
  };
}

test('guide keeps sample, changed and partial manuscripts separate from usable Word documents', () => {
  const snap = workspace();
  snap.project.isSampleData = true;
  assert.equal(nextEditorialAction(snap, null, true), null);
  snap.project.isSampleData = false;
  snap.files[0].isSampleData = true;
  assert.equal(nextEditorialAction(snap, null, true)?.label, 'Sayı klasörünü seç');
  snap.files[0].isSampleData = false;
  snap.files[0].status = 'partially-parsed';
  assert.equal(nextEditorialAction(snap, null, true)?.label, 'Yazıları incele');
  snap.files[0].status = 'parsed';
  snap.files[0].sha256 = 'f'.repeat(64);
  assert.equal(nextEditorialAction(snap, null, true)?.label, 'Yazıları incele');
  snap.files[0].sha256 = word.sha256;
  snap.files[1].projectId = 'other';
  assert.equal(nextEditorialAction(snap, null, true)?.section, 'dergi-arsivi');
});

test('duplicates count once, and a saved issue takes priority over starting a second draft', () => {
  const snap = workspace();
  snap.files.push({ ...snap.files[1], fileId: 'another' });
  assert.equal(buildProductionSteps(snap, null)[1].section, 'dergi-arsivi');
  snap.files[2].sha256 = 'e'.repeat(64);
  assert.equal(buildProductionSteps(snap, null)[1].section, 'tasarim-dnasi');
  assert.equal(nextEditorialAction(snap, null, true)?.section, 'issue-builder');
  assert.equal(nextEditorialAction(snap, null, false)?.section, 'sayi-planlayici');
  const empty = { ...plan(), planId: 'empty', articles: [] };
  snap.issuePlans = [empty, plan()];
  assert.equal(nextEditorialAction(snap, empty, true)?.section, 'choose-issue');
});

test('guidance flags both sides of a collision, stale IDML and invisible text frames', () => {
  const snap = workspace();
  const issue = plan();
  assert.equal(nextEditorialAction(snap, issue, true)?.section, 'kalite-kontrol');
  snap.idmlReports.idml.textFrames[0].isVisible = false;
  assert.equal(nextEditorialAction(snap, issue, true)?.section, 'sayi-planlayici');
  snap.idmlReports.idml.textFrames[0].isVisible = true;
  snap.idmlReports.idml.sha256 = word.sha256;
  assert.equal(nextEditorialAction(snap, issue, true)?.section, 'sayi-planlayici');
  snap.idmlReports.idml.sha256 = layout.sha256;
  issue.articles.push({ ...issue.articles[0], position: 2, articleId: 'article2' });
  snap.articles.push({ ...snap.articles[0], articleId: 'article2' });
  assert.match(nextEditorialAction(snap, issue, true)!.message, /1, 2/);
});

test('output guidance is scoped to the active project, version and source bindings', () => {
  const snap = workspace();
  const issue = plan();
  const record = output();
  snap.issueCompositions = [{ ...record, projectId: 'other' }, { ...record, planVersion: 2 }];
  assert.equal(issueOutputState(snap, issue), 'none');
  snap.issueCompositions.push(record);
  assert.equal(issueOutputState(snap, issue), 'structural');
  assert.equal(nextEditorialAction(snap, issue, true)?.label, 'InDesign seçeneklerine git');
  record.articles[0].targetStoryId = 'stale';
  assert.equal(issueOutputState(snap, issue), 'review');
  assert.equal(nextEditorialAction(snap, issue, true)?.label, 'İşlemleri incele');
  assert.equal(buildProductionSteps(snap, issue)[3].ready, false);
});

test('automatic reference actions do not point at the hidden manual approval queue', () => {
  const snap = workspace();
  snap.files.push({ ...snap.files[1], fileId: 'second', sha256: 'c'.repeat(64) });
  const render = (automatic: boolean) => renderToStaticMarkup(React.createElement(PublicationTemplates,
    { snapshot: snap, disabled: false, automatic, onChanged: async () => true }));
  assert.match(render(false), /Dönemi onaya gönder/);
  assert.match(render(true), /Tasarım dönemini kaydet/);
  assert.doesNotMatch(render(true), /onaya gönder/);
  const guide = renderToStaticMarkup(React.createElement(IssueNextAction,
    { snapshot: snap, plan: null, navigate: () => {}, canDraft: true }));
  assert.match(guide, /Referansları incele/);
  assert.doesNotMatch(guide, /synthetic-project|[a-f0-9]{64}/);
});

test('draft recovery reads only the original request and rejects unknown or interrupted states', async () => {
  const key = 'd'.repeat(64);
  const abort = new AbortController();
  const responses = ['pending', 'applied', 'partial', 'uncertain', 'stale', 'unexpected'];
  const read = async (url: RequestInfo | URL, options?: RequestInit) => {
    assert.equal(url, '/api/editor-proposals/' + key + '/status');
    assert.equal(options?.method ?? 'GET', 'GET');
    assert.equal(options?.cache, 'no-store');
    return Response.json({ state: responses.shift() });
  };
  assert.equal(await readDraftResult('invalid', abort.signal, read), 'unconfirmed');
  for (const expected of ['applied', 'unconfirmed', 'unconfirmed', 'closed', 'unconfirmed']) {
    assert.equal(await readDraftResult(key, abort.signal, read), expected);
  }
  assert.equal(responses.length, 0);
  abort.abort();
  assert.equal(await readDraftResult(key, abort.signal, async () => { throw Error('unexpected read'); }), 'unconfirmed');
});
