import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import App, { SidebarHealthFooter } from '../src/App.tsx';
import { ExportView, SettingsView } from '../src/components/DesignDnaAndQualityViews.tsx';
import {
  GlobalRecoveryBanner,
  OperatorStatusAndDiagnosticsPanel,
} from '../src/components/OperatorStatusAndDiagnosticsPanel.tsx';
import { evaluateNavigationRequest } from '../src/hooks/useFolioWeaveWorkbench.ts';
import type { HealthResponse } from '../src/lib/api.ts';
import { normalizeHealthDiagnostics } from '../src/lib/health-diagnostics.ts';

function createHealthFixture(overrides: Partial<HealthResponse> = {}): HealthResponse {
  return {
    status: 'ok',
    phase: 'Phase A.5 — Reliability, Security & Real-Document Readiness',
    storageMode: 'local-durable-projects-sources-and-artifacts',
    deploymentScope: 'loopback-single-user-dev-only',
    localPairingEnabled: false,
    nativeMutationEnabled: false,
    jobRecoveryDiagnostics: [],
    approvalClaimDiagnostics: [],
    securityNotice:
      'Yerel eşleştirme sırrı yalnızca bu iş istasyonunda açıkça yapılandırıldığında onay kaydı oluşturabilir. Yerel belge değişikliği bu sürümde devre dışıdır.',
    aiProvider: {
      available: false,
      configuredModel: 'gemini-4-argon',
      mode: 'server-side-opt-in',
      notice: 'GEMINI_API_KEY tanımlı değil.',
    },
    renderers: [
      {
        id: 'dry-run-structural-validator',
        label: 'Dry-Run Structural Validator',
        capabilities: ['validate-edit-plan'],
        connected: true,
      },
      {
        id: 'adobe-indesign-uxp-bridge',
        label: 'Adobe InDesign UXP Bridge (Faz D)',
        capabilities: [],
        connected: false,
        reason: 'Yerel Adobe InDesign UXP köprüsü henüz bağlı değil (Faz D).',
      },
    ],
    ...overrides,
  };
}

test('normalizeHealthDiagnostics handles null health neutrally without false-green flags', () => {
  const vm = normalizeHealthDiagnostics(null);
  assert.equal(vm.isLoaded, false);
  assert.equal(vm.hasRecoveryWarnings, false);
  assert.equal(vm.totalRecoveryWarnings, 0);
  assert.equal(vm.aiStatus.available, false);
  assert.equal(vm.aiStatus.isNeutral, true);
  assert.equal(vm.indesignRenderer.connected, false);
  assert.equal(vm.indesignRenderer.isNeutral, true);
  assert.equal(vm.localPairing.state, 'unknown');
  assert.equal(vm.nativeMutation.state, 'unknown');
  assert.equal(vm.securityNotice, null);
  assert.match(vm.phaseLabel, /bekleniyor/i);
  assert.equal(vm.storageModeLabel, 'Bilinmiyor (sunucu yanıtı bekleniyor)');
});

test('normalizeHealthDiagnostics normalizes clean and warning health payloads accurately', () => {
  const cleanVm = normalizeHealthDiagnostics(createHealthFixture());
  assert.equal(cleanVm.isLoaded, true);
  assert.equal(cleanVm.storageModeLabel, 'local-durable-projects-sources-and-artifacts');
  assert.equal(cleanVm.phaseLabel, 'Phase A.5 — Reliability, Security & Real-Document Readiness');
  assert.equal(cleanVm.deploymentScopeRaw, 'loopback-single-user-dev-only');
  assert.equal(cleanVm.localPairing.state, 'disabled');
  assert.equal(cleanVm.nativeMutation.state, 'disabled');
  assert.equal(cleanVm.indesignRenderer.connected, false);
  assert.equal(cleanVm.indesignRenderer.label, 'Bağlı Değil (Faz D)');
  assert.equal(cleanVm.hasRecoveryWarnings, false);
  assert.equal(cleanVm.totalRecoveryWarnings, 0);

  const warningVm = normalizeHealthDiagnostics(
    createHealthFixture({
      localPairingEnabled: true,
      jobRecoveryDiagnostics: ['  Reconciled truncated recovery tail for job-42  ', ''],
      approvalClaimDiagnostics: ['Recovered orphan claim journal entry claim-7'],
    }),
  );
  assert.equal(warningVm.localPairing.state, 'enabled');
  assert.equal(warningVm.hasRecoveryWarnings, true);
  assert.equal(warningVm.totalRecoveryWarnings, 2);
  assert.deepEqual(warningVm.jobRecoveryDiagnostics, [
    'Reconciled truncated recovery tail for job-42',
  ]);
  assert.deepEqual(warningVm.approvalClaimDiagnostics, [
    'Recovered orphan claim journal entry claim-7',
  ]);
});

