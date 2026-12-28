import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  SCHEMA_VERSION,
  VersionedIssuePlanSchema,
  type IssuePlanTransitionAuditRecord,
  type IssueSectionConstraint,
  type VersionedIssuePlan,
} from '../packages/contracts/src/index.ts';
import {
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
} from '../packages/fixtures/src/index.ts';
import { UNASSIGNED_ARCHETYPE_ID } from '../packages/issue-planner/src/index.ts';
import { createAppServer } from '../server.ts';
import {
  evaluateHashChangeTransition,
  evaluateIssuePlanSwitch,
  formatWorkbenchHashState,
  parseWorkbenchHashState,
  resolveActiveIssuePlan,
} from '../src/hooks/useFolioWeaveWorkbench.ts';
import {
  buildCreateIssuePlanPayload,
  sanitizeClonedSectionConstraints,
} from '../src/lib/issuePlanCloning.ts';
import { ActiveIssueContextBadge } from '../src/components/ActiveIssueContextBadge.tsx';
import { IssuePlanRegistryPanel } from '../src/components/IssuePlanRegistryPanel.tsx';
import {
  IssuePlanTransitionTimeline,
  serializeTransitionAuditJson,
} from '../src/components/IssuePlanTransitionTimeline.tsx';
import { createLeasedTestProjectRepository } from './helpers/project-repository.ts';

function makePlan(overrides: Partial<VersionedIssuePlan> = {}): VersionedIssuePlan {
  return {
    schemaVersion: SCHEMA_VERSION,
    planId: 'plan-issue-01',
    projectId: 'proj-01',
    publicationId: 'pub-proj-01',
    issueTitle: 'Sayı 1 — İlk Sayı',
    issueNumber: '1',
    version: 1,
    updatedAt: '2026-10-01T10:00:00.000Z',
    status: 'proposed',
    targetPageBudget: 64,
    articles: [],
    createdBy: 'user-authored',
    nativeLayoutVerified: false,
    isSampleData: false,
    ...overrides,
  };
}

test('parseWorkbenchHashState and formatWorkbenchHashState handle nav, plan query, encoding, and skip links', () => {
  assert.deepEqual(parseWorkbenchHashState('#sayi-planlayici?plan=plan-issue-02'), {
    nav: 'sayi-planlayici',
    planId: 'plan-issue-02',
  });

  assert.deepEqual(parseWorkbenchHashState('#disa-aktarim?plan=plan%2Dissue%2D03&extra=1'), {
    nav: 'disa-aktarim',
    planId: 'plan-issue-03',
  });

  assert.deepEqual(parseWorkbenchHashState('#main-content'), {
    nav: null,
    planId: null,
  });

  assert.deepEqual(parseWorkbenchHashState(''), {
    nav: null,
    planId: null,
  });

  assert.deepEqual(parseWorkbenchHashState('#bilinmeyen-sekme?plan=plan-x'), {
    nav: null,
    planId: 'plan-x',
  });

  assert.equal(formatWorkbenchHashState('sayi-planlayici', 'plan-issue-02'), '#sayi-planlayici?plan=plan-issue-02');
  assert.equal(formatWorkbenchHashState('kontrol-merkezi', null), '#kontrol-merkezi');
  assert.equal(formatWorkbenchHashState('kontrol-merkezi', '   '), '#kontrol-merkezi');
});

test('resolveActiveIssuePlan restores matching planId and safely falls back to issuePlans[0] for foreign/missing IDs', () => {
  const plan1 = makePlan({ planId: 'plan-1', issueNumber: '1' });
  const plan2 = makePlan({ planId: 'plan-2', issueNumber: '2', issueTitle: 'Sayı 2' });

  assert.equal(resolveActiveIssuePlan([plan1, plan2], 'plan-2')?.planId, 'plan-2');
  assert.equal(resolveActiveIssuePlan([plan1, plan2], 'plan-foreign-999')?.planId, 'plan-1');
  assert.equal(resolveActiveIssuePlan([plan1, plan2], null)?.planId, 'plan-1');
  assert.equal(resolveActiveIssuePlan([], 'plan-1'), null);
});

