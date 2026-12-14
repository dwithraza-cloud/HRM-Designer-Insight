import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecoveryHandler } from '../api/password-recovery.js';
import { actor, checkPassword } from '../server/firebase.js';
import { getRecoveryConfig, recoveryEmail, sendRecoveryEmail } from '../server/password-recovery.js';

const origin = 'https://hrm.example.test';
const config = { origin, recipient: 'mockowner@gmail.com', clientId: 'mock-id', clientSecret: 'mock-secret', refreshToken: 'mock-refresh' };
const minute = 60_000;
const freshPassword = 'a-Test-Password-Only-42!';
function memoryDatabase(seed) {
  const records = new Map(Object.entries(seed));
  const copy = value => value === undefined ? undefined : structuredClone(value);
  function snap(path) {
    return { id: path.split('/').at(-1), exists: records.has(path), data: () => copy(records.get(path)) };
  }
  function doc(path) {
    return {
      path, get: async () => snap(path),
      create: async value => { assert(!records.has(path)); records.set(path, copy(value)); },
      delete: async () => records.delete(path),
    };
  }
  let tail = Promise.resolve();
  return {
    records, doc,
    collection(name) {
      return { where(field, operator, value) {
        assert.equal(operator, '==');
        return { limit(count) { return { async get() {
          const docs = [...records].filter(([path, data]) => path.startsWith(name + '/') && data[field] === value)
            .slice(0, count).map(([path]) => snap(path));
          return { size: docs.length, docs };
        } }; } };
      } };
    },
    runTransaction(task) {
      const action = tail.then(async () => {
        const writes = [];
        const result = await task({
          get: async ref => snap(ref.path),
          set: (ref, data) => writes.push(() => records.set(ref.path, copy(data))),
          update: (ref, data) => writes.push(() => {
            assert(records.has(ref.path)); records.set(ref.path, { ...records.get(ref.path), ...copy(data) });
          }),
        });
        for (const write of writes) write();
        return result;
      });
      tail = action.catch(() => {});
      return action;
    },
  };
}
async function fixture({ enable = true, mailFails = false } = {}) {
  const seed = {};
  for (const role of ['admin', 'manager', 'employee']) {
    seed['user_accounts/' + role] = { email: role + '@example.test', roleType: role };
    seed['_access/' + role] = { role, department: 'test' };
    seed['_credentials/' + role] = { hash: 'scrypt$fixture$' + role };
  }
  const db = memoryDatabase(seed);
  const revoked = [], mail = [], pending = [];
  let timestamp = 1_800_000_000_000;
  const handler = createRecoveryHandler({
    getServices: () => ({ db, auth: { async revokeRefreshTokens(id) { revoked.push(id); } } }),
    getConfig: () => enable ? config : null,
    async send(cfg, email, role, link) {
      if (mailFails) throw Error('Mock provider failure');
      mail.push({ recipient: cfg.recipient, email, role, link });
    },
    defer: promise => { pending.push(promise); },
    now: () => timestamp,
  });
  async function call(body, overrides = {}) {
    const req = { method: 'POST', headers: { host: new URL(origin).hostname, origin, 'x-vercel-forwarded-for': '192.0.2.42' }, body, ...overrides };
    const res = {
      code: 200, headers: {}, value: undefined,
      setHeader(key, value) { this.headers[key] = value; },
      status(code) { this.code = code; return this; },
      json(value) { this.value = value; return this; },
    };
    await handler(req, res);
    return res;
  }
  function flush() { return Promise.all(pending.splice(0)); }
  return { db, revoked, mail, call, flush, advance(ms) { timestamp += ms; } };
}
const tokenFrom = message => new URLSearchParams(new URL(message.link).hash.slice(1)).get('token');

