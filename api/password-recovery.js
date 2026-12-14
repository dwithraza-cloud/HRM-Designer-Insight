import { waitUntil } from '@vercel/functions';
import { services, hashPassword, requestAllowed } from '../server/firebase.js';
import { cleanEmail, getRecoveryConfig, isResetToken, issueRecovery, recoveryLimit, redeemRecovery } from '../server/password-recovery.js';

export function createRecoveryHandler({
  getServices = services, getConfig = getRecoveryConfig, defer = waitUntil, send, now = () => Date.now(),
} = {}) {
  return async function handler(req, res) {
    if (!requestAllowed(req, res)) return;
    res.setHeader('Referrer-Policy', 'no-referrer');
    const config = getConfig();
    if (!config) return res.status(503).json({ error: 'Password recovery is not available. Contact your HRM administrator.' });
    if (req.headers.origin !== config.origin) return res.status(403).json({ error: 'Invalid request origin.' });
    const { action, token, password } = req.body;
    if (action === 'request') {
      const email = cleanEmail(req.body.email);
      if (!email) return res.status(400).json({ error: 'Enter your work email address.' });
      defer((async () => {
        try {
          const { db } = getServices();
          if (await recoveryLimit(db, req, 'request', email, now())) await issueRecovery({ db, email, config, send, now });
        } catch { console.error('HRM recovery request failed'); }
      })());
      return res.status(202).json({ success: true });
    }
    if (action !== 'reset' || !isResetToken(token)) return res.status(400).json({ error: 'This reset link is invalid or has expired.' });
    if (typeof password !== 'string' || password.length < 12 || password.length > 256) {
      return res.status(400).json({ error: 'Use a password of 12 to 256 characters.' });
    }
    try {
      const { db, auth } = getServices();
      if (!await recoveryLimit(db, req, 'reset', null, now())) {
        return res.status(429).json({ error: 'Too many attempts. Please try again later.' });
      }
      if (!await redeemRecovery({ db, auth, token, password, hashPassword, now })) {
        return res.status(400).json({ error: 'This reset link is invalid or has expired. Request a new link.' });
      }
      return res.status(200).json({ success: true });
    } catch {
      console.error('HRM recovery reset failed');
      return res.status(503).json({ error: 'Password recovery could not complete. Try again later.' });
    }
  };
}
export default createRecoveryHandler();
