import {
  callExecutionAuthority as call,
  ExecutionAuthorityClientError,
} from '../../lib/execution-authority-client.ts';
import { apiFetch } from '../../lib/local-api-token.ts';
import type { readNativeDelivery } from '../../server/native-issue-delivery.ts';

export type NativeIssueReceipt = Awaited<ReturnType<typeof readNativeDelivery>>['receipt'];

export type NativeIssueSelection = {
  trackingConsent?: {
    mode: 'uniform-zero-tracking-v1';
    maximum: 0 | 5 | 10;
    paragraphFlow?: true;
  };
  imageConsent?: {
    localUseConfirmed: true;
    items: Array<{ frameRef: string; sourceSha256: string; fit: 'cover' | 'contain' }>;
  };
  planId: string;
  expectedVersion: number;
  compositionId: string;
  derivativeSha256: string;
};

export type NativeIssueStatus = {
  runId: string;
  state: string;
  scopeDigest: string;
  admissionId: string | null;
  pendingApprovalId?: string;
  retirementDigest: string | null;
  approvalExpiresAt?: number;
  scope: {
    descriptor?: { trackingConsent?: NativeIssueSelection['trackingConsent'] };
    approvalScope: {
      nativeCompositionId: string;
      nativeComposedIdmlSha256: string;
      planId: string;
      planVersion: number;
      nativePdfExportPreset: string;
    };
  };
};

export type DeliveryKind = 'summary' | 'pdf' | 'indd' | 'package' | 'contents';
export type NativeIssueAction =
  | 'prepare'
  | 'refresh'
  | 'approve'
  | 'cancel'
  | 'execute'
  | 'pdf'
  | 'indd'
  | 'package'
  | 'contents';

export const STATUS_LABELS: Record<string, string> = {
  created: 'Onay bekliyor',
  retired: 'Önceki izin kapatıldı',
  approved: 'Onay alındı',
  queued: 'Başlatılmaya hazır',
  reserved: 'İşlem ayrıldı',
  dispatching: 'InDesign işlemi sürüyor',
  succeeded: 'İşlem tamamlandı',
  failed: 'İşlem başarısız',
  unknown: 'Sonuç belirsiz',
  retiring: 'İzin kapatılıyor',
};

export const READINESS_REQUIREMENTS = {
  mac: 'macOS gerekli.',
  runtime: 'InDesign betiğini kurun.',
  authorityStorage: 'Yerel işlem kayıtları eksik veya erişim izinleri uygun değil. Mevcut kayıtları koruyarak kurulumu denetleyin.',
  key: 'Yerel yayın anahtarını hazırlayın.',
  pdfinfo: 'Poppler pdfinfo bulunamadı.',
  pdftotext: 'Poppler pdftotext bulunamadı.',
  sources: 'Yazı eşlemelerini, görselleri ve kaynak sürümlerini kontrol edin.',
  pageMinimum: 'Bu yayın akışı en az iki sayfa gerektiriyor.',
};

export const PROBLEM_MESSAGES: Record<string, string> = {
  NATIVE_OVERSET_DETECTED:
    'Metin taştı. Yazıyı kısaltmadan devam sayfası veya başka çerçeve planlayın.',
  NATIVE_OVERSET_MEASUREMENT_UNAVAILABLE: 'Metin taşması ölçülemedi.',
  NATIVE_MISSING_FONTS: 'Eksik fontları InDesign’da kontrol edin.',
  NATIVE_TYPOGRAPHY_MISMATCH: 'Yazı stili veya font ölçüleri değişti.',
  NATIVE_LINKS: 'Bağlantısı eksik veya değişmiş dosyalar var.',
  NATIVE_STORY_IDENTITY_MISMATCH: 'InDesign metin zinciri IDML ile eşleşmedi.',
  NATIVE_COMPOSED_INSPECTION_FAILED: 'InDesign belge denetimi tamamlanamadı.',
  NATIVE_PDF_FAILED: 'PDF dışa aktarımı veya prova doğrulaması başarısız.',
  PDF_TEXT_COVERAGE_FAILED: 'Prova metnini ve yazı sırasını kaynaklarla karşılaştırın.',
  NATIVE_HOST_UNAVAILABLE: 'InDesign kurulumunu ve otomasyon izinlerini kontrol edin.',
  NATIVE_ISSUE_CHANGED: 'Yazı veya kaynak sürümü değişti.',
};

export function buildTrackedSelection(
  original: NativeIssueSelection,
  tracking: 0 | 5 | 10,
  paragraphFlow: boolean
): NativeIssueSelection {
  if (!tracking && !paragraphFlow) return original;
  return {
    ...original,
    trackingConsent: {
      mode: 'uniform-zero-tracking-v1',
      maximum: tracking,
      ...(paragraphFlow ? { paragraphFlow: true as const } : {}),
    },
  };
}

export function isMatchingReceipt(
  data: NativeIssueReceipt,
  selection: NativeIssueSelection,
  articles: number
): boolean {
  if (data.composed !== selection.derivativeSha256) return false;
  if (data.articles.length !== articles) return false;
  const expectedImages = selection.imageConsent?.items ?? [];
  if (data.images.length !== expectedImages.length) return false;
  return data.images.every((row, index) => {
    const expected = expectedImages[index];
    return (
      Boolean(expected) &&
      row.sha256 === expected.sourceSha256 &&
      row.fit === expected.fit &&
      row.frameRef === expected.frameRef
    );
  });
}

export async function computeSha256Hex(bytes: ArrayBuffer): Promise<string> {
  const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hashBuffer), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}

