import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { buildScrubbedChildEnv } from './child-env.ts';
import {
  COORDINATED_HOST_LOCK_PATH,
  HostLockConflictError,
  withDurableHostLock,
} from './durable-host-lock.ts';
import {
  createOsascriptAppleEventRunner,
  DEFAULT_HOST_RUNTIME_JSX_PATH,
} from './appleevent-runner.ts';
import {
  createMacOSHostInventorySource,
  inspectLocalInDesignHost,
  type DiscoveredInDesignInstallation,
  type LocalHostPreflightReport,
} from './pilot-preflight.ts';
import { assertHostIdleAndClean, HostPreflightError } from './preflight.ts';

const execFileAsync = promisify(execFile);

export const LIVE_NATIVE_BRIDGE_CAPABILITIES: readonly string[] = Object.freeze([
  'export-idml-from-indd',
  'compose-multi-article',
  'issue-images',
  'paragraph-flow',
  'fit-overset-tracking',
  'adjust-story-fit',
  'update-toc-and-folios',
  'apply-selective-story-revision',
  'inspect-composed-document',
  'save-indd-derivative',
  'export-pdf-proof',
]);

export interface LiveBridgeAuthorityContext {
  readonly automaticLocal: boolean;
  readonly localPairingEnabled: boolean;
  readonly sessionAuthenticated: boolean;
  readonly executionAuthorityProvisioned: boolean;
  readonly approvalKeyConfigured: boolean;
}

export interface LiveBridgeProbeSnapshot {
  readonly probed: boolean;
  readonly connected: boolean;
  readonly busy: boolean;
  readonly selectedAppName: string | null;
  readonly bundleVersion: string | null;
  readonly installations: readonly DiscoveredInDesignInstallation[];
  readonly hostName: string | null;
  readonly hostVersion: string | null;
  readonly openDocumentCount: number | null;
  readonly modalState: boolean | null;
  readonly probedAt: string | null;
  readonly reason: string;
}

export interface LiveBridgeHealthEvaluation {
  readonly nativeMutationEnabled: boolean;
  readonly connected: boolean;
  readonly capabilities: readonly string[];
  readonly reason: string;
  readonly probe: LiveBridgeProbeSnapshot;
}

const probeCacheByContext = new WeakMap<object, LiveBridgeProbeSnapshot>();

