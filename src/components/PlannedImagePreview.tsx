import { estimateFrameFit } from '../../packages/contracts/src/image-fit.ts';
import React, { useState } from 'react';
import type { ImageFramePreview } from '../../packages/contracts/src/agent-proposals.ts';

function position(box: ImageFramePreview['target']): React.CSSProperties {
  return { position: 'absolute', top: box.top * 100 + '%', left: box.left * 100 + '%',
    width: box.width * 100 + '%', height: box.height * 100 + '%' };
}

export function PlannedImagePreview({ fileId, name, preview, fit }: {
  fileId: string; name: string; preview?: ImageFramePreview; fit: 'contain' | 'cover';
}) {
  const [full, setFull] = useState(false);
  const [compare, setCompare] = useState(false);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const displayFit = compare ? (fit === 'cover' ? 'contain' : 'cover') : fit;
  const estimate = size && preview?.framePoints && estimateFrameFit(size, preview.framePoints, displayFit);
  const frameRatio = preview ? preview.pageRatio * preview.target.width / preview.target.height : 0;
  const ratio = size && frameRatio > 0 ? size.width / size.height / frameRatio : 0;
  const loss = ratio > 0 ? Math.round((1 - Math.min(ratio, 1 / ratio)) * 1000) / 10 : 0;
  function measure(event: React.SyntheticEvent<HTMLImageElement>) {
    const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
    if (width && height) setSize({ width, height });
  }
  const [failed, setFailed] = useState(false);
  const src = '/api/files/' + encodeURIComponent(fileId) + '/download?inline=1';
  if (failed) return <p role="alert">Görsel açılamadı. Kaynak dosyayı kontrol edin.</p>;
  return <figure className="w-full max-w-xs space-y-2">
    {preview && !full ? <>
      <div className="relative overflow-hidden bg-white border border-stone-400 mx-auto"
        style={{ aspectRatio: String(preview.pageRatio), width: Math.min(288, preview.pageRatio * 320) }}>
        {preview.story.map((box, i) => <div key={'t' + i} style={position(box)} className="border border-sky-500 bg-sky-100" />)}
        {preview.nearby.map((box, i) => <div key={'i' + i} style={position(box)} className="border border-stone-400 bg-stone-200" />)}
        <div style={position(preview.target)} className="outline outline-2 outline-amber-700 bg-amber-50">
          <img alt={name} src={src} loading="lazy" onLoad={measure} onError={() => setFailed(true)}
            className="w-full h-full" style={{ objectFit: displayFit }} />
        </div>
      </div>
      <figcaption className="text-xs">Yaklaşık IDML sayfa şeması. Mavi alanlar yazıyı, gri alanlar diğer görselleri gösterir.
        Merkezden hizalanmış örnek kadrajdır. InDesign çıktısı değildir.</figcaption>
    </> : <img alt={name} src={src} loading="lazy" onLoad={measure} onError={() => setFailed(true)} className="max-h-72 w-full object-contain" />}
    {size && preview && <div className="space-y-1 text-xs">
      <p>Görsel {size.width} × {size.height} · Çerçeve oranı {frameRatio.toLocaleString('tr-TR', { maximumFractionDigits: 2 })}</p>
      {estimate && <p>Yaklaşık etkin çözünürlük {estimate.estimatedPpi} ppi. Baskı için InDesign’da doğrulayın.</p>}
      {loss > 0 && displayFit === 'cover' && <p className="font-medium text-amber-900">
        Merkezden doldurulursa görsel alanının yaklaşık %{loss.toLocaleString('tr-TR')} kadarı
        {ratio > 1 ? ' sağ ve sol kenarlardan' : ' üst ve alt kenarlardan'} kırpılır.
      </p>}
      {loss > 0 && displayFit === 'contain' && <p>
        Tamamı sığdırılırsa çerçeve alanının yaklaşık %{loss.toLocaleString('tr-TR')} kadarı
        {ratio > 1 ? ' üst ve alt kenarlarda' : ' sağ ve sol kenarlarda'} boş kalır.
      </p>}
      {loss === 0 && <p>Görsel ve çerçeve oranları yaklaşık aynı.</p>}
      {compare && <p className="font-semibold">Alternatif görünüm · Kayıtlı tercih değişmez.</p>}
      <button type="button" className="underline" onClick={() => { setCompare(!compare); setFull(false); }}>
        {compare ? 'Önerilen kadraja dön' : fit === 'cover' ? 'Tamamını sığdırarak karşılaştır' : 'Doldurarak karşılaştır'}
      </button>
    </div>}
    {preview && <button type="button" className="underline" onClick={() => setFull(!full)}>
      {full ? 'Sayfadaki konumu göster' : 'Kırpılmamış görseli göster'}
    </button>}
  </figure>;
}