export function isValidDownloadResponse(
  response: Response,
  kind: Exclude<DeliveryKind, 'summary'>,
  digest: string,
  receipt: NativeIssueReceipt | undefined
): boolean {
  const expectedStatus = kind === 'contents' ? 'editor-review-required' : 'native-app-verified';
  if (response.headers.get('X-Validation-Status') !== expectedStatus) return false;
  if (kind === 'contents' && response.headers.get('X-Proof-SHA256') !== receipt?.pdf.sha256) {
    return false;
  }
  if (digest !== response.headers.get('X-Artifact-SHA256')) return false;
  if (kind !== 'package' && kind !== 'contents' && digest !== receipt?.[kind].sha256) {
    return false;
  }
  return true;
}

export function triggerBrowserDownload(
  bytes: ArrayBuffer,
  expectedVersion: number,
  digest: string,
  kind: Exclude<DeliveryKind, 'summary'>
): void {
  const extension = kind === 'package' ? 'zip' : kind === 'contents' ? 'rtf' : kind;
  const href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const anchor = document.createElement('a');
  anchor.download = `folioweave-v${expectedVersion}-${digest.slice(0, 16)}.${extension}`;
  anchor.href = href;
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(href), 60000);
  }
}

export function isMatchingTrackingConsent(
  current: NativeIssueStatus,
  tracking: 0 | 5 | 10,
  paragraphFlow: boolean
): boolean {
  const consent = current.scope.descriptor?.trackingConsent;
  if (Boolean(consent?.paragraphFlow) !== paragraphFlow) return false;
  return (consent?.maximum ?? 0) === tracking;
}

export function isMatchingStatusScope(
  current: NativeIssueStatus,
  runId: string,
  scopeDigest: string,
  selection: NativeIssueSelection
): boolean {
  if (current.runId !== runId || current.scopeDigest !== scopeDigest) return false;
  const scope = current.scope.approvalScope;
  return (
    scope.nativeCompositionId === selection.compositionId &&
    scope.planId === selection.planId &&
    scope.planVersion === selection.expectedVersion &&
    scope.nativeComposedIdmlSha256 === selection.derivativeSha256
  );
}

export function hasStatusSnapshotChanged(
  current: NativeIssueStatus,
  previous: NativeIssueStatus
): boolean {
  return (
    current.state !== previous.state ||
    current.admissionId !== previous.admissionId ||
    current.pendingApprovalId !== previous.pendingApprovalId ||
    current.retirementDigest !== previous.retirementDigest
  );
}

export async function checkReadinessRequirements(
  selection: NativeIssueSelection
): Promise<string | null> {
  const response = await apiFetch('/api/native-issue-readiness', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(selection),
  });
  if (!response.ok) throw new Error('READINESS_UNAVAILABLE');
  const facts = await response.json();
  const missing = Object.entries(READINESS_REQUIREMENTS).filter(([key]) => facts[key] !== true);
  if (!missing.length) return null;
  return missing.map(([, explanation]) => explanation).join(' ');
}

export async function executeApprovalMutation(options: {
  runId: string;
  scopeDigest: string;
  current: NativeIssueStatus;
  launchAfterApproval: boolean;
  onClearLaunch: () => void;
  loadStatus: (runId: string, scopeDigest: string) => Promise<NativeIssueStatus>;
}): Promise<void> {
  const { runId, scopeDigest, current, launchAfterApproval, onClearLaunch, loadStatus } = options;
  const { approvalId } = await call<'issue-approval', { approvalId: string }>('issue-approval', {
    runId,
    expiresInSeconds: 600,
    ...(current.retirementDigest ? { retirementDigest: current.retirementDigest } : {}),
  });
  await call('admit', { runId, approvalId, idempotencyKey: approvalId });
  if (!launchAfterApproval) return;
  onClearLaunch();
  const queued = await loadStatus(runId, scopeDigest);
  if (queued.state !== 'queued' || !queued.admissionId) throw new Error('QUEUE_CHANGED');
  await call('execute', { runId, admissionId: queued.admissionId });
}

export async function executeCancelMutation(
  runId: string,
  current: NativeIssueStatus
): Promise<void> {
  if (current.state === 'approved' && current.pendingApprovalId) {
    const approvalId = current.pendingApprovalId;
    const isExpired = Boolean(current.approvalExpiresAt && current.approvalExpiresAt <= Date.now());
    await call(isExpired ? 'expire-approval' : 'revoke-approval', { runId, approvalId });
    return;
  }
  if (current.state === 'queued' && current.admissionId) {
    await call('retire', { runId, admissionId: current.admissionId });
  }
}

export function formatActionError(error: unknown, action: NativeIssueAction): string {
  if (error instanceof ExecutionAuthorityClientError) {
    const problem = PROBLEM_MESSAGES[error.code];
    if (problem) return problem + ' Yeniden başlatmadan önce işlem durumunu kontrol edin.';
    if (error.status === 401) return 'Bu tarayıcıyı yerel uygulamayla eşleyin.';
    if (error.code === 'execution_authority_not_provisioned') {
      return 'Yerel InDesign çalıştırma yetkisi kurulmamış.';
    }
  }
  if (action === 'prepare') {
    return 'İşlem kaydı açılamadı. Yerel yetkiyi, şablonu ve plan sürümünü kontrol edin.';
  }
  return 'Sonuç doğrulanamadı. İşlemi tekrarlamadan önce durumu yenileyin.';
}

export function isDownloadAction(
  action: NativeIssueAction
): action is Exclude<DeliveryKind, 'summary'> {
  return (
    action === 'pdf' ||
    action === 'indd' ||
    action === 'package' ||
    action === 'contents'
  );
}
