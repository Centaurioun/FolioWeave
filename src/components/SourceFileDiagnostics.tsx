import type { WorkspaceSnapshot } from '../lib/api.ts';

export function SourceFileDiagnostics({ files }: { files: WorkspaceSnapshot['files'] }) {
  return (
    <details className="rounded-md border border-[#E7E2D8]">
      <summary className="cursor-pointer px-4 py-3 font-semibold">Kaynak dosya ayrıntıları ({files.length})</summary>
      <div className="border border-[#E7E2D8] bg-[#FBF9F5] rounded-md overflow-hidden">
        <div className="px-4 py-3 bg-[#F3EFE6] border-b border-[#E7E2D8] flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wider text-[#57534E]">
            Projedeki Kaynak Dosyalar ve SHA-256 Kayıtları ({files.length})
          </span>
          <span className="text-xs font-mono text-[#625C56]">Değiştirilemez Özgün Kopyalar</span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs bg-white">
            <thead>
              <tr className="border-b border-[#E7E2D8] text-[#57534E] bg-[#FBF9F5]">
                <th className="py-2.5 px-3 font-semibold">Dosya Adı</th>
                <th className="py-2.5 px-3 font-semibold">Tür</th>
                <th className="py-2.5 px-3 font-semibold">Durum</th>
                <th className="py-2.5 px-3 font-semibold">Prova Sınıfı</th>
                <th className="py-2.5 px-3 font-semibold text-right">Boyut / SHA-256</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E7E2D8]">
              {files.map((f) => (
                <tr key={f.fileId} className="hover:bg-[#FBF9F5]">
                  <td className="py-2.5 px-3 font-semibold text-[#1C1917]">
                    {f.originalName}
                    {f.isSampleData && (
                      <span className="ml-2 font-mono text-[11px] text-[#9A3412]">
                        [ÖRNEK VERİ]
                      </span>
                    )}
                  </td>
                  <td className="py-2.5 px-3 font-mono uppercase text-[#57534E]">{f.kind}</td>
                  <td className="py-2.5 px-3 text-[#44403C]">
                    <strong>{f.status}</strong> — {f.statusMessage}
                  </td>
                  <td className="py-2.5 px-3 font-mono text-[#57534E]">{f.proofKind}</td>
                  <td className="py-2.5 px-3 font-mono tabular-nums text-right text-[#57534E] whitespace-nowrap">
                    {(f.sizeBytes / 1024).toFixed(1)} KB · {f.sha256.slice(0, 10)}…
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </details>
  );
}
