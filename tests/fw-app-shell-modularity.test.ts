import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import App from '../src/App.tsx';
import {
  NAV_SECTIONS,
  SYNTHETIC_FIXTURES,
  TOP_NAV_LINKS,
  buildProductionSteps,
  evaluateNavigationRequest,
  evaluateProjectSwitch,
  resolvePreferredProjectId,
  resolveSafeDesignerSelection,
  useFolioWeaveWorkbench,
} from '../src/hooks/useFolioWeaveWorkbench.ts';
import type { WorkspaceSnapshot } from '../src/lib/api.ts';
import type {
  IdmlInspectionReport,
  ProjectRecord,
  VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readRepoFile(relativePath: string): string {
  return readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

test('AGENTS.md documents all 10 packages, current server stores, bun@1.4.0 commands, and preserves invariants', () => {
  const agents = readRepoFile('AGENTS.md');

  const expectedPackages = [
    'packages/contracts/src/index.ts',
    'packages/idml-core/src/index.ts',
    'packages/docx-core/src/index.ts',
    'packages/issue-planner/src/index.ts',
    'packages/design-dna/src/index.ts',
    'packages/story-flow/src/index.ts',
    'packages/renderer-contracts/src/index.ts',
    'packages/native-bridge/src/*',
    'packages/ai-provider/src/index.ts',
    'packages/fixtures/src/index.ts',
  ];
  for (const pkg of expectedPackages) {
    assert.ok(agents.includes(pkg), `AGENTS.md must document ${pkg}`);
  }

  const expectedServerModules = [
    'src/server/repository.ts',
    'src/server/local-pairing.ts',
    'src/server/approval-store.ts',
    'src/server/artifact-store.ts',
    'src/server/native-job-store.ts',
    'src/server/local-backup.ts',
    'src/server/mcp/server.ts',
    'src/server/mcp/stdio.ts',
  ];
  for (const mod of expectedServerModules) {
    assert.ok(agents.includes(mod), `AGENTS.md must document ${mod}`);
  }

  const expectedCommands = [
    'bun@1.4.0',
    'bun install --frozen-lockfile',
    'bun run dev',
    'bun run lint',
    'bun run test',
    'bun run build',
    'bun run e2e',
    'bun run mcp:stdio',
  ];
  for (const cmd of expectedCommands) {
    assert.ok(agents.includes(cmd), `AGENTS.md must document command/runtime: ${cmd}`);
  }

  // Ensure all 7 core invariants and Section 4 research boundary remain intact
  assert.match(agents, /## 1\. Non-Negotiable Core Invariants/);
  assert.match(agents, /Never Silently Rewrite Editorial Prose/);
  assert.match(agents, /Preserve Immutable Source Bytes & SHA-256 Fingerprints/);
  assert.match(agents, /Active vs\. Orphan Story Resolution \(`Self="uc29"` Guard\)/);
  assert.match(agents, /Honest Proof & Renderer Labelling/);
  assert.match(agents, /Deterministic Validation Before Execution/);
  assert.match(agents, /Archive & XML Security/);
  assert.match(agents, /Privacy & Git Hygiene/);
  assert.match(agents, /## 4\. Local Research Source Boundary/);
});

test('README.md documents bun@1.4.0 workflows, docs/INDEX.md, and honest native limits', () => {
  const readme = readRepoFile('README.md');
  assert.ok(readme.includes('bun install --frozen-lockfile'));
  assert.ok(readme.includes('bun run test'));
  assert.ok(readme.includes('bun run lint'));
  assert.ok(readme.includes('bun run build'));
  assert.ok(readme.includes('bun run e2e'));
  assert.ok(readme.includes('bun run mcp:stdio'));
  assert.ok(readme.includes('docs/INDEX.md'));
  assert.ok(readme.includes('TEST EDİLMEDİ'));
});

test('docs/INDEX.md catalogs active contracts separately from historical records with valid links', () => {
  const indexContent = readRepoFile('docs/INDEX.md');
  const activePos = indexContent.indexOf('## 1. Active Contracts');
  const historicalPos = indexContent.indexOf('## 2. Point-in-Time Historical Records');
  assert.ok(activePos >= 0, 'docs/INDEX.md must contain Active Contracts section');
  assert.ok(historicalPos > activePos, 'docs/INDEX.md must place Historical Records separately');

  const activeSection = indexContent.slice(activePos, historicalPos);
  const historicalSection = indexContent.slice(historicalPos);

  for (const requiredActive of [
    'AGENTS.md',
    'README.md',
    'DESIGN.md',
    'docs/security/local-data-protection.md',
    'docs/security/mcp-services.md',
    'docs/workflows/local-research-workspace.md',
    'FW-0.2.1',
    'FW-0.4.2',
  ]) {
    assert.ok(activeSection.includes(requiredActive), `Active section must list ${requiredActive}`);
  }

  for (const requiredHistorical of [
    'docs/integration/',
    'docs/reviews/',
    'docs/superpowers/',
    'docs/roadmap/',
  ]) {
    assert.ok(
      historicalSection.includes(requiredHistorical),
      `Historical section must list ${requiredHistorical}`
    );
  }

  // Verify every markdown link target inside docs/INDEX.md resolves on disk
  const linkPattern = /\[[^\]]+\]\(([^)#]+)\)/g;
  const docsDir = path.join(repoRoot, 'docs');
  let match: RegExpExecArray | null;
  let checkedLinks = 0;
  while ((match = linkPattern.exec(indexContent)) !== null) {
    const target = match[1]!;
    const resolved = path.resolve(docsDir, target);
    assert.ok(existsSync(resolved), `Link target in docs/INDEX.md must exist: ${target}`);
    checkedLinks += 1;
  }
  assert.ok(checkedLinks >= 15, 'Expected at least 15 verified doc links in docs/INDEX.md');
});

test('src/App.tsx delegates workbench state to useFolioWeaveWorkbench and preserves shell landmarks', () => {
  assert.equal(typeof useFolioWeaveWorkbench, 'function');
  assert.equal(NAV_SECTIONS.length, 9);
  assert.equal(TOP_NAV_LINKS.length, 5);
  assert.equal(SYNTHETIC_FIXTURES.length, 8);

  const appSource = readRepoFile('src/App.tsx');
  assert.ok(appSource.includes('useFolioWeaveWorkbench'));

  const html = renderToStaticMarkup(React.createElement(App));
  assert.match(html, /href="#main-content"[^>]*>Ana içeriğe geç<\/a>/);
  assert.match(html, /aria-label="Üst Hızlı Gezinme"/);
  assert.match(html, /aria-label="Ana Çalışma Alanı Bölümleri"/);
  assert.match(html, /id="active-project-select"/);
  assert.match(html, /id="main-content"[^>]*tabindex="-1"/);
  for (const section of NAV_SECTIONS) {
    assert.ok(html.includes(`${section.code}.`), `Missing nav code ${section.code}`);
    const escapedLabel = section.label.replace(/'/g, '&#x27;');
    assert.ok(
      html.includes(section.label) || html.includes(escapedLabel),
      `Missing nav label ${section.label}`
    );
  }
});

test('navigation and project-switch helpers enforce dirty issue-plan guards', () => {
  // Clean transitions succeed
  assert.deepEqual(
    evaluateNavigationRequest({
      activeNav: 'kontrol-merkezi',
      destination: 'dergi-arsivi',
      hasUnsavedIssuePlanChanges: false,
    }),
    { allowed: true, nextNav: 'dergi-arsivi' }
  );

  // Dirty sayi-planlayici blocks navigation to another tab
  const blockedNav = evaluateNavigationRequest({
    activeNav: 'sayi-planlayici',
    destination: 'mizanpaj-calisma-alani',
    hasUnsavedIssuePlanChanges: true,
  });
  assert.equal(blockedNav.allowed, false);
  if (!blockedNav.allowed) {
    assert.match(blockedNav.blockedMessage, /Kaydedilmemiş sayı planı taslağı/);
  }

  // Staying on sayi-planlayici remains allowed
  assert.deepEqual(
    evaluateNavigationRequest({
      activeNav: 'sayi-planlayici',
      destination: 'sayi-planlayici',
      hasUnsavedIssuePlanChanges: true,
    }),
    { allowed: true, nextNav: 'sayi-planlayici' }
  );

  // Project switch blocked when dirty on sayi-planlayici
  const blockedSwitch = evaluateProjectSwitch({
    activeNav: 'sayi-planlayici',
    nextProjectId: 'proj-2',
    hasUnsavedIssuePlanChanges: true,
  });
  assert.equal(blockedSwitch.allowed, false);

  assert.deepEqual(
    evaluateProjectSwitch({
      activeNav: 'kontrol-merkezi',
      nextProjectId: 'proj-2',
      hasUnsavedIssuePlanChanges: true,
    }),
    { allowed: true, nextProjectId: 'proj-2' }
  );
});

test('resolvePreferredProjectId, resolveSafeDesignerSelection, and buildProductionSteps enforce invariants', () => {
  const projects: ProjectRecord[] = [
    { projectId: 'proj-1', name: 'P1', publicationTitle: 'Pub1', createdAt: '2026-01-01', isSampleData: true },
    { projectId: 'proj-2', name: 'P2', publicationTitle: 'Pub2', createdAt: '2026-01-02', isSampleData: false },
  ];
  assert.equal(resolvePreferredProjectId(projects, 'proj-2', 'proj-1'), 'proj-2');
  assert.equal(resolvePreferredProjectId(projects, 'missing', 'proj-2'), 'proj-2');
  assert.equal(resolvePreferredProjectId(projects, 'missing', 'also-missing'), 'proj-1');
  assert.equal(resolvePreferredProjectId([], '', null), '');

  const idmlReport = {
    spreads: [{ spreadId: 'spread-1' }],
    textFrames: [
      { frameId: 'tf-1', spreadId: 'spread-1', parentStoryId: 'u310' },
      { frameId: 'tf-orphan-target', spreadId: 'spread-1', parentStoryId: 'uc29' },
    ],
    imageFrames: [],
    stories: [
      { storyId: 'u310', isActive: true, storyContext: 'document-active', editSafety: 'safe-editable' },
      { storyId: 'uc29', isActive: false, storyContext: 'orphan', editSafety: 'unsupported-read-only' },
    ],
  } as unknown as IdmlInspectionReport;

  const snapshot = {
    project: projects[1]!,
    files: [
      {
        fileId: 'file-idml-1',
        projectId: 'proj-2',
        originalName: 'issue.idml',
        sanitizedName: 'issue.idml',
        kind: 'idml',
        mimeType: 'application/zip',
        sizeBytes: 1024,
        sha256: 'a'.repeat(64),
        uploadedAt: '2026-01-02',
        status: 'parsed',
        proofKind: 'approximate-idml-preview',
        isSampleData: false,
      },
    ],
    idmlReports: { 'file-idml-1': idmlReport },
    articles: [{ articleId: 'art-1' }],
    issuePlans: [],
    issueCompositions: [],
    designProfile: {},
    archetypes: [],
  } as unknown as WorkspaceSnapshot;

  // Safe active story passes through
  assert.deepEqual(
    resolveSafeDesignerSelection(snapshot, {
      fileId: 'file-idml-1',
      frameId: 'tf-1',
      storyId: 'u310',
      articleId: 'art-1',
    }),
    {
      fileId: 'file-idml-1',
      spreadId: 'spread-1',
      frameId: 'tf-1',
      storyId: 'u310',
      articleId: 'art-1',
    }
  );

  // Orphan/unsafe storyId is stripped while valid frame/spread remain
  assert.deepEqual(
    resolveSafeDesignerSelection(snapshot, {
      fileId: 'file-idml-1',
      frameId: 'tf-orphan-target',
      storyId: 'uc29',
    }),
    {
      fileId: 'file-idml-1',
      spreadId: 'spread-1',
      frameId: 'tf-orphan-target',
    }
  );

  // Unknown frame/file is rejected
  assert.equal(
    resolveSafeDesignerSelection(snapshot, { fileId: 'file-idml-1', frameId: 'missing-frame' }),
    null
  );
  assert.equal(resolveSafeDesignerSelection(snapshot, { fileId: 'missing-file' }), null);

  const plan = { version: 3, status: 'approved', articles: [{ articleId: 'art-1' }] } as unknown as VersionedIssuePlan;
  const steps = buildProductionSteps(snapshot, plan);
  assert.equal(steps.length, 4);
  assert.equal(steps[0]?.ready, true);
  assert.equal(steps[2]?.detail, '1 makale · v3');
  assert.equal(steps[3]?.detail, 'Güncel çıktı bekleniyor');
  assert.equal(steps[3]?.ready,false);
});

test('resolveSafeDesignerSelection resolves unique bound articles from activeIssuePlan and fails closed on unsafe or ambiguous targets', () => {
  const idmlReport = {
    fileId: 'file-idml-1',
    spreads: [{ spreadId: 'spread-1' }],
    textFrames: [
      { frameId: 'tf-1', spreadId: 'spread-1', parentStoryId: 'u310' },
      { frameId: 'tf-2', spreadId: 'spread-1', parentStoryId: 'u320' },
      { frameId: 'tf-unbound', spreadId: 'spread-1', parentStoryId: 'u330' },
      { frameId: 'tf-ambiguous', spreadId: 'spread-1', parentStoryId: 'u340' },
      { frameId: 'tf-orphan', spreadId: 'spread-1', parentStoryId: 'uc29' },
      { frameId: 'tf-hidden', spreadId: 'spread-1', parentStoryId: 'u-hidden' },
      { frameId: 'tf-master', spreadId: 'spread-1', parentStoryId: 'u-master' },
    ],
    imageFrames: [],
    stories: [
      { storyId: 'u310', isActive: true, storyContext: 'document-active', editSafety: 'safe-editable' },
      { storyId: 'u320', isActive: true, storyContext: 'document-active', editSafety: 'safe-editable' },
      { storyId: 'u330', isActive: true, storyContext: 'document-active', editSafety: 'safe-editable' },
      { storyId: 'u340', isActive: true, storyContext: 'document-active', editSafety: 'safe-editable' },
      { storyId: 'uc29', isActive: false, storyContext: 'orphan', editSafety: 'unsupported-read-only' },
      { storyId: 'u-hidden', isActive: false, storyContext: 'hidden-only', editSafety: 'unsupported-read-only' },
      { storyId: 'u-master', isActive: false, storyContext: 'master-spread-only', editSafety: 'unsupported-read-only' },
    ],
  } as unknown as IdmlInspectionReport;

  const activePlan = {
    version: 1,
    status: 'proposed',
    articles: [
      { articleId: 'art-1', targetIssueFileId: 'file-idml-1', targetStoryId: 'u310' },
      { articleId: 'art-2', targetIssueFileId: 'file-idml-1', targetStoryId: 'u320' },
      { articleId: 'art-amb-1', targetIssueFileId: 'file-idml-1', targetStoryId: 'u340' },
      { articleId: 'art-amb-2', targetIssueFileId: 'file-idml-1', targetStoryId: 'u340' },
      { articleId: 'art-orphan', targetIssueFileId: 'file-idml-1', targetStoryId: 'uc29' },
      { articleId: 'art-hidden', targetIssueFileId: 'file-idml-1', targetStoryId: 'u-hidden' },
      { articleId: 'art-master', targetIssueFileId: 'file-idml-1', targetStoryId: 'u-master' },
    ],
  } as unknown as VersionedIssuePlan;

  const snapshot = {
    project: { projectId: 'proj-2', name: 'P2', publicationTitle: 'Pub2', createdAt: '2026-01-02', isSampleData: false },
    files: [
      {
        fileId: 'file-idml-1',
        projectId: 'proj-2',
        originalName: 'issue.idml',
        sanitizedName: 'issue.idml',
        kind: 'idml',
        mimeType: 'application/zip',
        sizeBytes: 1024,
        sha256: 'a'.repeat(64),
        uploadedAt: '2026-01-02',
        status: 'parsed',
        proofKind: 'approximate-idml-preview',
        isSampleData: false,
      },
    ],
    idmlReports: { 'file-idml-1': idmlReport },
    articles: [
      { articleId: 'art-1' },
      { articleId: 'art-2' },
      { articleId: 'art-amb-1' },
      { articleId: 'art-amb-2' },
      { articleId: 'art-orphan' },
      { articleId: 'art-hidden' },
      { articleId: 'art-master' },
    ],
    issuePlans: [activePlan],
    issueCompositions: [],
    designProfile: {},
    archetypes: [],
  } as unknown as WorkspaceSnapshot;

  // Quality Control jump (articleId omitted) resolves unique bound article
  assert.deepEqual(
    resolveSafeDesignerSelection(snapshot, { fileId: 'file-idml-1', frameId: 'tf-1', storyId: 'u310' }, activePlan),
    { fileId: 'file-idml-1', spreadId: 'spread-1', frameId: 'tf-1', storyId: 'u310', articleId: 'art-1' }
  );

  // Story switch carrying previous story's articleId resolves the newly selected story's unique articleId
  assert.deepEqual(
    resolveSafeDesignerSelection(snapshot, { fileId: 'file-idml-1', frameId: 'tf-2', storyId: 'u320', articleId: 'art-1' }, activePlan),
    { fileId: 'file-idml-1', spreadId: 'spread-1', frameId: 'tf-2', storyId: 'u320', articleId: 'art-2' }
  );

  // Unbound story omits articleId even if caller passed a stale articleId
  assert.deepEqual(
    resolveSafeDesignerSelection(snapshot, { fileId: 'file-idml-1', frameId: 'tf-unbound', storyId: 'u330', articleId: 'art-1' }, activePlan),
    { fileId: 'file-idml-1', spreadId: 'spread-1', frameId: 'tf-unbound', storyId: 'u330' }
  );

  // Ambiguous binding omits articleId when omitted or mismatched
  assert.deepEqual(
    resolveSafeDesignerSelection(snapshot, { fileId: 'file-idml-1', frameId: 'tf-ambiguous', storyId: 'u340' }, activePlan),
    { fileId: 'file-idml-1', spreadId: 'spread-1', frameId: 'tf-ambiguous', storyId: 'u340' }
  );
  assert.deepEqual(
    resolveSafeDesignerSelection(snapshot, { fileId: 'file-idml-1', frameId: 'tf-ambiguous', storyId: 'u340', articleId: 'art-1' }, activePlan),
    { fileId: 'file-idml-1', spreadId: 'spread-1', frameId: 'tf-ambiguous', storyId: 'u340' }
  );

  // Spread-only, orphan, hidden-only, and master-spread-only targets omit articleId
  assert.deepEqual(
    resolveSafeDesignerSelection(snapshot, { fileId: 'file-idml-1', spreadId: 'spread-1', articleId: 'art-1' }, activePlan),
    { fileId: 'file-idml-1', spreadId: 'spread-1' }
  );
  assert.deepEqual(
    resolveSafeDesignerSelection(snapshot, { fileId: 'file-idml-1', frameId: 'tf-orphan', storyId: 'uc29', articleId: 'art-orphan' }, activePlan),
    { fileId: 'file-idml-1', spreadId: 'spread-1', frameId: 'tf-orphan' }
  );
  assert.deepEqual(
    resolveSafeDesignerSelection(snapshot, { fileId: 'file-idml-1', frameId: 'tf-hidden', storyId: 'u-hidden', articleId: 'art-hidden' }, activePlan),
    { fileId: 'file-idml-1', spreadId: 'spread-1', frameId: 'tf-hidden' }
  );
  assert.deepEqual(
    resolveSafeDesignerSelection(snapshot, { fileId: 'file-idml-1', frameId: 'tf-master', storyId: 'u-master', articleId: 'art-master' }, activePlan),
    { fileId: 'file-idml-1', spreadId: 'spread-1', frameId: 'tf-master' }
  );

  // Explicit null plan fails closed and omits articleId
  assert.deepEqual(
    resolveSafeDesignerSelection(snapshot, { fileId: 'file-idml-1', frameId: 'tf-1', storyId: 'u310', articleId: 'art-1' }, null),
    { fileId: 'file-idml-1', spreadId: 'spread-1', frameId: 'tf-1', storyId: 'u310' }
  );

  // App.tsx routes LayoutWorkspaceView selection changes through updateDesignerSelection
  const appSource = readRepoFile('src/App.tsx');
  assert.match(appSource, /onWorkspaceSelectionChange=\{updateDesignerSelection\}/);
  assert.doesNotMatch(appSource, /onWorkspaceSelectionChange=\{setDesignerSelection\}/);
});
