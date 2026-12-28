import { Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';

const App = lazy(() => import('./App.tsx'));
const LocalPairingPage = lazy(() =>
  import('./components/LocalPairingPage.tsx').then((module) => ({
    default: module.LocalPairingPage,
  }))
);
const NativeDiscoveryOperatorConsole = lazy(() =>
  import('./components/NativeDiscoveryOperatorConsole.tsx').then((module) => ({
    default: module.NativeDiscoveryOperatorConsole,
  }))
);

function EntryRoute() {
  if (window.location.pathname === '/local-pairing') {
    return <LocalPairingPage />;
  }
  if (window.location.pathname === '/native-discovery') {
    return <NativeDiscoveryOperatorConsole />;
  }
  return <App />;
}

createRoot(document.getElementById('root')!).render(
  <Suspense fallback={<p role="status">Uygulama yükleniyor…</p>}>
    <EntryRoute />
  </Suspense>
);
