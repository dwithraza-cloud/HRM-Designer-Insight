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
  const clientId = env.HRM_GMAIL_CLIENT_ID?.trim();
  const clientSecret = env.HRM_GMAIL_CLIENT_SECRET?.trim();
  const refreshToken = env.HRM_GMAIL_REFRESH_TOKEN?.trim();
  const origin = env.HRM_RECOVERY_ORIGIN;
  if (!recipient || !/^[a-z0-9][a-z0-9.]*@gmail\.com$/.test(recipient) ||
      !clientId || !clientSecret || !refreshToken || !origin) return null;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.origin !== origin) return null;
  } catch { return null; }
  return { recipient, clientId, clientSecret, refreshToken, origin };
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

export async function sendRecoveryEmail(config, email, role, link, request = fetch) {
  const { recipient, clientId, clientSecret, refreshToken } = config;
  const auth = await request('https://oauth2.googleapis.com/token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    body: new URLSearchParams({
      client_id: clientId, client_secret: clientSecret,
      refresh_token: refreshToken, grant_type: 'refresh_token',
    }),
  });
  if (!auth.ok) throw new Error('Gmail authorization failed');
  const { access_token: token, scope } = await auth.json();
  if (!token || (scope && scope !== 'https://www.googleapis.com/auth/gmail.send')) {
    throw new Error('Gmail send-only authorization required');
  }

  // Only the configured owner mailbox can send or receive recovery messages.
  const message = recoveryEmail(email, role, link);
  const boundary = 'hrm_' + randomBytes(18).toString('hex');
  const part = (type, content) => [
    '--' + boundary, 'Content-Type: text/' + type + '; charset=UTF-8',
    'Content-Transfer-Encoding: base64', '',
    Buffer.from(content).toString('base64').match(/.{1,76}/g).join('\r\n'),
  ];
  const mime = [
    'From: Insight HRM <' + recipient + '>', 'To: ' + recipient,
    'Subject: ' + message.subject, 'Date: ' + new Date().toUTCString(),
    'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="' + boundary + '"', '',
    ...part('plain', message.text), ...part('html', message.html), '--' + boundary + '--', '',
  ].join('\r\n');
  const endpoint = 'https://gmail.googleapis.com/gmail/v1/users/' + encodeURIComponent(recipient) + '/messages/send';
  const response = await request(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: Buffer.from(mime).toString('base64url') }),
  });
  if (!response.ok || !(await response.json()).id) throw new Error('Gmail delivery failed');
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