test('missing or blank storageMode stays unknown instead of asserting local storage', () => {
  const missingVm = normalizeHealthDiagnostics(createHealthFixture({ storageMode: undefined }));
  const blankVm = normalizeHealthDiagnostics(createHealthFixture({ storageMode: '   ' }));
  assert.equal(missingVm.storageModeLabel, 'Bilinmiyor (depolama modu alınmadı)');
  assert.equal(blankVm.storageModeLabel, 'Bilinmiyor (depolama modu alınmadı)');
});

test('OperatorStatusAndDiagnosticsPanel renders full and compact modes across null, clean, and warning states', () => {
  const nullFullHtml = renderToStaticMarkup(
    React.createElement(OperatorStatusAndDiagnosticsPanel, { health: null, mode: 'full' }),
  );
  assert.match(nullFullHtml, /data-testid="operator-status-panel-full"/);
  assert.match(nullFullHtml, /Sunucu Yanıtı Bekleniyor/);
  assert.match(nullFullHtml, /href="\/local-pairing"/);
  assert.match(nullFullHtml, /href="\/native-discovery"/);
  assert.doesNotMatch(nullFullHtml, /text-\[#137A3B\]/);

  const warningHealth = createHealthFixture({
    localPairingEnabled: true,
    jobRecoveryDiagnostics: ['Job journal truncated tail recovered'],
    approvalClaimDiagnostics: ['Claim ledger compacted after crash'],
  });

  const fullWarningHtml = renderToStaticMarkup(
    React.createElement(OperatorStatusAndDiagnosticsPanel, { health: warningHealth, mode: 'full' }),
  );
  assert.match(fullWarningHtml, /2 Kurtarma Uyarısı/);
  assert.match(fullWarningHtml, /Job journal truncated tail recovered/);
  assert.match(fullWarningHtml, /Claim ledger compacted after crash/);
  assert.match(fullWarningHtml, /loopback-single-user-dev-only/);
  assert.match(fullWarningHtml, /Yerel belge değişikliği bu sürümde devre dışıdır/);
  assert.match(fullWarningHtml, /href="\/local-pairing"/);
  assert.match(fullWarningHtml, /href="\/native-discovery"/);

  const compactWarningHtml = renderToStaticMarkup(
    React.createElement(OperatorStatusAndDiagnosticsPanel, {
      health: warningHealth,
      mode: 'compact',
    }),
  );
  assert.match(compactWarningHtml, /data-testid="operator-status-panel-compact"/);
  assert.match(compactWarningHtml, /2 kurtarma uyarısı/);
  assert.match(compactWarningHtml, /Job journal truncated tail recovered/);
  assert.match(compactWarningHtml, /href="\/local-pairing"/);
  assert.match(compactWarningHtml, /href="\/native-discovery"/);

  const longDiagnostic = `recovery-${'x'.repeat(110)}`;
  const longWarningHtml = renderToStaticMarkup(
    React.createElement(OperatorStatusAndDiagnosticsPanel, {
      health: createHealthFixture({ jobRecoveryDiagnostics: [longDiagnostic] }),
      mode: 'full',
    }),
  );
  assert.ok(longWarningHtml.includes(longDiagnostic));
  assert.match(longWarningHtml, /break-words \[overflow-wrap:anywhere\]/);
});

test('SettingsView mounts full diagnostics panel and displays accurate read-only STDIO MCP copy', () => {
  const health = createHealthFixture({
    jobRecoveryDiagnostics: ['Recovered partial job snapshot'],
  });
  const html = renderToStaticMarkup(React.createElement(SettingsView, { health }));

  assert.match(html, /data-testid="operator-status-panel-full"/);
  assert.match(html, /Recovered partial job snapshot/);
  assert.match(html, /Salt Okunur STDIO MCP/);
  assert.match(html, /bun run mcp:stdio/);
  assert.match(html, /src\/server\/mcp\/stdio\.ts/);
  assert.match(html, /list_projects/);
  assert.match(html, /get_project_overview/);
  assert.doesNotMatch(html, /Sunucu Faz E(?:&#x27;|')de Etkinleşecek/);
  assert.match(html, /href="\/local-pairing"/);
  assert.match(html, /href="\/native-discovery"/);

  const nullHtml = renderToStaticMarkup(React.createElement(SettingsView, { health: null }));
  assert.match(nullHtml, /Sunucu Durumu Bekleniyor/);
  assert.doesNotMatch(nullHtml, /text-\[#137A3B\]/);
});

test('ExportView renders compact operator panel while preserving honest InDesign unavailability label', () => {
  const health = createHealthFixture({
    approvalClaimDiagnostics: ['Pending approval claim reconciled'],
  });
  const html = renderToStaticMarkup(
    React.createElement(ExportView, {
      projectId: 'proj-1',
      plan: null,
      idmlReports: {},
      files: [],
      health,
      onRunRenderJob: async () => ({ jobId: 'j1', status: 'not-configured', artifacts: [], warnings: [] }),
      onGenerateProductionOutput: async () => ({ jobId: 'j2', status: 'ok', artifacts: [], warnings: [] }),
      onLoadJobHistory: async () => [],
      isBusy: false,
    }),
  );

  assert.match(html, /Native InDesign integration not yet connected/);
  assert.match(html, /data-testid="operator-status-panel-compact"/);
  assert.match(html, /Pending approval claim reconciled/);
  assert.match(html, /href="\/local-pairing"/);
  assert.match(html, /href="\/native-discovery"/);
});

test('SidebarHealthFooter renders neutral fallback on null health and surfaces live phase, renderer, and recovery count', () => {
  const footerNullHtml = renderToStaticMarkup(
    React.createElement(SidebarHealthFooter, {
      health: null,
      onOpenSettings: () => {},
    }),
  );
  assert.match(footerNullHtml, /Faz: Sunucu durumu bekleniyor/);
  assert.match(footerNullHtml, /InDesign UXP: Durum bekleniyor/);
  assert.doesNotMatch(footerNullHtml, /text-\[#137A3B\]/);
  assert.doesNotMatch(footerNullHtml, /Kurtarma Uyarısı/);

  const cleanHtml = renderToStaticMarkup(
    React.createElement(SidebarHealthFooter, {
      health: createHealthFixture(),
      onOpenSettings: () => {},
    }),
  );
  assert.match(cleanHtml, /Phase A\.5 — Reliability, Security &amp; Real-Document Readiness/);
  assert.match(cleanHtml, /InDesign UXP: Bağlı Değil \(Faz D\)/);
  assert.doesNotMatch(cleanHtml, /Kurtarma Uyarısı/);

  const warningHtml = renderToStaticMarkup(
    React.createElement(SidebarHealthFooter, {
      health: createHealthFixture({
        jobRecoveryDiagnostics: ['job-warning-1'],
        approvalClaimDiagnostics: ['claim-warning-1', 'claim-warning-2'],
      }),
      onOpenSettings: () => {},
    }),
  );
  assert.match(warningHtml, /Kurtarma Uyarısı: 3/);
  assert.match(warningHtml, /<button[^>]*type="button"[^>]*>Ayarlar(?:&#x27;|')da Tanıları İncele<\/button>/);
});

test('App renders conditional global recovery banner inside #main-content and drives sidebar from health', () => {
  // 1. Null health: no recovery banner, neutral sidebar, skip-link intact
  const nullHtml = renderToStaticMarkup(React.createElement(App, { initialHealth: null }));
  assert.doesNotMatch(nullHtml, /id="global-recovery-banner"/);
  assert.match(nullHtml, /href="#main-content"[^>]*>Ana içeriğe geç<\/a>/);
  assert.match(nullHtml, /<main[^>]*id="main-content"[^>]*tabindex="-1"/);
  assert.doesNotMatch(nullHtml, /Faz: A \(IDML \+ DOCX \+ Plan\)/);
  assert.match(nullHtml, /Faz: Sunucu durumu bekleniyor/);

  // 2. Clean health (empty diagnostics): no recovery banner, live phase in sidebar
  const cleanHtml = renderToStaticMarkup(
    React.createElement(App, { initialHealth: createHealthFixture() }),
  );
  assert.doesNotMatch(cleanHtml, /id="global-recovery-banner"/);
  assert.match(cleanHtml, /Phase A\.5 — Reliability, Security &amp; Real-Document Readiness/);
  assert.match(cleanHtml, /InDesign UXP: Bağlı Değil \(Faz D\)/);

  // 3. Populated recovery diagnostics: banner rendered inside <main id="main-content">
  const warningHtml = renderToStaticMarkup(
    React.createElement(App, {
      initialHealth: createHealthFixture({
        jobRecoveryDiagnostics: ['Recovered interrupted native job j-99'],
        approvalClaimDiagnostics: ['Trimmed orphan approval claim c-12'],
      }),
    }),
  );
  assert.match(
    warningHtml,
    /<main[^>]*id="main-content"[^>]*tabindex="-1"[^>]*>[\s\S]*id="global-recovery-banner"/,
  );
  assert.match(warningHtml, /KURTARMA UYARISI \(2\)/);
  assert.match(warningHtml, /Recovered interrupted native job j-99/);
  assert.match(warningHtml, /Ayarlar(?:&#x27;|')da İncele/);
  assert.match(warningHtml, /Kurtarma Uyarısı: 2/);

  // 4. GlobalRecoveryBanner stays hidden when diagnostics are empty
  assert.equal(
    renderToStaticMarkup(
      React.createElement(GlobalRecoveryBanner, {
        health: createHealthFixture(),
        onOpenSettings: () => {},
      }),
    ),
    '',
  );

  // 5. Dirty issue-plan guard still protects navigating to ayarlar from the recovery banner
  const blocked = evaluateNavigationRequest({
    activeNav: 'sayi-planlayici',
    destination: 'ayarlar',
    hasUnsavedIssuePlanChanges: true,
  });
  assert.equal(blocked.allowed, false);
});
