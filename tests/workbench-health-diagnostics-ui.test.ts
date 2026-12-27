import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import App, { SidebarHealthFooter } from '../src/App.tsx';
import { ExportView, SettingsView } from '../src/components/DesignDnaAndQualityViews.tsx';
import type { HealthResponse } from '../src/lib/api.ts';

function createSampleHealth(overrides: Partial<HealthResponse> = {}): HealthResponse {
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
      notice:
        'GEMINI_API_KEY yalnızca sunucu ortamında okunur; tarayıcıya asla gönderilmez ve uygulama açılışında otomatik model çağrısı yapılmaz.',
    },
    renderers: [
      {
        id: 'dry-run-structural-validator',
        label: 'Dry-Run Structural Validator',
        capabilities: ['dry-run-validation'],
        connected: true,
      },
      {
        id: 'adobe-indesign-uxp-bridge',
        label: 'Adobe InDesign UXP Bridge',
        capabilities: [],
        connected: false,
        reason: 'Yerel Adobe InDesign UXP köprüsü henüz bağlı değil (Faz D).',
      },
    ],
    ...overrides,
  };
}

test('SettingsView handles null health neutrally without green badges or stale Phase E MCP copy', () => {
  const html = renderToStaticMarkup(React.createElement(SettingsView, { health: null }));

  assert.match(html, /Sunucu sağlık verisi bekleniyor…/);
  assert.match(html, /Sunucu sağlık verisi ve kurtarma tanıları bekleniyor…/);
  assert.doesNotMatch(html, /text-\[#137A3B\]/);
  assert.doesNotMatch(html, /Sunucu Faz E/);
  assert.match(html, /npm run mcp:stdio/);
  assert.match(html, /Yazma İşlemleri Devre Dışı/);
  assert.match(html, /href="\/local-pairing"/);
  assert.match(html, /href="\/native-discovery"/);
});

test('SettingsView renders deploymentScope, securityNotice, empty recovery diagnostics, and operator links', () => {
  const health = createSampleHealth();
  const html = renderToStaticMarkup(React.createElement(SettingsView, { health }));

  assert.match(html, /loopback-single-user-dev-only/);
  assert.match(html, /local-durable-projects-sources-and-artifacts/);
  assert.match(html, /Yerel Eşleştirme:[\s\S]*Devre Dışı/);
  assert.match(html, /Yerel Belge Değişikliği:[\s\S]*Devre Dışı \(Salt-okunur\)/);
  assert.match(html, /Yerel eşleştirme sırrı yalnızca bu iş istasyonunda/);
  assert.match(html, /0 uyarı/);
  assert.match(html, /aktif kurtarma uyarısı bildirilmedi/);
  assert.match(html, /href="\/local-pairing"/);
  assert.match(html, /href="\/native-discovery"/);
});

test('SettingsView surfaces populated job and approval claim recovery diagnostics with wrapping and keeps nativeMutationEnabled false messaging when pairing is enabled', () => {
  const longJobDiag =
    'recovered-uncommitted-tail-entry-without-spaces-'.padEnd(110, 'j');
  const longClaimDiag =
    'approval-claim-journal-truncated-record-without-spaces-'.padEnd(110, 'c');

  const health = createSampleHealth({
    localPairingEnabled: true,
    nativeMutationEnabled: false,
    jobRecoveryDiagnostics: [longJobDiag],
    approvalClaimDiagnostics: [longClaimDiag],
  });

  const html = renderToStaticMarkup(React.createElement(SettingsView, { health }));

  assert.match(html, /Yerel Eşleştirme:[\s\S]*Etkin \(Yapılandırılmış\)/);
  assert.match(html, /Yerel Belge Değişikliği:[\s\S]*Devre Dışı \(Salt-okunur\)/);
  assert.match(html, /2 kurtarma uyarısı/);
  assert.match(html, /İş Deposu Kurtarma Tanıları \(1\)/);
  assert.match(html, /Onay Talebi Günlüğü Tanıları \(1\)/);
  assert.ok(html.includes(longJobDiag), 'Expected job recovery diagnostic to be rendered');
  assert.ok(html.includes(longClaimDiag), 'Expected approval claim diagnostic to be rendered');
  assert.match(html, /\[overflow-wrap:anywhere\]/);
});

test('ExportView preserves Native InDesign unavailability badge and exposes operator console links', () => {
  const html = renderToStaticMarkup(
    React.createElement(ExportView, {
      projectId: 'proj-1',
      plan: null,
      idmlReports: {},
      files: [],
      onRunRenderJob: async () => ({
        jobId: 'job-stub',
        status: 'not-configured',
        artifacts: [],
        warnings: [],
      }),
      onGenerateProductionOutput: async () => ({
        jobId: 'prod-stub',
        status: 'completed',
        artifacts: [],
        warnings: [],
      }),
      onLoadJobHistory: async () => [],
      isBusy: false,
    })
  );

  assert.match(html, /Native InDesign integration not yet connected/);
  assert.match(html, /InDesign Adaptör Durumunu Sorgula/);
  assert.match(html, /href="\/native-discovery"/);
  assert.match(html, /href="\/local-pairing"/);
  assert.match(html, /Stage 0 Yerel Keşif Konsolu/);
  assert.match(html, /Yerel Tarayıcı Eşleştirme/);
});

test('App SSR and SidebarHealthFooter render neutral loading fallback when health is null', () => {
  const appHtml = renderToStaticMarkup(React.createElement(App));
  assert.doesNotMatch(appHtml, /Faz: A \(IDML \+ DOCX \+ Plan\)/);
  assert.match(appHtml, /Faz: Sunucu durumu yükleniyor…/);
  assert.match(appHtml, /InDesign UXP: Durum bekleniyor/);

  const footerNullHtml = renderToStaticMarkup(
    React.createElement(SidebarHealthFooter, {
      health: null,
      onOpenSettings: () => {},
    })
  );
  assert.match(footerNullHtml, /Faz: Sunucu durumu yükleniyor…/);
  assert.match(footerNullHtml, /InDesign UXP: Durum bekleniyor/);
  assert.doesNotMatch(footerNullHtml, /text-\[#137A3B\]/);
  assert.doesNotMatch(footerNullHtml, /Kurtarma Uyarısı/);
});

test('SidebarHealthFooter binds to live phase, renderer status, and recovery warning count with settings button', () => {
  const cleanHtml = renderToStaticMarkup(
    React.createElement(SidebarHealthFooter, {
      health: createSampleHealth(),
      onOpenSettings: () => {},
    })
  );
  assert.match(cleanHtml, /Phase A\.5 — Reliability, Security &amp; Real-Document Readiness/);
  assert.match(cleanHtml, /InDesign UXP: Bağlı Değil · Değişiklik Kapalı/);
  assert.doesNotMatch(cleanHtml, /Kurtarma Uyarısı/);

  const warningHtml = renderToStaticMarkup(
    React.createElement(SidebarHealthFooter, {
      health: createSampleHealth({
        jobRecoveryDiagnostics: ['job-warning-1'],
        approvalClaimDiagnostics: ['claim-warning-1', 'claim-warning-2'],
      }),
      onOpenSettings: () => {},
    })
  );
  assert.match(warningHtml, /Kurtarma Uyarısı: 3/);
  assert.match(warningHtml, /<button[^>]*type="button"[^>]*>Ayarlar&#x27;da Tanıları İncele<\/button>/);
});
