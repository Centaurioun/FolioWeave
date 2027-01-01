import { lazy, type ComponentType } from 'react';

function ViewLoadFailure() {
  return (
    <div className="space-y-3 p-6 text-stone-900">
      <p role="alert">Görünüm yüklenemedi. Sayfayı yeniden yüklerseniz kaydedilmemiş değişiklikler kaybolabilir.</p>
      <button type="button" className="rounded bg-stone-900 px-4 py-2 text-white" onClick={() => window.location.reload()}>
        Sayfayı yeniden yükle
      </button>
    </div>
  );
}

// React caches a rejected import. Offer an explicit reload and keep the surrounding workspace mounted.
export function lazyView<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  return lazy(async (): Promise<{ default: ComponentType<Props> }> => {
    try {
      return { default: await load() };
    } catch {
      return { default: ViewLoadFailure };
    }
  });
}