test('evaluateIssuePlanSwitch and evaluateHashChangeTransition block switches when planner has unsaved changes', () => {
  // Clean switch allowed
  assert.deepEqual(
    evaluateIssuePlanSwitch({
      currentPlanId: 'plan-1',
      nextPlanId: 'plan-2',
      hasUnsavedIssuePlanChanges: false,
    }),
    { allowed: true, nextPlanId: 'plan-2' }
  );

  // Same plan allowed even when dirty
  assert.deepEqual(
    evaluateIssuePlanSwitch({
      currentPlanId: 'plan-1',
      nextPlanId: 'plan-1',
      hasUnsavedIssuePlanChanges: true,
    }),
    { allowed: true, nextPlanId: 'plan-1' }
  );

  // Dirty switch to another plan blocked
  const blockedSwitch = evaluateIssuePlanSwitch({
    currentPlanId: 'plan-1',
    nextPlanId: 'plan-2',
    hasUnsavedIssuePlanChanges: true,
  });
  assert.equal(blockedSwitch.allowed, false);
  if (!blockedSwitch.allowed) {
    assert.match(blockedSwitch.blockedMessage, /Kaydedilmemiş sayı planı taslağı/);
  }

  // External hashchange to another plan blocked when dirty with restoreHash
  const blockedHash = evaluateHashChangeTransition({
    currentNav: 'sayi-planlayici',
    currentPlanId: 'plan-1',
    targetHash: '#sayi-planlayici?plan=plan-2',
    hasUnsavedIssuePlanChanges: true,
  });
  assert.equal(blockedHash.kind, 'blocked');
  if (blockedHash.kind === 'blocked') {
    assert.equal(blockedHash.restoreHash, '#sayi-planlayici?plan=plan-1');
    assert.match(blockedHash.blockedMessage, /Kaydedilmemiş sayı planı taslağı/);
  }

  // External hashchange allowed when clean
  assert.deepEqual(
    evaluateHashChangeTransition({
      currentNav: 'sayi-planlayici',
      currentPlanId: 'plan-1',
      targetHash: '#disa-aktarim?plan=plan-2',
      hasUnsavedIssuePlanChanges: false,
    }),
    { kind: 'apply', nextNav: 'disa-aktarim', nextPlanId: 'plan-2' }
  );

  // Skip-to-content anchor ignored
  assert.deepEqual(
    evaluateHashChangeTransition({
      currentNav: 'sayi-planlayici',
      currentPlanId: 'plan-1',
      targetHash: '#main-content',
      hasUnsavedIssuePlanChanges: true,
    }),
    { kind: 'ignore' }
  );
});

test('buildCreateIssuePlanPayload strips articles, sanitizes cloned sectionConstraints, preserves tr-TR labels, and fails closed on conflicts', () => {
  const dirtyConstraint = {
    sectionId: 'sec-dosya',
    sectionLabel: 'İnceleme ve Şiir Özel Dosyası',
    sectionRole: 'dossier' as const,
    orderIndex: 0,
    locked: true,
    startPageParity: 'recto' as const,
    lockedStartPage: 5,
    fixedPageCount: 8,
    minPageBudget: 6,
    maxPageBudget: 12,
    extraUntrustedField: 'must-be-stripped',
  } as unknown as IssueSectionConstraint;

  const sourcePlan = makePlan({
    planId: 'plan-1',
    targetPageBudget: 64,
    articles: [
      {
        articleId: 'art-stale-1',
        position: 1,
        sectionLabel: 'İnceleme ve Şiir Özel Dosyası',
        sectionId: 'sec-dosya',
        archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
        estimatedPages: { min: 2, max: 4, source: 'heuristic-unmeasured' },
        bindingStatus: 'unassigned',
        locked: false,
        reviewRequired: true,
      },
    ],
    sectionConstraints: [dirtyConstraint],
  });

  const built = buildCreateIssuePlanPayload({
    projectId: 'proj-01',
    issueTitle: 'Sayı 2 — Güz Özel',
    issueNumber: '2',
    targetPageBudget: 64,
    cloneSourcePlan: sourcePlan,
  });

  assert.equal(built.ok, true);
  if (built.ok) {
    assert.deepEqual(built.payload.articles, []);
    assert.equal(built.payload.sectionConstraints?.length, 1);
    const cloned = built.payload.sectionConstraints![0]!;
    assert.equal(cloned.sectionId, 'sec-dosya');
    assert.equal(cloned.sectionLabel, 'İnceleme ve Şiir Özel Dosyası');
    assert.equal(cloned.locked, true);
    assert.equal(Object.hasOwn(cloned, 'extraUntrustedField'), false);
    assert.ok(built.warnings.length > 0);
  }

  // Fails closed when target budget is smaller than cloned lockedStartPage / fixedPageCount
  const budgetConflict = buildCreateIssuePlanPayload({
    projectId: 'proj-01',
    issueTitle: 'Sayı 2',
    issueNumber: '2',
    targetPageBudget: 4,
    cloneSourcePlan: sourcePlan,
  });
  assert.equal(budgetConflict.ok, false);

  // Blank issue plan omits sectionConstraints
  const blank = buildCreateIssuePlanPayload({
    projectId: 'proj-01',
    issueTitle: 'Sayı 3',
    issueNumber: '3',
    targetPageBudget: 48,
    cloneSourcePlan: null,
  });
  assert.equal(blank.ok, true);
  if (blank.ok) {
    assert.deepEqual(blank.payload.articles, []);
    assert.equal(blank.payload.sectionConstraints, undefined);
  }

  // Sanitizer rejects parity mismatch
  const badParity = sanitizeClonedSectionConstraints(
    [{ sectionId: 's1', sectionLabel: 'Açılış', startPageParity: 'recto', lockedStartPage: 4 }],
    64
  );
  assert.ok(badParity.errors.length > 0);
});

