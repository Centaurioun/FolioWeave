import { Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';

const LocalPairingPage = lazy(() =>
  import('./components/LocalPairingPage.tsx').then((module) => ({ default: module.LocalPairingPage })),
);
const NativeDiscoveryOperatorConsole = lazy(() =>
  import('./components/NativeDiscoveryOperatorConsole.tsx').then((module) => ({
    default: module.NativeDiscoveryOperatorConsole,
  })),
);

const rootElement =
  window.location.pathname === '/local-pairing' ? (
    <Suspense fallback={<p role="status">Yükleniyor…</p>}>
      <LocalPairingPage />
    </Suspense>
  ) : window.location.pathname === '/native-discovery' ? (
    <Suspense fallback={<p role="status">Yükleniyor…</p>}>
      <NativeDiscoveryOperatorConsole />
    </Suspense>
  ) : (
    <App />
  );

createRoot(document.getElementById('root')!).render(rootElement);
