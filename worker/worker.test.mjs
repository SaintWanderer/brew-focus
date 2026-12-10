import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from './worker.js';

const LINK = 'plink_test_pro';
const ADMIN = 'admin-token-for-tests-0123456789';
const BASE = 'https://worker.test';

function makeKV() {
  const store = new Map();
  return {
    store,
    async get(k) { return store.has(k) ? store.get(k).value : null; },
    async put(k, value, opts = {}) { store.set(k, { value, metadata: opts.metadata }); },
    async list({ prefix = '' } = {}) {
      const keys = [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name, metadata: store.get(name).metadata }));
      return { keys, list_complete: true };
    },
  };
}
function limiter(max) { let n = 0; return { async limit() { return { success: ++n <= max }; } }; }

let env, stripeCalls, sessions;
const realFetch = globalThis.fetch;
beforeEach(() => {
  env = { DONORS_KV: makeKV(), STRIPE_SECRET_KEY: 'sk_test_unit', STRIPE_WEBHOOK_SECRET: 'whsec_unit', STRIPE_PAYMENT_LINK_ID: LINK, ADMIN_TOKEN: ADMIN };
  stripeCalls = 0;
  sessions = {
    cs_test_paid0000000001: { id: 'cs_test_paid0000000001', payment_status: 'paid', payment_link: LINK, amount_total: 9900, currency: 'mxn' },
    cs_test_unpaid00000001: { id: 'cs_test_unpaid00000001', payment_status: 'unpaid', payment_link: LINK },
    cs_test_otherlink00001: { id: 'cs_test_otherlink00001', payment_status: 'paid', payment_link: 'plink_other', amount_total: 500, currency: 'usd' },
  };
  globalThis.fetch = async (url) => {
    stripeCalls++;
    const id = String(url).split('/').pop();
    return sessions[id] ? new Response(JSON.stringify(sessions[id])) : new Response('{}', { status: 404 });
  };
});
test.after(() => { globalThis.fetch = realFetch; });

async function call(method, path, body, headers = {}) {
  const res = await worker.fetch(new Request(BASE + path, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined,
  }), env);
  let data = null; try { data = await res.clone().json(); } catch {}
  return { res, status: res.status, data };
}
const admin = (method, path, body) => call(method, path, body, { Authorization: 'Bearer ' + ADMIN });
const unlock = id => call('POST', '/unlock', { sessionId: id });

test('unlock: paid PRO session gets a code, stable across calls, one Stripe lookup', async () => {
  const a = await unlock('cs_test_paid0000000001');
  assert.equal(a.status, 200);
  assert.match(a.data.code, /^PRO(-[0-9A-F]{4}){4}$/);
  const b = await unlock('cs_test_paid0000000001');
  assert.equal(b.data.code, a.data.code);
  assert.equal(stripeCalls, 1);
});

test('unlock: code survives a Stripe key rotation', async () => {
  const a = await unlock('cs_test_paid0000000001');
  env.STRIPE_SECRET_KEY = 'sk_test_rotated';
  const b = await unlock('cs_test_paid0000000001');
  assert.equal(b.data.code, a.data.code);
});

test('unlock: rejects unpaid, other products, unknown and malformed ids', async () => {
  assert.equal((await unlock('cs_test_unpaid00000001')).status, 402);
  assert.equal((await unlock('cs_test_otherlink00001')).status, 403);
  assert.equal((await unlock('cs_test_doesnotexist01')).status, 400);
  const before = stripeCalls;
  assert.equal((await unlock('../customers')).status, 400);
  assert.equal((await unlock('')).status, 400);
  assert.equal(stripeCalls, before, 'malformed ids never reach Stripe');
});

test('unlock: fails closed when the payment link or key is not configured', async () => {
  env.STRIPE_PAYMENT_LINK_ID = '';
  assert.equal((await unlock('cs_test_paid0000000001')).status, 503);
  env.STRIPE_PAYMENT_LINK_ID = LINK; env.STRIPE_SECRET_KEY = '';
  assert.equal((await unlock('cs_test_paid0000000001')).status, 503);
});

