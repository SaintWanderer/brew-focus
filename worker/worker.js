import { ADMIN_HTML, ADMIN_JS } from './admin.js';

// KV layout (DONORS_KV)
//   code:<CODE>      -> PRO record (JSON), mirrored in KV metadata for listing
//   session:<cs_id>  -> CODE, so one payment always maps to one code
//   donors           -> public supporters wall (display names only)

const CODE_RE = /^PRO(-[0-9A-F]{4}){4}$/;
const NAME_MAX = 50;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/admin' || path.startsWith('/admin/')) return handleAdmin(request, env, path);

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders() });
    }

    if (path === '/donors' && request.method === 'GET') {
      // Never expose sessionId: it is the credential /unlock and /submit-name accept
      const donors = (await loadDonors(env)).map(({ name, amount, currency, ts }) => ({ name, amount, currency, ts }));
      return json(donors);
    }

    if (request.method === 'POST' && (path === '/unlock' || path === '/redeem' || path === '/submit-name')) {
      if (await isLimited(env.PUBLIC_LIMITER, request, path)) return json({ error: 'Too many requests' }, 429);
      const body = await readJson(request);
      if (!body) return json({ error: 'Invalid JSON' }, 400);
      if (path === '/unlock') return handleUnlock(env, body);
      if (path === '/redeem') return handleRedeem(env, body);
      return handleSubmitName(env, body);
    }

    if (path === '/webhook' && request.method === 'POST') return handleWebhook(request, env);

    return json({ error: 'Not found' }, 404);
  },
};

// ---------- public routes ----------

async function handleUnlock(env, body) {
  const rec = await recordForSession(env, body.sessionId);
  if (rec.error) return json({ error: rec.error }, rec.status);
  if (rec.revoked) return json({ pro: false }, 403);
  return json({ pro: true, code: rec.code });
}

async function handleRedeem(env, body) {
  const code = normalizeCode(body.code);
  if (!code) return json({ pro: false });
  const rec = await getRecord(env, code);
  return json({ pro: !!rec && !rec.revoked });
}

async function handleSubmitName(env, body) {
  const rec = await recordForSession(env, body.sessionId);
  if (rec.error) return json({ error: rec.error }, rec.status);

  // `name` is private: it is what the code is filed under for recovery.
  // `displayName` (when sent) is the public one; otherwise the name is shown.
  const name = cleanName(body.name);
  const display = (typeof body.displayName === 'string' ? cleanName(body.displayName) : name) || 'Anonymous';
  if (display !== 'Anonymous' && !moderateName(display)) {
    return json({ error: 'Name contains disallowed content.' }, 422);
  }

  rec.recoveryName = name;
  rec.displayName = display;
  await putRecord(env, rec);
  await upsertDonor(env, rec);
  return json({ received: true });
}

async function handleWebhook(request, env) {
  const body = await request.text();
  let event;
  try {
    event = await verifyStripeWebhook(body, request.headers.get('stripe-signature'), env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    return json({ error: `Webhook error: ${err.message}` }, 400);
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    if (session.payment_status === 'paid' && isSessionId(session.id) && isProPurchase(env, session)) {
      // Record the purchase even if the buyer never returns to the site
      const rec = await ensureRecord(env, session);
      const donors = await loadDonors(env);
      if (!donors.some(d => d.sessionId === session.id)) await upsertDonor(env, rec);
    }
  }
  return json({ received: true });
}

// ---------- admin ----------

async function handleAdmin(request, env, path) {
  const secure = {
    'X-Robots-Tag': 'noindex, nofollow',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  };
  const reply = (data, status = 200) => json(data, status, secure, false);

  if (request.method === 'GET' && path === '/admin') {
    return new Response(ADMIN_HTML, { headers: { ...secure, 'Content-Type': 'text/html; charset=utf-8' } });
  }
  if (request.method === 'GET' && path === '/admin/app.js') {
    return new Response(ADMIN_JS, { headers: { ...secure, 'Content-Type': 'text/javascript; charset=utf-8' } });
  }
  if (!path.startsWith('/admin/api/')) return reply({ error: 'Not found' }, 404);

  if (await isLimited(env.ADMIN_LIMITER, request, 'admin')) return reply({ error: 'Too many requests' }, 429);

  const token = env.ADMIN_TOKEN || '';
  if (token.length < 20) return reply({ error: 'Admin is not configured' }, 503);
  const given = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!(await safeEqual(given, token))) return reply({ error: 'Unauthorized' }, 401);

  if (path === '/admin/api/codes' && request.method === 'GET') {
    return reply({ codes: await listRecords(env) });
  }

  if (path === '/admin/api/codes' && request.method === 'POST') {
    const body = await readJson(request);
    if (!body) return reply({ error: 'Invalid JSON' }, 400);
    const recoveryName = cleanName(body.recoveryName);
    if (!recoveryName) return reply({ error: 'A name is required' }, 400);
    const rec = {
      code: randomCode(),
      sessionId: null,
      recoveryName,
      displayName: cleanName(body.displayName),
      amount: null,
      currency: null,
      ts: Date.now(),
      revoked: false,
      source: 'manual',
    };
    await putRecord(env, rec);
    return reply({ code: publicRecord(rec) }, 201);
  }

  const m = path.match(/^\/admin\/api\/codes\/([^/]+)$/);
  if (m && request.method === 'POST') {
    const code = normalizeCode(decodeURIComponent(m[1]));
    const rec = code && (await getRecord(env, code));
    if (!rec) return reply({ error: 'Code not found' }, 404);
    const body = await readJson(request);
    if (!body) return reply({ error: 'Invalid JSON' }, 400);
    if (typeof body.recoveryName === 'string') rec.recoveryName = cleanName(body.recoveryName);
    if (typeof body.displayName === 'string') rec.displayName = cleanName(body.displayName);
    if (typeof body.revoked === 'boolean') rec.revoked = body.revoked;
    await putRecord(env, rec);
    if (rec.sessionId && typeof body.displayName === 'string') await upsertDonor(env, rec);
    return reply({ code: publicRecord(rec) });
  }

  return reply({ error: 'Not found' }, 404);
}

