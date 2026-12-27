import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as barrel from '../src/components/DesignDnaAndQualityViews.tsx';
import { DesignDnaView } from '../src/components/DesignDnaView.tsx';
import { QualityControlView } from '../src/components/QualityControlView.tsx';
import { ExportView } from '../src/components/ExportView.tsx';
import { SettingsView } from '../src/components/SettingsView.tsx';
import {
  getRenderStatusPresentation,
  resolveFindingWorkspaceSelection,
  summarizeDocxAccountability,
} from '../src/components/workbenchViewHelpers.ts';
import * as workbenchHook from '../src/hooks/useFolioWeaveWorkbench.ts';
import * as workbenchNavigation from '../src/hooks/workbenchNavigation.ts';
import * as workbenchSelection from '../src/hooks/workbenchSelection.ts';
import * as workbenchSession from '../src/hooks/workbenchSessionController.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readRepoFile(relativePath: string): string {
  return readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

test('DesignDnaAndQualityViews.tsx remains a backward-compatible barrel for split views and helpers', () => {
  assert.equal(barrel.DesignDnaView, DesignDnaView);
  assert.equal(barrel.QualityControlView, QualityControlView);
  assert.equal(barrel.ExportView, ExportView);
  assert.equal(barrel.SettingsView, SettingsView);
  assert.equal(barrel.resolveFindingWorkspaceSelection, resolveFindingWorkspaceSelection);
  assert.equal(barrel.summarizeDocxAccountability, summarizeDocxAccountability);
  assert.equal(barrel.getRenderStatusPresentation, getRenderStatusPresentation);
});

test('src/App.tsx lazy-imports each split view module directly instead of the barrel', () => {
  const appSource = readRepoFile('src/App.tsx');
  assert.match(appSource, /lazy\(\(\) => import\('\.\/components\/DesignDnaView\.tsx'\)/);
  assert.match(appSource, /lazy\(\(\) => import\('\.\/components\/QualityControlView\.tsx'\)/);
  assert.match(appSource, /lazy\(\(\) => import\('\.\/components\/ExportView\.tsx'\)/);
  assert.match(appSource, /lazy\(\(\) => import\('\.\/components\/SettingsView\.tsx'\)/);
  assert.doesNotMatch(appSource, /DesignDnaAndQualityViews\.tsx/);
});

test('src/main.tsx lazy-loads App, LocalPairingPage, and NativeDiscoveryOperatorConsole behind Suspense', () => {
  const mainSource = readRepoFile('src/main.tsx');
  assert.match(mainSource, /import\('\.\/App\.tsx'\)/);
  assert.match(mainSource, /import\('\.\/components\/LocalPairingPage\.tsx'\)/);
  assert.match(mainSource, /import\('\.\/components\/NativeDiscoveryOperatorConsole\.tsx'\)/);
  assert.match(mainSource, /\blazy\(/);
  assert.match(mainSource, /<Suspense\s+fallback=/);
  assert.doesNotMatch(mainSource, /^import\s+App\s+from\s+'\.\/App\.tsx'/m);
  assert.doesNotMatch(mainSource, /^import\s+\{\s*LocalPairingPage\s*\}\s+from/m);
  assert.doesNotMatch(mainSource, /^import\s+\{\s*NativeDiscoveryOperatorConsole\s*\}\s+from/m);
});

test('useFolioWeaveWorkbench.ts stays below 750 LOC and re-exports extracted pure helpers', () => {
  const hookSource = readRepoFile('src/hooks/useFolioWeaveWorkbench.ts');
  const lineCount = hookSource.split('\n').length;
  assert.ok(lineCount < 750, `Expected useFolioWeaveWorkbench.ts to be < 750 LOC, got ${lineCount}`);

  assert.equal(workbenchHook.NAV_SECTIONS, workbenchNavigation.NAV_SECTIONS);
  assert.equal(workbenchHook.TOP_NAV_LINKS, workbenchNavigation.TOP_NAV_LINKS);
  assert.equal(workbenchHook.SYNTHETIC_FIXTURES, workbenchNavigation.SYNTHETIC_FIXTURES);
  assert.equal(workbenchHook.evaluateNavigationRequest, workbenchNavigation.evaluateNavigationRequest);
  assert.equal(workbenchHook.evaluateProjectSwitch, workbenchNavigation.evaluateProjectSwitch);
  assert.equal(workbenchHook.buildProductionSteps, workbenchNavigation.buildProductionSteps);

  assert.equal(
    workbenchHook.createEmptyWorkspaceFileSelection,
    workbenchSelection.createEmptyWorkspaceFileSelection,
  );
  assert.equal(
    workbenchHook.reconcileWorkspaceFileSelection,
    workbenchSelection.reconcileWorkspaceFileSelection,
  );
  assert.equal(
    workbenchHook.resolveArchiveFileSelection,
    workbenchSelection.resolveArchiveFileSelection,
  );
  assert.equal(workbenchHook.resolvePreferredProjectId, workbenchSelection.resolvePreferredProjectId);
  assert.equal(workbenchHook.resolveSafeDesignerSelection, workbenchSelection.resolveSafeDesignerSelection);
  assert.equal(workbenchHook.workspaceSnapshotForProject, workbenchSelection.workspaceSnapshotForProject);

  assert.equal(
    workbenchHook.createWorkspaceSessionController,
    workbenchSession.createWorkspaceSessionController,
  );
});

test('vite.config.ts defines manualChunks separating React and Lucide vendor bundles', () => {
  const viteConfig = readRepoFile('vite.config.ts');
  assert.match(viteConfig, /rollupOptions/);
  assert.match(viteConfig, /manualChunks/);
  assert.match(viteConfig, /vendor-react/);
  assert.match(viteConfig, /vendor-icons/);
  assert.match(viteConfig, /lucide-react/);
});