test('POST /api/issue-plans accepts cloned sectionConstraints with empty articles and GET /api/issue-plans/:id/transitions returns audit JSON', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'folioweave-registry-api-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'runtime');
  const repository = await createLeasedTestProjectRepository(dataRoot);
  await repository.ensureInitialized();

  const project = repository.createProject({
    name: 'Çok Sayılı Dergi',
    publicationTitle: 'Kültür ve Edebiyat',
  });
  await repository.ingestBuffer(
    project.projectId,
    'layout.idml',
    await buildSyntheticIdmlBuffer('threaded-story'),
    false
  );
  const docx = await repository.ingestBuffer(
    project.projectId,
    'article.docx',
    await buildSyntheticDocxBuffer('plain-article'),
    false
  );
  assert.ok(docx.article);

  const app = await createAppServer({ projectRepository: repository, dataRoot });
  const server: Server = createServer(app as unknown as import('node:http').RequestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(
    async () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      )
  );

  const baseUrl = `http://127.0.0.1:${address.port}`;
  const localToken = String(app.locals.localApiToken);
  const headers = {
    'Content-Type': 'application/json',
    'X-FolioWeave-Local-Token': localToken,
  };

  // Seed Issue 1 with a locked Turkish section
  const issue1Res = await fetch(`${baseUrl}/api/issue-plans`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      projectId: project.projectId,
      planId: 'plan-issue-1-src',
      issueTitle: 'Sayı 1 — Kış',
      issueNumber: '1',
      targetPageBudget: 64,
      articles: [
        {
          articleId: docx.article!.articleId,
          position: 1,
          sectionLabel: 'İnceleme Dosyası',
          sectionId: 'sec-inceleme',
          archetypeCandidates: [UNASSIGNED_ARCHETYPE_ID],
          estimatedPages: { min: 2, max: 3, source: 'heuristic-unmeasured' },
          bindingStatus: 'unassigned',
          locked: false,
          reviewRequired: true,
        },
      ],
      sectionConstraints: [
        {
          sectionId: 'sec-inceleme',
          sectionLabel: 'İnceleme Dosyası',
          sectionRole: 'dossier',
          orderIndex: 0,
          locked: true,
          startPageParity: 'recto',
          lockedStartPage: 5,
          fixedPageCount: 6,
        },
      ],
    }),
  });
  assert.equal(issue1Res.status, 201);
  const issue1Json = (await issue1Res.json()) as { plan: VersionedIssuePlan };

  // Build cloned Issue 2 payload (articles: [], cloned sectionConstraints)
  const built = buildCreateIssuePlanPayload({
    projectId: project.projectId,
    issueTitle: 'Sayı 2 — İlkbahar',
    issueNumber: '2',
    targetPageBudget: issue1Json.plan.targetPageBudget,
    cloneSourcePlan: issue1Json.plan,
  });
  assert.equal(built.ok, true);
  if (!built.ok) return;

  const issue2Res = await fetch(`${baseUrl}/api/issue-plans`, {
    method: 'POST',
    headers,
    body: JSON.stringify(built.payload),
  });
  const issue2Json = (await issue2Res.json()) as { plan: VersionedIssuePlan };
  assert.equal(issue2Res.status, 201, JSON.stringify(issue2Json));
  assert.deepEqual(issue2Json.plan.articles, []);
  assert.equal(issue2Json.plan.sectionConstraints?.length, 1);
  assert.equal(issue2Json.plan.sectionConstraints?.[0]?.sectionLabel, 'İnceleme Dosyası');

  // Verify snapshot includes both Issue 1 and cloned Issue 2
  const snapRes = await fetch(`${baseUrl}/api/projects/${encodeURIComponent(project.projectId)}`, {
    headers: { 'X-FolioWeave-Local-Token': localToken },
  });
  assert.equal(snapRes.status, 200);
  const snapJson = (await snapRes.json()) as { issuePlans: VersionedIssuePlan[] };
  assert.ok(snapJson.issuePlans.some((p) => p.planId === issue1Json.plan.planId));
  assert.ok(snapJson.issuePlans.some((p) => p.planId === issue2Json.plan.planId));

  // Verify approved status with empty section still fails closed (SECTION_WITHOUT_MEMBERS)
  const approvedEmpty = VersionedIssuePlanSchema.safeParse({
    ...issue2Json.plan,
    status: 'approved',
  });
  assert.equal(approvedEmpty.success, false);
  if (!approvedEmpty.success) {
    assert.ok(approvedEmpty.error.issues.some((issue) => issue.message === 'SECTION_WITHOUT_MEMBERS'));
  }

  // Verify GET /api/issue-plans/:id/transitions works for newly created plan
  const transitionsRes = await fetch(
    `${baseUrl}/api/issue-plans/${encodeURIComponent(issue2Json.plan.planId)}/transitions`,
    { headers: { 'X-FolioWeave-Local-Token': localToken } }
  );
  assert.equal(transitionsRes.status, 200);
  const transitionsJson = (await transitionsRes.json()) as { transitions: IssuePlanTransitionAuditRecord[] };
  assert.deepEqual(transitionsJson.transitions, []);
  assert.deepEqual(JSON.parse(serializeTransitionAuditJson(transitionsJson.transitions)), []);
});

