import type { NativeJobStore } from './native-job-store.ts';

export type NativeJobStoreReloadPolicy = 'fail-closed' | 'reconcile';

export interface NativeJobStoreReloadResult {
  clearedPoisoned: boolean;
  diagnostics: readonly string[];
}

function isJobStorePoisoned(jobStore: NativeJobStore): boolean {
  return typeof jobStore.isPoisoned === 'function' && jobStore.isPoisoned();
}

export async function reloadNativeJobStore(
  jobStore: NativeJobStore,
  policy: NativeJobStoreReloadPolicy,
): Promise<NativeJobStoreReloadResult> {
  if (policy === 'reconcile' && typeof jobStore.reloadAndReconcile === 'function') {
    return jobStore.reloadAndReconcile();
  }
  if (policy !== 'fail-closed' && policy !== 'reconcile') {
    throw new Error(`Unsupported native job store reload policy: ${String(policy)}`);
  }
  if (policy === 'fail-closed' && isJobStorePoisoned(jobStore)) {
    throw new Error('Native job store writer is poisoned; reload and reconcile before writing');
  }
  await jobStore.reload();
  const diagnostics = typeof jobStore.getRecoveryDiagnostics === 'function' ? jobStore.getRecoveryDiagnostics() : [];
  return { clearedPoisoned: false, diagnostics };
}
