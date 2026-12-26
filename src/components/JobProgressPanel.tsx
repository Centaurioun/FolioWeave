import React from 'react';

type JobState =
  | 'queued'
  | 'running'
  | 'structurally-validated'
  | 'succeeded'
  | 'failed'
  | 'unknown-outcome'
  | 'reconciliation-required';

const STATE_LABELS: Record<JobState, string> = {
  queued: 'Kuyrukta',
  running: 'Çalışıyor',
  'structurally-validated': 'Yapısal doğrulandı (Yerel InDesign doğrulanmadı)',
  succeeded: 'Tamamlandı',
  failed: 'Başarısız',
  'unknown-outcome': 'Sonuç bilinmiyor',
  'reconciliation-required': 'Operatör uzlaştırması gerekli',
};

export function JobProgressPanel({
  jobId, state, jobVersion, failureCode, warnings = [],
}: {
  jobId: string;
  state: string;
  jobVersion?: number;
  failureCode?: string;
  warnings?: string[];
}) {
  const knownState = Object.prototype.hasOwnProperty.call(STATE_LABELS, state) ? state as JobState : null;
  const label = knownState ? STATE_LABELS[knownState] : state;
  const recoveryRequired = state === 'unknown-outcome' || state === 'reconciliation-required';
  const failed = state === 'failed';

  return <section aria-label="İş ilerlemesi ve kurtarma" className="rounded border border-[#D6CEBE] bg-white p-3 text-sm space-y-2">
    <p role={failed || recoveryRequired ? 'alert' : 'status'} aria-live={failed || recoveryRequired ? 'assertive' : 'polite'}>
      {failed ? 'İş başarısız oldu.' : recoveryRequired ? 'İşin sonucu güvenle doğrulanamadı; operatör uzlaştırması gerekli.' : `İş durumu: ${label}.`}
    </p>
    <p className="break-all text-xs text-[#57534E]">İş kimliği: {jobId}{jobVersion ? ` · Sürüm ${jobVersion}` : ''}</p>
    {failureCode && <p role="alert">Hata kodu: {failureCode}</p>}
    {recoveryRequired && <p>Otomatik yeniden deneme veya iptal kullanılamıyor. İş kaydını ve çıktıları operatör olarak uzlaştırın.</p>}
    {warnings.map((warning, index) => <p key={`${index}-${warning}`} className="text-xs text-[#57534E]">Uyarı: {warning}</p>)}
    <p className="text-xs text-[#625C56]">Native InDesign doğrulanmış provası mevcut değil.</p>
  </section>;
}