// ---------- PRO records ----------

async function recordForSession(env, sessionId) {
  if (!sessionId) return { error: 'Missing sessionId', status: 400 };
  if (!isSessionId(sessionId)) return { error: 'Invalid session', status: 400 };

  // Already verified once: no need to ask Stripe again
  const known = await env.DONORS_KV.get('session:' + sessionId);
  if (known) {
    const rec = await getRecord(env, known);
    if (rec) return rec;
  }

  if (!env.STRIPE_SECRET_KEY || !paymentLinkIds(env).length) {
    return { error: 'Payments are not configured', status: 503 };
  }
  const res = await fetch(`https://api.stripe.com/v1/checkout/sessions/${sessionId}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  });
  if (!res.ok) return { error: 'Invalid session', status: 400 };
  const session = await res.json();
  if (session.payment_status !== 'paid') return { error: 'Not paid', status: 402 };
  if (!isProPurchase(env, session)) return { error: 'Not a PRO purchase', status: 403 };
  return ensureRecord(env, session);
}

async function ensureRecord(env, session) {
  const known = await env.DONORS_KV.get('session:' + session.id);
  if (known) {
    const rec = await getRecord(env, known);
    if (rec) return rec;
  }
  // Derived from the session so a webhook and a page load racing each other
  // agree on the code. Once stored, the code never depends on the key again.
  const code = await deriveCode(session.id, env.STRIPE_SECRET_KEY || env.STRIPE_WEBHOOK_SECRET);
  let rec = await getRecord(env, code);
  if (!rec) {
    rec = {
      code,
      sessionId: session.id,
      recoveryName: '',
      displayName: 'Anonymous',
      amount: session.amount_total ? (session.amount_total / 100).toFixed(2) : '0.00',
      currency: session.currency?.toUpperCase() || 'USD',
      ts: Date.now(),
      revoked: false,
      source: 'stripe',
    };
    await putRecord(env, rec);
  }
  await env.DONORS_KV.put('session:' + session.id, code);
  return rec;
}

async function getRecord(env, code) {
  const raw = await env.DONORS_KV.get('code:' + code);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

async function putRecord(env, rec) {
  await env.DONORS_KV.put('code:' + rec.code, JSON.stringify(rec), { metadata: publicRecord(rec) });
}

// What the admin list shows; kept small enough for KV metadata (1 KiB)
function publicRecord(rec) {
  return {
    code: rec.code,
    recoveryName: rec.recoveryName || '',
    displayName: rec.displayName || '',
    amount: rec.amount,
    currency: rec.currency,
    ts: rec.ts,
    revoked: !!rec.revoked,
    source: rec.source || 'stripe',
  };
}

async function listRecords(env) {
  const out = [];
  let cursor;
  do {
    const page = await env.DONORS_KV.list({ prefix: 'code:', cursor });
    for (const key of page.keys) {
      if (key.metadata) out.push(key.metadata);
      else {
        const rec = await getRecord(env, key.name.slice(5));
        if (rec) out.push(publicRecord(rec));
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out.sort((a, b) => (b.ts || 0) - (a.ts || 0));
}

async function loadDonors(env) {
  const data = await env.DONORS_KV.get('donors');
  try { return data ? JSON.parse(data) : []; } catch { return []; }
}

async function upsertDonor(env, rec) {
  const donors = await loadDonors(env);
  const name = rec.displayName || 'Anonymous';
  const idx = donors.findIndex(d => d.sessionId === rec.sessionId);
  if (idx >= 0) donors[idx].name = name;
  else {
    donors.unshift({ name, amount: rec.amount, currency: rec.currency, ts: rec.ts, sessionId: rec.sessionId });
    if (donors.length > 100) donors.length = 100;
  }
  await env.DONORS_KV.put('donors', JSON.stringify(donors));
}

// ---------- helpers ----------

function json(data, status = 200, extra = {}, cors = true) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...(cors ? corsHeaders() : {}), ...extra, 'Content-Type': 'application/json' },
  });
}

async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === 'object' ? body : null;
  } catch {
    return null;
  }
}

async function isLimited(limiter, request, tag) {
  if (!limiter) return false;
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const { success } = await limiter.limit({ key: `${tag}:${ip}` });
  return !success;
}

// Checkout Session ids only — the value is interpolated into a Stripe API path
function isSessionId(id) {
  return typeof id === 'string' && /^cs_(test|live)_[A-Za-z0-9_]{10,200}$/.test(id);
}

function paymentLinkIds(env) {
  return (env.STRIPE_PAYMENT_LINK_ID || '').split(',').map(s => s.trim()).filter(Boolean);
}

// Only sessions created by the PRO payment link count, not any payment on the account
function isProPurchase(env, session) {
  return typeof session.payment_link === 'string' && paymentLinkIds(env).includes(session.payment_link);
}

function normalizeCode(value) {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return CODE_RE.test(code) ? code : '';
}

function formatCode(hex16) {
  const c = hex16.toUpperCase();
  return `PRO-${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8, 12)}-${c.slice(12, 16)}`;
}

function toHex(buf) {
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function randomCode() {
  return formatCode(toHex(crypto.getRandomValues(new Uint8Array(8))));
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  return toHex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)));
}

async function deriveCode(sessionId, secret) {
  return formatCode((await hmacHex(secret, 'pro:' + sessionId)).slice(0, 16));
}

// Compares digests so neither length nor content leaks through timing
async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(String(a))),
    crypto.subtle.digest('SHA-256', enc.encode(String(b))),
  ]);
  const x = new Uint8Array(da), y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function cleanName(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
}

function moderateName(name) {
  const n = name.toLowerCase().replace(/[^a-z0-9\s]/g, '');
  const banned = [
    'nigger','nigga','chink','spic','kike','wetback','gook','towelhead',
    'raghead','beaner','cracker','honky','zipperhead','coon','jigaboo',
    'porch monkey','sambo','spook','jungle bunny','sand nigger',
    'faggot','fag','dyke','tranny','retard','retarded',
    'nazi','heil','kkk','white power','white supremacy','1488',
    'fuck','shit','cunt','bitch','asshole','bastard','whore','slut',
    'kill','murder','rape','terrorist','jihad',
  ];
  for (const term of banned) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^|\\s|\\d)${escaped}(\\s|\\d|$)`).test(n)) return false;
    // Also catch no-space variations for single-word slurs
    if (term.split(' ').length === 1 && n.includes(term)) return false;
  }
  return true;
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, stripe-signature',
  };
}

async function verifyStripeWebhook(payload, sigHeader, secret) {
  if (!secret) throw new Error('Webhook secret is not configured');
  if (!sigHeader) throw new Error('Missing stripe-signature header');

  let timestamp = '';
  const signatures = [];
  for (const part of sigHeader.split(',')) {
    const i = part.indexOf('=');
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === 't') timestamp = v;
    else if (k === 'v1') signatures.push(v);
  }

  if (!timestamp || !signatures.length) throw new Error('Invalid stripe-signature format');
  if (Math.abs(Date.now() / 1000 - parseInt(timestamp)) > 300) {
    throw new Error('Webhook timestamp too old');
  }

  const computed = await hmacHex(secret, `${timestamp}.${payload}`);
  let ok = false;
  for (const sig of signatures) if (await safeEqual(sig, computed)) ok = true;
  if (!ok) throw new Error('Signature mismatch');

  return JSON.parse(payload);
}