test('IssuePlanRegistryPanel, IssuePlanTransitionTimeline, and ActiveIssueContextBadge render Turkish UI copy cleanly', () => {
  const plan1 = makePlan({ planId: 'plan-1', issueNumber: '1', issueTitle: 'Sayı 1 — Güz' });
  const plan2 = makePlan({ planId: 'plan-2', issueNumber: '2', issueTitle: 'Sayı 2 — Kış', version: 3 });

  const registryHtml = renderToStaticMarkup(
    React.createElement(IssuePlanRegistryPanel, {
      projectId: 'proj-01',
      issuePlans: [plan1, plan2],
      activePlan: plan2,
      isBusy: false,
      onSelectPlan: () => true,
      onCreatePlan: async () => ({ plan: plan2, warnings: [] }),
    })
  );
  assert.match(registryHtml, /Sayı Planı Kayıt Defteri \(2\)/);
  assert.match(registryHtml, /Yeni Sayı Oluştur/);
  assert.match(registryHtml, /Sayı #2/);
  assert.match(registryHtml, /Sayı 2 — Kış/);

  const timelineHtml = renderToStaticMarkup(
    React.createElement(IssuePlanTransitionTimeline, {
      plan: plan2,
      onLoadTransitions: async () => ({ transitions: [] }),
    })
  );
  assert.match(timelineHtml, /Bölüm Geçişi Denetim Zaman Çizelgesi/);
  assert.match(timelineHtml, /plan-2/);

  const badgeHtml = renderToStaticMarkup(
    React.createElement(ActiveIssueContextBadge, {
      plan: plan2,
      totalPlans: 2,
      onOpenIssuePlanner: () => {},
    })
  );
  assert.match(badgeHtml, /Aktif Sayı:/);
  assert.match(badgeHtml, /Sayı #2/);
  assert.match(badgeHtml, /Sayı Planlayıcıda Değiştir/);
});
