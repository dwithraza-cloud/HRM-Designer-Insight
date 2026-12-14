import { createHash, randomBytes } from 'node:crypto';

export const expiresInMinutes = 30;
const hour = 60 * 60 * 1000;
const roles = new Set(['admin', 'manager', 'employee']);
const emailPattern = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/u;
const idPattern = /^[\w-]{1,128}$/;
export const isResetToken = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const digest = value => createHash('sha256').update(value).digest('hex');
export function cleanEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && emailPattern.test(email) ? email : null;
}

export function getRecoveryConfig(env = process.env) {
  if (env.HRM_PASSWORD_RECOVERY_ENABLED !== 'true') return null;
  const recipient = cleanEmail(env.HRM_RECOVERY_EMAIL);
  const from = env.HRM_RECOVERY_FROM?.trim();
  const apiKey = env.RESEND_API_KEY?.trim();
  const origin = env.HRM_RECOVERY_ORIGIN;
  if (!recipient || !from || /[\r\n]/.test(from) || !apiKey || !origin) return null;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.origin !== origin) return null;
  } catch { return null; }
  return { recipient, from, apiKey, origin };
}

export async function recoveryLimit(db, req, operation, email, now = Date.now()) {
  const ip = String(req.headers['x-vercel-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
    .split(',')[0].trim().slice(0, 128);
  const criteria = operation === 'request'
    ? [['all', '', 30], ['ip', ip, 8], ['account', email, 3]]
    : [['ip', ip, 12]];
  const refs = criteria.map(([type, value]) => db.doc('_password_recovery_limits/' + digest(operation + ':' + type + ':' + value)));
  return db.runTransaction(async tx => {
    const records = (await Promise.all(refs.map(ref => tx.get(ref)))).map(s => s.data());
    const active = records.map(record => record && now < record.startedAt + hour ? record : null);
    if (active.some((record, i) => record && record.count >= criteria[i][2])) return false;
    for (let i = 0; i < refs.length; i++) {
      const startedAt = active[i]?.startedAt ?? now;
      tx.set(refs[i], { startedAt, count: (active[i]?.count ?? 0) + 1, expiresAt: new Date(startedAt + 2 * hour) });
    }
    return true;
  });
}

const escapeHtml = value => value.replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

export function recoveryEmail(email, role, link) {
  return {
    subject: 'Insight HRM password reset request',
    text: `A password reset was requested for ${email} (${role}).\n\nIf you recognize and approve this request, reset the password here:\n${link}\n\nThis link works once and expires after 30 minutes. If you did not expect this request, ignore this email. No password has changed.`,
    html: `<p>A password reset was requested for <strong>${escapeHtml(email)}</strong> (${role}).</p><p>If you recognize and approve this request:</p><p><a style="display:inline-block;background:#4f46e5;color:#fff;padding:12px 18px;text-decoration:none;border-radius:8px" href="${escapeHtml(link)}">Reset password</a></p><p>This link works once and expires after 30 minutes. If you did not expect this request, ignore this email. No password has changed.</p>`,
  };
}

export async function sendRecoveryEmail(config, email, role, link) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + config.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: config.from, to: [config.recipient], ...recoveryEmail(email, role, link) }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('Reset email could not be delivered to the mail provider');
}

export async function issueRecovery({ db, email, config, send = sendRecoveryEmail, now = () => Date.now() }) {
  const matches = await db.collection('user_accounts').where('email', '==', email).limit(2).get();
  if (matches.size !== 1) return false;
  const account = matches.docs[0];
  const role = account.data().roleType;
  if (!idPattern.test(account.id) || !roles.has(role)) return false;
  const [access, credential] = await Promise.all([
    db.doc('_access/' + account.id).get(),
    db.doc('_credentials/' + account.id).get(),
  ]);
  const passwordHash = credential.data()?.hash;
  if (access.data()?.role !== role || typeof passwordHash !== 'string' || !passwordHash.startsWith('scrypt$')) return false;

  const token = randomBytes(32).toString('base64url');
  const tokenRef = db.doc('_password_reset_tokens/' + digest(token));
  await tokenRef.create({
    accountId: account.id, emailDigest: digest(email), role, credentialVersion: digest(passwordHash),
    expiresAt: new Date(now() + expiresInMinutes * 60 * 1000),
  });
  // A fragment keeps credentials out of HTTP URLs, server access logs, and referrers.
  const link = config.origin + '/reset-password#token=' + token;
  try {
    await send(config, email, role, link);
  } catch (error) {
    await tokenRef.delete();
    throw error;
  }
  return true;
}

export async function redeemRecovery({ db, auth, token, password, hashPassword, now = () => Date.now() }) {
  if (!isResetToken(token) || typeof password !== 'string' || password.length < 12 || password.length > 256) return false;
  const tokenRef = db.doc('_password_reset_tokens/' + digest(token));
  const accountId = await db.runTransaction(async tx => {
    const record = (await tx.get(tokenRef)).data();
    const expiresAt = record?.expiresAt instanceof Date ? record.expiresAt.getTime() : record?.expiresAt?.toMillis();
    if (!record || record.usedAt || !Number.isFinite(expiresAt) || expiresAt <= now() || !idPattern.test(record.accountId)) return null;
    const id = record.accountId;
    const accountRef = db.doc('user_accounts/' + id);
    const accessRef = db.doc('_access/' + id);
    const credRef = db.doc('_credentials/' + id);
    const [account, access, existing] = (await Promise.all([accountRef, accessRef, credRef].map(ref => tx.get(ref))))
      .map(snap => snap.data());
    const email = cleanEmail(account?.email);
    if (!email || digest(email) !== record.emailDigest || account.roleType !== record.role ||
        access?.role !== record.role || !roles.has(record.role) ||
        typeof existing?.hash !== 'string' || digest(existing.hash) !== record.credentialVersion) return null;
    const resetAt = now();
    if (expiresAt <= resetAt) return null;
    const recoveryVersion = randomBytes(16).toString('hex');
    tx.update(credRef, { hash: hashPassword(password), recoveryVersion });
    tx.update(accessRef, { recoveryVersion });
    tx.update(tokenRef, { usedAt: new Date(resetAt) });
    return id;
  });
  if (!accountId) return false;
  try { await auth.revokeRefreshTokens(accountId); }
  catch { console.error('HRM recovery session revocation could not be confirmed'); }
  return true;
}
