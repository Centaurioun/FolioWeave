import React from 'react';
import { AlertTriangle, CheckCircle2, Download, Layers, Loader2 } from 'lucide-react';
import {
  type ComposerDeliveryStatus,
  type ComposerMode,
} from './composerTypes.ts';

export interface ComposerDeliverySectionProps {
  mode: ComposerMode;
  confirmed: boolean;
  digestPending: boolean;
  proposalDigest: string;
  confirmDisabled: boolean;
  canCompose: boolean;
  busy: boolean;
  status: ComposerDeliveryStatus;
  statusMessage?: string;
  structuralDownloadUrl?: string | null;
  qcDownloadUrl?: string | null;
  nativeDownloadUrl?: string | null;
  onConfirm: (checked: boolean) => Promise<void> | void;
  onBuildProposal: () => Promise<void> | void;
}

export function ComposerDeliverySection(props: ComposerDeliverySectionProps) {
  const {
    mode,
    confirmed,
    digestPending,
    proposalDigest,
    confirmDisabled,
    canCompose,
    busy,
    status,
    statusMessage,
    structuralDownloadUrl,
    qcDownloadUrl,
    nativeDownloadUrl,
    onConfirm,
    onBuildProposal,
  } = props;

  const statusIsSuccess = status === 'success';

  return (
    <>
      <label className="flex cursor-pointer items-start gap-2 rounded border border-[#E7E2D8] bg-white p-3 text-sm text-[#1C1917]">
        <input
          type="checkbox"
          className="mt-0.5 h-4 w-4 accent-[#9A3412] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412]"
          checked={confirmed}
          onChange={(event) => void onConfirm(event.target.checked)}
          disabled={confirmDisabled}
        />
        <span>
          {digestPending
            ? 'Teklif özeti hazırlanıyor…'
            : 'Yukarıdaki tüm kaynakları, kayıp muhasebesi raporlarını ve SHA-256 özetlerini, sıralı blokları, Story ve stil eşlemelerini inceledim; tam teklifi onaylıyorum.'}
        </span>
      </label>

      {proposalDigest && confirmed && (
        <p className="break-all rounded border border-[#E7E2D8] bg-white px-3 py-2 text-xs text-[#57534E]">
          Onaylanan teklif SHA-256: <code className="font-mono-tabular">{proposalDigest}</code>
        </p>
      )}

      <button
        type="button"
        onClick={() => void onBuildProposal()}
        disabled={!canCompose}
        className="flex w-full items-center justify-center gap-2 rounded bg-[#1C1917] px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#292524] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#9A3412] disabled:cursor-not-allowed disabled:opacity-50"
      >
        {busy ? (
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        ) : (
          <Layers className="h-4 w-4" aria-hidden="true" />
        )}
        {busy
          ? 'Tek yapısal çıktı hazırlanıyor…'
          : mode === 'single'
          ? 'Tek makale taslağı oluştur'
          : 'Tek sayı çıktısı oluştur'}
      </button>

      <div role="status" aria-live="polite" aria-busy={busy} className="min-h-6 text-sm [overflow-wrap:anywhere]">
        {status === 'loading' && (
          <span className="text-[#57534E]">Tek işlem ve tek yapısal çıktı hazırlanıyor.</span>
        )}
        {status === 'refused' && (
          <span className="flex gap-2 text-[#9A3412]">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            İşlem reddedildi{statusMessage ? `: ${statusMessage}` : '.'}
          </span>
        )}
        {status === 'error' && (
          <span className="flex gap-2 text-[#9A3412]">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            Oluşturma başarısız{statusMessage ? `: ${statusMessage}` : '.'}
          </span>
        )}
        {statusIsSuccess && (
          <span className="flex gap-2 text-[#15803D]">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            {mode === 'single' ? 'Tek makale yapısal taslağı' : 'Sayı düzeyinde yapısal taslak'} ve QC
            tamamlandı{statusMessage ? `: ${statusMessage}` : '.'} Native InDesign durumu: doğrulanmadı.
          </span>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        {statusIsSuccess && structuralDownloadUrl && (
          <a
            className="inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
            href={structuralDownloadUrl}
            download
          >
            <Download className="h-4 w-4" />
            Tek IDML çıktısını indir
          </a>
        )}
        {statusIsSuccess && qcDownloadUrl && (
          <a
            className="inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
            href={qcDownloadUrl}
            download
          >
            Tek QC raporunu indir
          </a>
        )}
        {statusIsSuccess && nativeDownloadUrl && (
          <a
            className="inline-flex items-center gap-2 rounded border border-[#D6CEBE] bg-white px-3 py-2 text-sm font-medium text-[#1C1917] underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#9A3412]"
            href={nativeDownloadUrl}
            download
          >
            Native çıktı indir
          </a>
        )}
      </div>
      {statusIsSuccess && !nativeDownloadUrl && (
        <p className="text-xs text-[#625C56]">
          Native InDesign renderı: NOT TESTED. İndirilebilir dosya yaklaşık yapısal IDML taslağıdır.
        </p>
      )}
    </>
  );
}