for (const role of ['admin', 'manager', 'employee']) {
  test(`reset works once for the requested ${role}, not a caller-supplied account`, async () => {
    const f = await fixture();
    const request = await f.call({ action: 'request', email: role + '@example.test', recipient: 'untrusted@example.test' });
    assert.equal(request.code, 202);
    assert.deepEqual(request.value, { success: true });
    await f.flush();
    assert.equal(f.mail.length, 1);
    assert.equal(f.mail[0].recipient, config.recipient);
    assert.equal(f.mail[0].role, role);
    const link = new URL(f.mail[0].link);
    const token = tokenFrom(f.mail[0]);
    assert.equal(link.origin, origin);
    assert.equal(link.pathname, '/reset-password');
    assert.equal(link.search, '');
    assert(!JSON.stringify([...f.db.records]).includes(token));
    const before = structuredClone(f.db.records);
    const pair = await Promise.all([
      f.call({ action: 'reset', token, password: freshPassword, accountId: 'someone-else' }),
      f.call({ action: 'reset', token, password: freshPassword, email: 'someone-else@example.test' }),
    ]);
    assert.deepEqual(pair.map(x => x.code).sort(), [200, 400]);
    assert.equal(pair[0].headers['Cache-Control'], 'no-store');
    assert(checkPassword(freshPassword, f.db.records.get('_credentials/' + role).hash));
    for (const other of ['admin', 'manager', 'employee'].filter(value => value !== role)) {
      assert.deepEqual(f.db.records.get('_credentials/' + other), before.get('_credentials/' + other));
      assert.deepEqual(f.db.records.get('_access/' + other), before.get('_access/' + other));
    }
    assert.equal(f.db.records.get('_access/' + role).role, role);
    assert.equal(f.db.records.get('_access/' + role).department, 'test');
    assert.match(f.db.records.get('_access/' + role).recoveryVersion, /^[0-9a-f]{32}$/);
    assert.equal(f.db.records.get('_access/' + role).recoveryVersion, f.db.records.get('_credentials/' + role).recoveryVersion);
    assert.deepEqual(f.revoked, [role]);
  });
}

test('unknown, duplicate and disabled accounts return the same response and send no email', async () => {
  const f = await fixture();
  f.db.records.set('user_accounts/duplicate', { email: 'admin@example.test', roleType: 'admin' });
  f.db.records.delete('_access/employee');
  for (const email of ['unknown@example.test', 'admin@example.test', 'employee@example.test']) {
    const res = await f.call({ action: 'request', email });
    assert.equal(res.code, 202);
    assert.deepEqual(res.value, { success: true });
  }
  await f.flush();
  assert.deepEqual(f.mail, []);
});

test('link cannot be used once the 30-minute window ends', async () => {
  const f = await fixture();
  await f.call({ action: 'request', email: 'admin@example.test' }); await f.flush();
  f.advance(30 * minute);
  const res = await f.call({ action: 'reset', token: tokenFrom(f.mail[0]), password: freshPassword });
  assert.equal(res.code, 400);
  assert.deepEqual(f.revoked, []);
  assert.equal(f.db.records.get('_credentials/admin').hash, 'scrypt$fixture$admin');
});

test('old links stop working if account email, role, or password changes', async () => {
  for (const mutate of [
    db => db.records.get('user_accounts/admin').email = 'updated@example.test',
    db => db.records.get('_access/admin').role = 'manager',
    db => db.records.get('_credentials/admin').hash = 'scrypt$test$changed',
  ]) {
    const f = await fixture();
    await f.call({ action: 'request', email: 'admin@example.test' }); await f.flush();
    mutate(f.db);
    assert.equal((await f.call({ action: 'reset', token: tokenFrom(f.mail[0]), password: freshPassword })).code, 400);
    assert.deepEqual(f.revoked, []);
  }
});

test('later reset attempts using a second outstanding link are refused', async () => {
  const f = await fixture();
  await f.call({ action: 'request', email: 'admin@example.test' });
  await f.call({ action: 'request', email: 'admin@example.test' });
  await f.flush();
  assert.equal(f.mail.length, 2);
  assert.equal((await f.call({ action: 'reset', token: tokenFrom(f.mail[0]), password: freshPassword })).code, 200);
  assert.equal((await f.call({ action: 'reset', token: tokenFrom(f.mail[1]), password: freshPassword })).code, 400);
});

test('rejects GET, cross-site origin, missing configuration and short passwords', async () => {
  const f = await fixture();
  assert.equal((await f.call({}, { method: 'GET' })).code, 405);
  assert.equal((await f.call({}, { headers: { origin: 'https://other.example.test', host: new URL(origin).hostname } })).code, 403);
  assert.equal((await (await fixture({ enable: false })).call({ action: 'request', email: 'admin@example.test' })).code, 503);
  await f.call({ action: 'request', email: 'admin@example.test' }); await f.flush();
  assert.equal((await f.call({ action: 'reset', token: tokenFrom(f.mail[0]), password: 'short' })).code, 400);
  assert.deepEqual(f.revoked, []);
});

test('limits repeated requests and stores no usable raw link if the mail provider fails', async () => {
  const f = await fixture();
  for (let i = 0; i < 6; i++) assert.equal((await f.call({ action: 'request', email: 'admin@example.test' })).code, 202);
  await f.flush();
  assert.equal(f.mail.length, 3);
  const failure = await fixture({ mailFails: true });
  await failure.call({ action: 'request', email: 'admin@example.test' });
  await failure.flush();
  assert.equal([...failure.db.records.keys()].filter(key => key.startsWith('_password_reset_tokens/')).length, 0);
});