async function isHostRuntimeJsxSafe(): Promise<boolean> {
  try {
    const st = await lstat(DEFAULT_HOST_RUNTIME_JSX_PATH);
    return st.isFile() && !st.isSymbolicLink() && (st.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

async function isCoordinatedHostLockPresent(): Promise<boolean> {
  try {
    await lstat(COORDINATED_HOST_LOCK_PATH);
    return true;
  } catch {
    return false;
  }
}

async function isAppProcessRunning(appName: string): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  try {
    await execFileAsync('/usr/bin/pgrep', ['-f', `${appName}.app/Contents/MacOS/`], {
      shell: false,
      timeout: 1500,
      maxBuffer: 16 * 1024,
      env: buildScrubbedChildEnv(),
    });
    return true;
  } catch {
    return false;
  }
}

export function isAuthorityAuthorizedForLiveNative(auth: LiveBridgeAuthorityContext): boolean {
  if (!auth.executionAuthorityProvisioned || !auth.approvalKeyConfigured || !auth.localPairingEnabled) {
    return false;
  }
  return auth.automaticLocal || auth.sessionAuthenticated;
}

function buildUnprobedSnapshot(inventory: LocalHostPreflightReport): LiveBridgeProbeSnapshot {
  const installed = inventory.installation === 'installed';
  const appLabel = inventory.selectedAppName ?? 'Adobe InDesign';
  const reason =
    process.platform !== 'darwin'
      ? 'Adobe InDesign yerel köprüsü yalnızca macOS üzerinde desteklenir.'
      : !installed
        ? 'Yerel Adobe InDesign kurulumu doğrulanamadı; canlı köprü henüz bağlı değil.'
        : `${appLabel} (${inventory.bundleVersion ?? 'bilinmeyen sürüm'}) bulundu; canlı bağlantı henüz yoklanmadı.`;

  return {
    probed: false,
    connected: false,
    busy: false,
    selectedAppName: inventory.selectedAppName ?? null,
    bundleVersion: inventory.bundleVersion ?? null,
    installations: inventory.installations,
    hostName: null,
    hostVersion: null,
    openDocumentCount: null,
    modalState: null,
    probedAt: null,
    reason,
  };
}

export function recordLiveBridgeStatus(contextKey: object, snapshot: LiveBridgeProbeSnapshot): void {
  probeCacheByContext.set(contextKey, snapshot);
}

export function recordLiveBridgeExecutionResult(
  contextKey: object,
  info: {
    readonly ok: boolean;
    readonly appName?: string | null;
    readonly hostName?: string | null;
    readonly hostVersion?: string | null;
    readonly reason?: string;
  },
): void {
  const prev = probeCacheByContext.get(contextKey);
  probeCacheByContext.set(contextKey, {
    probed: true,
    connected: info.ok,
    busy: false,
    selectedAppName: info.appName ?? prev?.selectedAppName ?? null,
    bundleVersion: prev?.bundleVersion ?? null,
    installations: prev?.installations ?? [],
    hostName: info.hostName ?? prev?.hostName ?? null,
    hostVersion: info.hostVersion ?? prev?.hostVersion ?? null,
    openDocumentCount: info.ok ? 0 : prev?.openDocumentCount ?? null,
    modalState: info.ok ? false : prev?.modalState ?? null,
    probedAt: new Date().toISOString(),
    reason: info.reason ?? (info.ok ? 'Yerel Adobe InDesign köprüsü doğrulandı ve aktif.' : 'Yerel InDesign köprüsü yanıt vermedi.'),
  });
}

function buildIdleSnapshot(
  appName: string,
  inventory: LocalHostPreflightReport,
  idle: Awaited<ReturnType<typeof assertHostIdleAndClean>>,
  probedAt: string,
): LiveBridgeProbeSnapshot {
  return {
    probed: true,
    connected: true,
    busy: false,
    selectedAppName: appName,
    bundleVersion: inventory.bundleVersion ?? null,
    installations: inventory.installations,
    hostName: idle.hostName,
    hostVersion: idle.hostVersion,
    openDocumentCount: idle.openDocCount,
    modalState: idle.modalState,
    probedAt,
    reason: `${appName} (${idle.hostVersion}) canlı köprüye bağlı ve hazır.`,
  };
}

function buildProbeFailureSnapshot(
  appName: string,
  inventory: LocalHostPreflightReport,
  error: unknown,
  probedAt: string,
): LiveBridgeProbeSnapshot {
  if (error instanceof HostPreflightError && error.code === 'HOST_DIRTY_OPEN_DOCUMENTS') {
    const details = error.details as { documentCount?: number; host?: { name?: string; version?: string } } | undefined;
    return {
      probed: true,
      connected: true,
      busy: true,
      selectedAppName: appName,
      bundleVersion: inventory.bundleVersion ?? null,
      installations: inventory.installations,
      hostName: details?.host?.name ?? appName,
      hostVersion: details?.host?.version ?? null,
      openDocumentCount: details?.documentCount ?? null,
      modalState: false,
      probedAt,
      reason: `${appName} bağlı ancak açık belge bulunuyor (${String(details?.documentCount ?? '?')} belge); yeni yayın için belgeler kapalı olmalıdır.`,
    };
  }
  return {
    probed: true,
    connected: false,
    busy: false,
    selectedAppName: appName,
    bundleVersion: inventory.bundleVersion ?? null,
    installations: inventory.installations,
    hostName: null,
    hostVersion: null,
    openDocumentCount: null,
    modalState: null,
    probedAt,
    reason: error instanceof Error ? error.message : 'Yerel InDesign köprü yoklaması başarısız oldu.',
  };
}

function hasUsableHostPrerequisites(inventory: LocalHostPreflightReport, jsxSafe: boolean): boolean {
  return (
    process.platform === 'darwin' &&
    inventory.installation === 'installed' &&
    Boolean(inventory.selectedAppName) &&
    inventory.documentedPluginMinimum === 'met' &&
    jsxSafe
  );
}

async function runActiveHostBridgeProbe(
  inventory: LocalHostPreflightReport,
  options: { readonly allowLaunch?: boolean; readonly timeoutMs?: number },
): Promise<LiveBridgeProbeSnapshot> {
  const nowIso = new Date().toISOString();
  const jsxSafe = await isHostRuntimeJsxSafe();
  if (!hasUsableHostPrerequisites(inventory, jsxSafe)) {
    return {
      ...buildUnprobedSnapshot(inventory),
      probed: true,
      probedAt: nowIso,
      reason: 'Yerel Adobe InDesign köprüsü ön koşulları karşılanmıyor.',
    };
  }
  const appName = inventory.selectedAppName!;
  if (await isCoordinatedHostLockPresent()) {
    return {
      ...buildUnprobedSnapshot(inventory),
      probed: true,
      connected: true,
      busy: true,
      hostName: appName,
      hostVersion: inventory.bundleVersion ?? null,
      probedAt: nowIso,
      reason: `${appName} şu anda aktif bir koordineli yayın kilidi altında çalışıyor.`,
    };
  }
  if (!options.allowLaunch && !(await isAppProcessRunning(appName))) {
    return {
      ...buildUnprobedSnapshot(inventory),
      probed: true,
      probedAt: nowIso,
      reason: `${appName} kurulu ancak şu an açık değil.`,
    };
  }
  try {
    const idle = await withDurableHostLock(
      `live-bridge-probe-${randomUUID().slice(0, 8)}`,
      async (durableLock) => {
        const runner = createOsascriptAppleEventRunner({ appName, durableLock });
        return await assertHostIdleAndClean(runner, { timeoutMs: options.timeoutMs ?? 8000 });
      },
      { lockFilePath: COORDINATED_HOST_LOCK_PATH, heartbeatIntervalMs: 0 },
    );
    return buildIdleSnapshot(appName, inventory, idle, nowIso);
  } catch (error) {
    if (error instanceof HostLockConflictError) {
      return {
        ...buildUnprobedSnapshot(inventory),
        probed: true,
        connected: true,
        busy: true,
        hostName: appName,
        hostVersion: inventory.bundleVersion ?? null,
        probedAt: nowIso,
        reason: `${appName} şu anda aktif bir koordineli yayın kilidi altında çalışıyor.`,
      };
    }
    return buildProbeFailureSnapshot(appName, inventory, error, nowIso);
  }
}

export function hasCachedLiveBridgeProbe(contextKey: object): boolean {
  return probeCacheByContext.has(contextKey);
}

export async function probeLiveNativeBridge(
  contextKey: object,
  auth: LiveBridgeAuthorityContext,
  options: { readonly allowLaunch?: boolean; readonly timeoutMs?: number } = {},
): Promise<LiveBridgeHealthEvaluation> {
  const inventory = await inspectLocalInDesignHost(createMacOSHostInventorySource());
  const snapshot = await runActiveHostBridgeProbe(inventory, options);
  probeCacheByContext.set(contextKey, snapshot);
  const authorized = isAuthorityAuthorizedForLiveNative(auth);
  const nativeMutationEnabled = authorized && snapshot.connected;
  return {
    nativeMutationEnabled,
    connected: snapshot.connected,
    capabilities: snapshot.connected ? LIVE_NATIVE_BRIDGE_CAPABILITIES : [],
    reason: authorized ? snapshot.reason : 'Koordineli yerel yürütme yetkisi veya eşleştirme etkin değil.',
    probe: snapshot,
  };
}

function buildOptInLiveSnapshot(inventory: LocalHostPreflightReport): LiveBridgeProbeSnapshot {
  const appName = inventory.selectedAppName ?? 'Adobe InDesign';
  return {
    probed: true,
    connected: true,
    busy: false,
    selectedAppName: inventory.selectedAppName ?? null,
    bundleVersion: inventory.bundleVersion ?? null,
    installations: inventory.installations,
    hostName: inventory.selectedAppName ?? null,
    hostVersion: inventory.bundleVersion ?? null,
    openDocumentCount: 0,
    modalState: false,
    probedAt: new Date().toISOString(),
    reason: `${appName} canlı köprü modunda etkin.`,
  };
}

export async function evaluateLiveNativeBridgeStatus(
  contextKey: object,
  auth: LiveBridgeAuthorityContext,
  options: { readonly probe?: boolean; readonly allowLaunch?: boolean } = {},
): Promise<LiveBridgeHealthEvaluation> {
  if (options.probe) {
    return probeLiveNativeBridge(contextKey, auth, { allowLaunch: options.allowLaunch });
  }

  const authorized = isAuthorityAuthorizedForLiveNative(auth);
  const cached = probeCacheByContext.get(contextKey);
  if (cached) {
    return {
      nativeMutationEnabled: authorized && cached.connected,
      connected: cached.connected,
      capabilities: cached.connected ? LIVE_NATIVE_BRIDGE_CAPABILITIES : [],
      reason: authorized ? cached.reason : 'Koordineli yerel yürütme yetkisi veya eşleştirme etkin değil.',
      probe: cached,
    };
  }

  const inventory = await inspectLocalInDesignHost(createMacOSHostInventorySource());
  const optInLive = process.env.FOLIOWEAVE_LIVE_NATIVE === '1' && authorized &&
    hasUsableHostPrerequisites(inventory, await isHostRuntimeJsxSafe());
  if (optInLive) {
    const optInSnapshot = buildOptInLiveSnapshot(inventory);
    probeCacheByContext.set(contextKey, optInSnapshot);
    return {
      nativeMutationEnabled: true,
      connected: true,
      capabilities: LIVE_NATIVE_BRIDGE_CAPABILITIES,
      reason: optInSnapshot.reason,
      probe: optInSnapshot,
    };
  }

  const unprobed = buildUnprobedSnapshot(inventory);
  return {
    nativeMutationEnabled: false,
    connected: false,
    capabilities: [],
    reason: authorized ? unprobed.reason : 'Yerel Adobe InDesign köprüsü henüz yetkili/bağlı değil.',
    probe: unprobed,
  };
}

export function isBridgeFlagWritable(_mode: number): boolean {
  return (_mode & fsConstants.S_IWOTH) === 0;
}

const TRANSPORT_ERROR_NAMES = new Set([
  'TargetResolutionError',
  'RunnerSandboxError',
  'HostPreflightError',
  'HostLockConflictError',
  'HostLockStateError',
]);

export function isNativeBridgeTransportError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (TRANSPORT_ERROR_NAMES.has(error.name)) return true;
  const rawCode = (error as { code?: unknown }).code;
  const code = typeof rawCode === 'string' ? rawCode : '';
  if (/^(RUNNER_|HOST_|NATIVE_HOST_UNAVAILABLE)/.test(code)) return true;
  return /(HOST_UNAVAILABLE|HOST_DIRTY|HOST_IN_MODAL|OSASCRIPT|APPLEEVENT|TARGET_DOCUMENT_NOT_FOUND)/i.test(error.message);
}
