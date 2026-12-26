import { Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';

const LocalPairingPage = lazy(() =>
  import('./components/LocalPairingPage.tsx').then((module) => ({ default: module.LocalPairingPage }))
);
const NativeDiscoveryOperatorConsole = lazy(() =>
  import('./components/NativeDiscoveryOperatorConsole.tsx').then((module) => ({ default: module.NativeDiscoveryOperatorConsole }))
);

const pathname = window.location.pathname;
const rootElement = pathname === '/local-pairing'
  ? (
    <Suspense fallback={<p role="status" className="p-6 text-xs text-[#57534E]">Sayfa yükleniyor…</p>}>
      <LocalPairingPage />
    </Suspense>
  )
  : pathname === '/native-discovery'
    ? (
      <Suspense fallback={<p role="status" className="p-6 text-xs text-[#57534E]">Sayfa yükleniyor…</p>}>
        <NativeDiscoveryOperatorConsole />
      </Suspense>
    )
    : <App />;

createRoot(document.getElementById('root')!).render(rootElement);
