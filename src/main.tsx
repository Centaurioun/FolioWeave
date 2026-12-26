import { Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';

const LocalPairingPage = lazy(() =>
  import('./components/LocalPairingPage.tsx').then((module) => ({
    default: module.LocalPairingPage,
  })),
);
const NativeDiscoveryOperatorConsole = lazy(() =>
  import('./components/NativeDiscoveryOperatorConsole.tsx').then((module) => ({
    default: module.NativeDiscoveryOperatorConsole,
  })),
);

const pathname = window.location.pathname;
const rootView =
  pathname === '/local-pairing' ? (
    <Suspense fallback={<main className="p-6 text-sm text-[#57534E]">Yükleniyor…</main>}>
      <LocalPairingPage />
    </Suspense>
  ) : pathname === '/native-discovery' ? (
    <Suspense fallback={<main className="p-6 text-sm text-[#57534E]">Yükleniyor…</main>}>
      <NativeDiscoveryOperatorConsole />
    </Suspense>
  ) : (
    <App />
  );

createRoot(document.getElementById('root')!).render(rootView);