test('redeem: valid code yes, unknown or malformed no', async () => {
  const { data } = await unlock('cs_test_paid0000000001');
  assert.equal((await call('POST', '/redeem', { code: data.code.toLowerCase() + ' ' })).data.pro, true);
  assert.equal((await call('POST', '/redeem', { code: 'PRO-0000-0000-0000-0000' })).data.pro, false);
  assert.equal((await call('POST', '/redeem', { code: 'nonsense' })).data.pro, false);
  assert.equal((await call('POST', '/redeem', {})).data.pro, false);
});

test('submit-name: recovery name is private, display name is public', async () => {
  const { data } = await unlock('cs_test_paid0000000001');
  const r = await call('POST', '/submit-name', { sessionId: 'cs_test_paid0000000001', name: 'Dan from Guadalajara', displayName: 'CoffeeFan' });
  assert.equal(r.status, 200);
  const donors = (await call('GET', '/donors')).data;
  assert.deepEqual(donors.map(d => d.name), ['CoffeeFan']);
  assert.ok(!JSON.stringify(donors).includes('cs_test'), 'no session ids on the public wall');
  assert.ok(!JSON.stringify(donors).includes('Guadalajara'), 'recovery name is not public');
  const list = (await admin('GET', '/admin/api/codes')).data.codes;
  assert.equal(list.length, 1);
  assert.equal(list[0].code, data.code);
  assert.equal(list[0].recoveryName, 'Dan from Guadalajara');
  assert.equal(list[0].displayName, 'CoffeeFan');
  assert.equal(list[0].amount, '99.00');
  assert.equal(list[0].currency, 'MXN');
});

test('submit-name: without a display name the name is shown; blank display is anonymous', async () => {
  await call('POST', '/submit-name', { sessionId: 'cs_test_paid0000000001', name: 'Maria' });
  assert.deepEqual((await call('GET', '/donors')).data.map(d => d.name), ['Maria']);
  await call('POST', '/submit-name', { sessionId: 'cs_test_paid0000000001', name: 'Maria', displayName: '' });
  assert.deepEqual((await call('GET', '/donors')).data.map(d => d.name), ['Anonymous']);
  assert.equal((await admin('GET', '/admin/api/codes')).data.codes[0].recoveryName, 'Maria');
});

test('submit-name: moderates the public name only', async () => {
  const bad = await call('POST', '/submit-name', { sessionId: 'cs_test_paid0000000001', name: 'ok name', displayName: 'shit' });
  assert.equal(bad.status, 422);
  assert.equal((await call('POST', '/submit-name', { sessionId: 'cs_test_otherlink00001', name: 'x' })).status, 403);
});

test('rate limit: public routes return 429 past the limit', async () => {
  env.PUBLIC_LIMITER = limiter(2);
  assert.equal((await call('POST', '/redeem', { code: 'x' })).status, 200);
  assert.equal((await call('POST', '/redeem', { code: 'x' })).status, 200);
  assert.equal((await call('POST', '/redeem', { code: 'x' })).status, 429);
});

test('admin: auth is required and fails closed', async () => {
  assert.equal((await call('GET', '/admin/api/codes')).status, 401);
  assert.equal((await call('GET', '/admin/api/codes', null, { Authorization: 'Bearer wrong' })).status, 401);
  env.ADMIN_TOKEN = 'short';
  assert.equal((await call('GET', '/admin/api/codes', null, { Authorization: 'Bearer short' })).status, 503);
  env.ADMIN_TOKEN = '';
  assert.equal((await call('GET', '/admin/api/codes', null, { Authorization: 'Bearer ' })).status, 503);
  env.ADMIN_TOKEN = ADMIN; env.ADMIN_LIMITER = limiter(0);
  assert.equal((await admin('GET', '/admin/api/codes')).status, 429);
});

