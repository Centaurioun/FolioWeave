import type { NativeJobStore } from './native-job-store.ts';

export type NativeJobStoreReloadPolicy = 'fail-closed' | 'reconcile';

export interface NativeJobStoreReloadResult {
  clearedPoisoned: boolean;
  diagnostics: readonly string[];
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
  await jobStore.reload();
  const diagnostics = typeof jobStore.getRecoveryDiagnostics === 'function' ? jobStore.getRecoveryDiagnostics() : [];
  return { clearedPoisoned: false, diagnostics };
}
