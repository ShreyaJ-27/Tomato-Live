// Talks to the public API and keeps a log of every call, so the page can show what really happened.

const WEBHOOK_SECRET = 'whsec_aiopen_r2_test'; // the public test secret from the brief

export const log = []; // newest first
export const stats = { sent: 0, ok: 0, refused: 0, failed: 0, times: [], left: null, limit: null };
const watchers = new Set();

/** Calls `fn` for each request: once when it leaves (done = false) and once when it returns. */
export const watchCalls = (fn) => watchers.add(fn);

/** One request. Never throws: a network problem comes back as status 0. */
export async function call(method, path, { token, body, headers = {}, raw } = {}) {
  const entry = { method, path: path.replace(/token=[^&]+/, 'token=…'), status: null, ms: 0 };
  stats.sent += 1;
  log.unshift(entry);
  if (log.length > 60) log.pop();
  for (const fn of watchers) fn(entry, false);

  const started = performance.now();
  let result = { status: 0, body: {}, headers: new Headers() };
  try {
    const response = await fetch(path, {
      method,
      headers: {
        ...(body !== undefined || raw !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const text = await response.text();
    let json = {};
    try { json = JSON.parse(text); } catch { /* not JSON, such as a proxy error page */ }
    result = { status: response.status, body: json, headers: response.headers };
  } catch { /* offline, or the server is restarting */ }

  entry.ms = Math.round(performance.now() - started);
  entry.status = result.status;
  entry.code = result.body?.error?.code ?? '';
  stats.times.push(entry.ms);
  if (stats.times.length > 200) stats.times.shift();
  if (result.status >= 200 && result.status < 400) stats.ok += 1;
  else if (result.status >= 400 && result.status < 500) stats.refused += 1;
  else stats.failed += 1;
  if (result.headers.has('x-ratelimit-remaining')) {
    stats.left = Number(result.headers.get('x-ratelimit-remaining'));
    stats.limit = Number(result.headers.get('x-ratelimit-limit'));
  }
  for (const fn of watchers) fn(entry, true);
  return result;
}

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** Plays the mock payment provider: signs the event the way the brief describes and sends it. */
export async function sendPayment(order, { id = crypto.randomUUID(), secret = WEBHOOK_SECRET, ageSeconds = 0, tamper = false, unsigned = false } = {}) {
  const raw = JSON.stringify({
    id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total },
  });
  const t = Math.floor(Date.now() / 1000) - ageSeconds;
  const text = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', text.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const v1 = hex(await crypto.subtle.sign('HMAC', key, text.encode(`${t}.${raw}`)));
  return call('POST', '/api/payments/webhook', {
    raw: tamper ? raw.replace(`"amount":${order.total}`, '"amount":1') : raw,
    headers: unsigned ? {} : { 'x-signature': `t=${t},v1=${v1}` },
  });
}

let admin; // one sign-in per visit
export function adminToken() {
  admin ??= call('POST', '/api/auth/login', {
    body: { email: 'admin@demo.tomato.dev', password: 'tomato-demo' },
  }).then((r) => {
    if (r.status !== 200) admin = undefined; // try again next time
    return r.body.token;
  });
  return admin;
}

/** Fresh test users in an area of their own, so one visitor never meets another. */
export async function newArea({ riders, restaurants, customers, capacity = 2, places }) {
  const near = { lat: 11 + Math.random() * 3.5, lng: 75.8 + Math.random() * 3.5 };
  const { status, body } = await call('POST', '/api/eval/actors', {
    body: {
      riders, restaurants, customers, near, rider_capacity: capacity,
      ...(places ? { restaurant_locations: places(near) } : {}),
    },
  });
  if (status !== 200) throw new Error(status === 404 ? 'eval-off' : 'offline');
  return { near, ...body };
}
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