test('configuration requires separate enablement, owner inbox, HTTPS origin and sending credentials', () => {
  const env = { HRM_RECOVERY_EMAIL: config.recipient, HRM_RECOVERY_ORIGIN: origin, HRM_GMAIL_CLIENT_ID: config.clientId, HRM_GMAIL_CLIENT_SECRET: config.clientSecret, HRM_GMAIL_REFRESH_TOKEN: config.refreshToken };
  assert.equal(getRecoveryConfig(env), null);
  assert.equal(getRecoveryConfig({ ...env, HRM_PASSWORD_RECOVERY_ENABLED: 'true', HRM_RECOVERY_ORIGIN: origin + '/bad' }), null);
  assert.equal(getRecoveryConfig({ ...env, HRM_PASSWORD_RECOVERY_ENABLED: 'true', HRM_GMAIL_REFRESH_TOKEN: '' }), null);
  for (const value of ['bad,other@gmail.com', 'one@gmail.com\r\nCc: two@gmail.com', 'not-an-email']) {
    assert.equal(getRecoveryConfig({ ...env, HRM_PASSWORD_RECOVERY_ENABLED: 'true', HRM_RECOVERY_EMAIL: value }), null);
  }
  assert.deepEqual(getRecoveryConfig({ ...env, HRM_PASSWORD_RECOVERY_ENABLED: 'true' }), config);
  assert.match(recoveryEmail('admin@example.test', 'admin', origin + '/reset-password#token=placeholder').html, />Reset password<\/a>/);
});

test('protected routes reject sessions issued before a reset without affecting legacy accounts', async () => {
  const f = await fixture();
  function session(uid, hrmRecoveryVersion) {
    return { async verifyIdToken(_token, checkRevoked) {
      assert.equal(checkRevoked, true);
      return { uid, hrmRecoveryVersion };
    } };
  }
  const req = { headers: { authorization: 'Bearer mock-id-token' } };
  assert.equal((await actor(req, f.db, session('admin'))).role, 'admin');
  await f.call({ action: 'request', email: 'admin@example.test' }); await f.flush();
  await f.call({ action: 'reset', token: tokenFrom(f.mail[0]), password: freshPassword });
  await assert.rejects(() => actor(req, f.db, session('admin')), /Unauthorized/);
  assert.equal((await actor(req, f.db, session('admin', f.db.records.get('_credentials/admin').recoveryVersion))).role, 'admin');
  assert.equal((await actor(req, f.db, session('employee'))).role, 'employee');
});

test('Gmail sends the approved text and HTML only through the owner mailbox', async () => {
  const link = origin + '/reset-password#token=example';
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, ...options });
    return Response.json(calls.length === 1
      ? { access_token: 'test-access', scope: 'https://www.googleapis.com/auth/gmail.send' }
      : { id: 'test-message' });
  };
  await sendRecoveryEmail(config, 'work@example.test', 'manager', link, request);
  assert.equal(calls.length, 2);
  const [auth, mail] = calls;
  assert.equal(auth.url, 'https://oauth2.googleapis.com/token');
  assert.equal(auth.body.get('refresh_token'), config.refreshToken);
  assert.equal(auth.body.get('grant_type'), 'refresh_token');
  assert.equal(mail.url, 'https://gmail.googleapis.com/gmail/v1/users/mockowner%40gmail.com/messages/send');
  assert.equal(mail.headers.Authorization, 'Bearer test-access');
  assert.equal(mail.redirect, 'error');
  const mime = Buffer.from(JSON.parse(mail.body).raw, 'base64url').toString();
  assert.ok(mime.startsWith('From: Insight HRM <mockowner@gmail.com>\r\nTo: mockowner@gmail.com\r\nSubject: Insight HRM password reset request\r\n'));
  const parts = mime.split('Content-Transfer-Encoding: base64\r\n\r\n').slice(1)
    .map(part => Buffer.from(part.split('\r\n--')[0], 'base64').toString());
  const expected = recoveryEmail('work@example.test', 'manager', link);
  assert.deepEqual(parts, [expected.text, expected.html]);
});

test('Gmail rejects failed or over-scoped authorization before sending', async () => {
  for (const response of [new Response(null, { status: 401 }), Response.json({}),
      Response.json({ access_token: 'test', scope: 'https://mail.google.com/' })]) {
    let count = 0;
    await assert.rejects(sendRecoveryEmail(config, 'work@example.test', 'employee', 'example',
      async () => { count++; return response; }), /Gmail/);
    assert.equal(count, 1);
  }
});

test('Gmail errors do not expose provider details or count as delivery', async () => {
  for (const result of [new Response('sensitive', { status: 403 }), Response.json({})]) {
    await assert.rejects(sendRecoveryEmail(config, 'work@example.test', 'admin', 'example',
      async url => url.includes('oauth2.') ? Response.json({ access_token: 'test' }) : result),
      { message: 'Gmail delivery failed' });
  }
});
