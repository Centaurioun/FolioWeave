import { useState } from 'react';
import type { WorkspaceSnapshot } from '../lib/api.ts';

const fileStatus: Record<WorkspaceSnapshot['files'][number]['status'], string> = {
  importing: 'Aktarılıyor',
  parsed: 'Okundu',
  'partially-parsed': 'Kısmen okundu. İçeriği inceleyin.',
  unsupported: 'Bu tür desteklenmiyor. Uyumlu bir kopya seçin.',
  rejected: 'Aktarılamadı. Ayrıntıları kontrol edin.',
};

export function SourceFileDiagnostics({ files }: { files: WorkspaceSnapshot['files'] }) {
  const [expanded, setExpanded] = useState(false);
  if (!files.length) return null;
  return (
    <section aria-label="Kaynak dosyalar" className="rounded-md border border-[#E7E2D8]">
      <header className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <h2 className="font-semibold">Kaynak dosyalar ({files.length})</h2>
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
          className="text-sm underline">
          Kaynak dosya ayrıntıları
        </button>
      </header>
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse text-xs bg-white">
          <thead>
            <tr className="border-b border-[#E7E2D8] text-[#57534E] bg-[#FBF9F5]">
              <th className="py-2.5 px-3 font-semibold">Dosya Adı</th>
              <th className="py-2.5 px-3 font-semibold">Tür</th>
              <th className="py-2.5 px-3 font-semibold">Durum</th>
              {expanded && <th className="py-2.5 px-3 font-semibold">Prova Sınıfı</th>}
              {expanded && <th className="py-2.5 px-3 font-semibold text-right">Boyut / SHA-256</th>}
            </tr>
          </thead>
          <tbody className="divide-y divide-[#E7E2D8]">
            {files.map((f) => (
              <tr key={f.fileId} className="hover:bg-[#FBF9F5]">
                <td className="py-2.5 px-3 font-semibold text-[#1C1917]">
                  <bdi className="break-all">{f.originalName}</bdi>
                  {f.isSampleData && (
                    <span className="ml-2 font-mono text-[11px] text-[#9A3412]">
                      [ÖRNEK VERİ]
                    </span>
                  )}
                </td>
                <td className="py-2.5 px-3 font-mono uppercase text-[#57534E]">{f.kind === 'image' ? 'Görsel' : f.kind}</td>
                <td className="py-2.5 px-3 text-[#44403C]">
                  <strong>{fileStatus[f.status]}</strong>
                  {expanded && <p className="mt-1 [overflow-wrap:anywhere]">{f.status} · {f.statusMessage}</p>}
                </td>
                {expanded && <td className="py-2.5 px-3 font-mono text-[#57534E]">{f.proofKind}</td>}
                {expanded && <td className="py-2.5 px-3 font-mono tabular-nums text-right text-[#57534E] whitespace-nowrap">
                  {(f.sizeBytes / 1024).toFixed(1)} KB · {f.sha256.slice(0, 10)}…
                </td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