test('admin: create, edit and revoke a code', async () => {
  assert.equal((await admin('POST', '/admin/api/codes', { recoveryName: '' })).status, 400);
  const made = await admin('POST', '/admin/api/codes', { recoveryName: 'Gift for Ana', displayName: 'Ana' });
  assert.equal(made.status, 201);
  const code = made.data.code.code;
  assert.match(code, /^PRO(-[0-9A-F]{4}){4}$/);
  assert.equal((await call('POST', '/redeem', { code })).data.pro, true);

  const edited = await admin('POST', '/admin/api/codes/' + code, { recoveryName: 'Ana G.' });
  assert.equal(edited.data.code.recoveryName, 'Ana G.');
  assert.equal(edited.data.code.displayName, 'Ana');

  await admin('POST', '/admin/api/codes/' + code, { revoked: true });
  assert.equal((await call('POST', '/redeem', { code })).data.pro, false);
  await admin('POST', '/admin/api/codes/' + code, { revoked: false });
  assert.equal((await call('POST', '/redeem', { code })).data.pro, true);
  assert.equal((await admin('POST', '/admin/api/codes/PRO-0000-0000-0000-0000', { revoked: true })).status, 404);
});

test('admin: revoking a paid code blocks unlock, and renaming updates the wall', async () => {
  const { data } = await unlock('cs_test_paid0000000001');
  await call('POST', '/submit-name', { sessionId: 'cs_test_paid0000000001', name: 'Maria' });
  await admin('POST', '/admin/api/codes/' + data.code, { displayName: 'M.' });
  assert.deepEqual((await call('GET', '/donors')).data.map(d => d.name), ['M.']);
  await admin('POST', '/admin/api/codes/' + data.code, { revoked: true });
  const again = await unlock('cs_test_paid0000000001');
  assert.equal(again.status, 403);
  assert.equal(again.data.pro, false);
});

test('admin: page is served locked down and without CORS', async () => {
  const page = await call('GET', '/admin');
  assert.equal(page.status, 200);
  assert.match(page.res.headers.get('Content-Type'), /text\/html/);
  assert.match(page.res.headers.get('Content-Security-Policy'), /default-src 'none'/);
  assert.equal(page.res.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  assert.equal((await call('GET', '/admin/app.js')).status, 200);
  const api = await admin('GET', '/admin/api/codes');
  assert.equal(api.res.headers.get('Access-Control-Allow-Origin'), null);
});

async function signed(payload, secret = 'whsec_unit') {
  const t = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${payload}`))).toString('hex');
  return `t=${t},v1=${'0'.repeat(64)},v1=${sig}`;
}
async function webhook(event, sigHeader) {
  const payload = JSON.stringify(event);
  return worker.fetch(new Request(BASE + '/webhook', { method: 'POST', body: payload, headers: { 'stripe-signature': sigHeader ?? await signed(payload) } }), env);
}

test('webhook: signed PRO purchase is recorded once and matches the later unlock', async () => {
  const event = { type: 'checkout.session.completed', data: { object: sessions.cs_test_paid0000000001 } };
  assert.equal((await webhook(event)).status, 200);
  assert.equal((await webhook(event)).status, 200);
  const list = (await admin('GET', '/admin/api/codes')).data.codes;
  assert.equal(list.length, 1);
  assert.deepEqual((await call('GET', '/donors')).data.map(d => d.name), ['Anonymous']);
  const u = await unlock('cs_test_paid0000000001');
  assert.equal(u.data.code, list[0].code);
  assert.equal(stripeCalls, 0, 'unlock reuses the webhook record');
});

test('webhook: bad signature and other products are ignored', async () => {
  const event = { type: 'checkout.session.completed', data: { object: sessions.cs_test_paid0000000001 } };
  assert.equal((await webhook(event, 't=1,v1=abc')).status, 400);
  assert.equal((await webhook(event, await signed(JSON.stringify(event), 'whsec_wrong'))).status, 400);
  await webhook({ type: 'checkout.session.completed', data: { object: sessions.cs_test_otherlink00001 } });
  assert.equal((await admin('GET', '/admin/api/codes')).data.codes.length, 0);
});
