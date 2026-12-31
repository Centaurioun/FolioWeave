import type { LocalApprovalStore } from '../src/server/approval-store.ts';
import type { ApprovalClaimJournal } from '../src/server/approval-claim-journal.ts';
import type { LocalArtifactStore } from '../src/server/artifact-store.ts';
import type { NativeDiscoverySessionStore } from '../src/server/native-discovery-session.ts';
import type { NativeJobStore } from '../src/server/native-job-store.ts';

function rejectReadOnlyStoreWrite(): Promise<never> {
  return Promise.reject(new Error('PROJECT_WRITER_AUTHORITY_REQUIRED'));
}

function createReadOnlyFacade<T extends object>(
  target: T,
  allowedReadProps: ReadonlySet<string | symbol>,
  overrides: Readonly<Record<string, unknown>> = {},
): T {
  return new Proxy(target, {
    get(store, prop) {
      if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(overrides, prop)) {
        return overrides[prop];
      }
      const value = Reflect.get(store, prop, store);
      if (allowedReadProps.has(prop)) {
        return typeof value === 'function' ? value.bind(store) : value;
      }
      if (typeof value === 'function') {
        return rejectReadOnlyStoreWrite;
      }
      return value;
    },
  });
}

const NATIVE_JOB_STORE_READ_PROPS: ReadonlySet<string | symbol> = new Set([
  'get',
  'findIdempotent',
  'list',
  'getRecoveryDiagnostics',
  'isPoisoned',
  'getRoot',
]);

const LOCAL_ARTIFACT_STORE_READ_PROPS: ReadonlySet<string | symbol> = new Set([
  'get',
  'read',
  'list',
  'audit',
]);

const LOCAL_APPROVAL_STORE_READ_PROPS: ReadonlySet<string | symbol> = new Set([
  'getStoragePath',
  'isPoisoned',
  'get',
  'verify',
  'verifyConsumedLineageApproval',
]);

const APPROVAL_CLAIM_JOURNAL_READ_PROPS: ReadonlySet<string | symbol> = new Set([
  'getRoot',
  'isPoisoned',
  'getRecoveryDiagnostics',
  'getClaim',
  'findByIdempotency',
  'listClaims',
  'getClaimHistory',
]);

const NATIVE_DISCOVERY_READ_PROPS: ReadonlySet<string | symbol> = new Set([
  'readOnlyStatus',
  'readOnlyList',
]);

export function createReadOnlyNativeJobStore(store: NativeJobStore): NativeJobStore {
  return createReadOnlyFacade(store, NATIVE_JOB_STORE_READ_PROPS);
}

export function createReadOnlyLocalArtifactStore(store: LocalArtifactStore): LocalArtifactStore {
  return createReadOnlyFacade(store, LOCAL_ARTIFACT_STORE_READ_PROPS);
}

export function createReadOnlyLocalApprovalStore(store: LocalApprovalStore): LocalApprovalStore {
  return createReadOnlyFacade(store, LOCAL_APPROVAL_STORE_READ_PROPS);
}

export function createReadOnlyApprovalClaimJournal(store: ApprovalClaimJournal): ApprovalClaimJournal {
  return createReadOnlyFacade(store, APPROVAL_CLAIM_JOURNAL_READ_PROPS);
}

export function createReadOnlyNativeDiscoverySessionStore(
  store: NativeDiscoverySessionStore,
): NativeDiscoverySessionStore {
  return createReadOnlyFacade(store, NATIVE_DISCOVERY_READ_PROPS, {
    enabled: false,
    activationReady: async () => false,
    status: (sessionId: string) => store.readOnlyStatus(sessionId),
    list: () => store.readOnlyList(),
  });
}
