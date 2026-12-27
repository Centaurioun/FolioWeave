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

const pathname = window.location.pathname;
const RouteComponent =
  pathname === '/local-pairing'
    ? LocalPairingPage
    : pathname === '/native-discovery'
      ? NativeDiscoveryOperatorConsole
      : App;

createRoot(document.getElementById('root')!).render(
  <Suspense fallback={<p role="status">Yükleniyor…</p>}>
    <RouteComponent />
  </Suspense>
);
