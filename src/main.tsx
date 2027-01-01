import { Suspense } from 'react';
import { lazyView } from './components/lazyView.tsx';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';

const LocalPairingPage = lazyView(async () => (await import('./components/LocalPairingPage.tsx')).LocalPairingPage);
const NativeDiscoveryOperatorConsole = lazyView(async () => (await import('./components/NativeDiscoveryOperatorConsole.tsx')).NativeDiscoveryOperatorConsole);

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
