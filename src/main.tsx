import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { PasswordRecoveryView } from './components/PasswordRecoveryView';
import './index.css';

const root = createRoot(document.getElementById('root')!);
if (window.location.pathname === '/reset-password') {
  const token = new URLSearchParams(window.location.hash.slice(1)).get('token');
  // The raw token remains only in memory while this form is open.
  if (window.location.hash || window.location.search) {
    window.history.replaceState(null, '', '/reset-password');
  }
  root.render(<StrictMode><PasswordRecoveryView mode="reset" token={token} onBack={() => window.location.replace('/')} /></StrictMode>);
} else {
  void Promise.all([import('./App.tsx'), import('./services/authService')]).then(([{ default: App }, { authService }]) => {
    void authService.ready.finally(() => root.render(<StrictMode><App /></StrictMode>));
  });
}
