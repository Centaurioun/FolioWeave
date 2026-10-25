import React from 'react';
import type { IdmlInspectionReport, UploadedFileRecord } from '../../packages/contracts/src/index.ts';

export type EditorialViewMode = 'idml-schematic' | 'source-pdf' | 'comparison';

interface Props {
  mode: EditorialViewMode;
  files: UploadedFileRecord[];
  report?: IdmlInspectionReport;
  selectedPdfFileId: string;
  onSelectPdf: (fileId: string) => void;
  children: React.ReactNode;
}

export function EditorialComparisonView({ mode, files, report, selectedPdfFileId, onSelectPdf, children }: Props) {
  const pdfs = files.filter((file) => file.kind === 'pdf');
  const pdf = pdfs.find((file) => file.fileId === selectedPdfFileId) ?? pdfs[0];
  const idml = report && files.find((file) => file.fileId === report.fileId);
  const showIdml = mode !== 'source-pdf';
  const showPdf = mode !== 'idml-schematic';
  const sourcePane = <section className="space-y-3 min-w-0" aria-label="Kaynak PDF provası">
    <div className="p-3 bg-[#EFF6FF] border border-[#BFDBFE] rounded text-xs text-[#1E3A8A">
      <strong>KAYNAK PDF PROVASI (source-proof-pdf)</strong> — Yüklenen özgün PDF.
    </div>
    {pdf ? <>
      <p className="text-xs">{pdf.originalName} · PDF · SHA-256: <code>{pdf.sha256}</code></p>
      <div className="border rounded bg-white overflow-auto max-h-[70vh]">
        <object data={`/api/files/${encodeURIComponent(pdf.fileId)}/download?inline=1`} type="application/pdf" className="w-full h-[520px]" aria-label={`Kaynak PDF: ${pdf.originalName}`}>
          <p className="p-6">PDF görüntülenemiyor. <a href={`/api/files/${encodeURIComponent(pdf.fileId)}/download`}>PDF dosyasını indir: {pdf.originalName}</a></p>
        </object>
      </div>
      <a className="text-xs underline" href={`/api/files/${encodeURIComponent(pdf.fileId)}/download`}>PDF dosyasını indir</a>
    </> : <p className="p-8 text-center text-sm border border-dashed rounded">Henüz yüklenmiş bir kaynak PDF provası yok.</p>}
  </section>;
  const idmlPane = <section className="space-y-3 min-w-0" aria-label="Yaklaşık yapısal IDML önizlemesi">
    <div className="p-3 bg-[#FEF3C7] border border-[#F59E0B] rounded text-xs text-[#92400E"><strong>YAKLAŞIK YAPISAL IDML ÖNİZLEMESİ (approximate-structural-idml)</strong> — InDesign tarafından oluşturulmuş prova değildir.</div>
    {idml ? <><p className="text-xs">{idml.originalName} · IDML · SHA-256: <code>{idml.sha256}</code></p>{children}</> : <p className="p-8 text-center text-sm border border-dashed rounded">Görüntülenecek IDML forması bulunamadı.</p>}
  </section>;
  return <div className={mode === 'comparison' ? 'grid grid-cols-1 xl:grid-cols-2 gap-4' : ''}>
    {mode === 'comparison' && <p className="col-span-full p-3 text-sm bg-[#F5F1E8] rounded">Sayfa eşleşmesi kullanılamıyor: doğrulanmış PDF–IDML sayfa karşılık verisi mevcut değil. Panolar bağımsız kaydırılır ve gezinir.</p>}
    {showIdml && idmlPane}{showPdf && sourcePane}
  </div>;
}
