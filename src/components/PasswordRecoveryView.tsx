import React, { useState } from 'react';
import { InsightLogo } from './InsightLogo';

type RecoveryProps =
  | { mode: 'request'; initialEmail: string; onBack: () => void }
  | { mode: 'reset'; token: string | null; onBack: () => void };

const input = 'w-full px-3 py-2.5 bg-white/[0.04] border border-white/10 rounded-xl text-sm text-white focus:outline-none focus:border-purple-500/50';

export function PasswordRecoveryView(props: RecoveryProps) {
  const isRequest = props.mode === 'request';
  const [email, setEmail] = useState(isRequest ? props.initialEmail : '');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const validLink = isRequest || Boolean(props.token && /^[A-Za-z0-9_-]{43}$/.test(props.token));

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || done || !validLink) return;
    setError('');
    if (!isRequest && password !== confirmation) {
      setError('The passwords do not match.');
      return;
    }
    setBusy(true);
    try {
      const response = await fetch('/api/password-recovery', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(isRequest ? { action: 'request', email } : { action: 'reset', token: props.token, password }),
      });
      const data = await response.json();
      if (!response.ok || !data.success) throw new Error(data.error || 'Could not complete password recovery.');
      setPassword('');
      setConfirmation('');
      setDone(true);
    } catch (err) {
      setError(err instanceof Error && err.name !== 'SyntaxError' ? err.message : 'Password recovery is not available. Try again later.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="min-h-screen w-full flex items-center justify-center p-4 bg-[#0b1326]">
      <div className="w-full max-w-lg p-8 rounded-3xl border border-white/10 bg-[#131b2e] shadow-2xl">
        <InsightLogo className="w-14 h-14 mx-auto mb-4" rounded="rounded-2xl" />
        <h1 className="text-2xl font-bold text-white text-center mb-6">{isRequest ? 'Forgot password?' : 'Reset your password'}</h1>
        {!validLink && <p role="alert" className="text-sm text-rose-300 mb-4">This reset link is invalid. Open the button in your recovery email or request a new link.</p>}
        {error && <p role="alert" className="text-sm text-rose-300 mb-4">{error}</p>}
        {done ? (
          <p role="status" className="text-sm text-slate-200 mb-4">
            {isRequest
              ? 'If the account is eligible, a one-time link will be emailed to the HRM recovery inbox. Contact the inbox owner if you need help.'
              : 'Your password has been reset. Return to sign-in and use your new password.'}
          </p>
        ) : validLink && (
          <form onSubmit={submit} className="space-y-4 mb-4">
            {isRequest ? (
              <label className="block text-sm text-slate-300">
                Work email <input className={input} type="email" name="email" autoComplete="username" required maxLength={254}
                  value={email} onChange={e => setEmail(e.target.value)} />
              </label>
            ) : (
              <>
                <p className="text-sm text-slate-300">Set a password for the account named in your reset email. Use at least 12 characters.</p>
                <label className="block text-sm text-slate-300">
                  New password <input className={input} type="password" name="new-password" autoComplete="new-password" required
                    minLength={12} maxLength={256} value={password} onChange={e => setPassword(e.target.value)} />
                </label>
                <label className="block text-sm text-slate-300">
                  Confirm new password <input className={input} type="password" name="confirm-password" autoComplete="new-password" required
                    minLength={12} maxLength={256} value={confirmation} onChange={e => setConfirmation(e.target.value)} />
                </label>
              </>
            )}
            <button className="brand-gradient-btn w-full py-3 rounded-xl text-sm text-white font-semibold disabled:opacity-50" type="submit" disabled={busy}>
              {busy ? 'Please wait…' : isRequest ? 'Request reset link' : 'Reset password'}
            </button>
          </form>
        )}
        <button type="button" className="text-sm font-semibold text-purple-300 hover:text-purple-200" onClick={props.onBack}>Back to sign in</button>
      </div>
    </main>
  );
}
