import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import { LocalPairingPage } from './components/LocalPairingPage.tsx';
import { NativeDiscoveryOperatorConsole } from './components/NativeDiscoveryOperatorConsole.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(window.location.pathname === '/local-pairing'
  ? <LocalPairingPage />
  : window.location.pathname === '/native-discovery' ? <NativeDiscoveryOperatorConsole /> : <App />);
