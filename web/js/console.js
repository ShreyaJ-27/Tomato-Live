// A small API console: the contract routes in the order a real order uses them.
import { adminToken, call, newArea, sendPayment } from './api.js';

const DEMO = ['customer', 'restaurant', 'rider', 'admin'];
const need = { order: 'Place an order first (step 1).', offer: 'Get an offer first (step 5).' };

/** `ctx` holds one customer, one kitchen and one rider of our own, plus the latest ids. */
const STEPS = [
  { name: 'Place an order', as: 'customer', method: 'POST', path: () => '/api/orders', key: true,
    body: (c) => ({ restaurant_id: c.restaurant.id, items: [{ name: 'Veg Biryani', quantity: 2 }], drop: { lat: c.near.lat + 0.01, lng: c.near.lng + 0.01 } }) },
  { name: 'Send the signed payment', as: 'provider', method: 'POST', path: () => '/api/payments/webhook', signed: true, needs: 'order',
    body: (c) => ({ id: `evt_${crypto.randomUUID().slice(0, 8)}`, type: 'payment.succeeded', data: { order_id: c.order.id, amount: c.order.total } }) },
  { name: 'Send the rider\'s position', as: 'rider', method: 'POST', path: (c) => `/api/riders/${c.rider.id}/location`, body: (c) => c.near },
  { name: 'Mark the food ready', as: 'restaurant', method: 'POST', path: (c) => `/api/orders/${c.order.id}/status`, needs: 'order', body: () => ({ status: 'READY' }) },
  { name: 'List the rider\'s offers', as: 'rider', method: 'GET', path: (c) => `/api/riders/${c.rider.id}/offers` },
  { name: 'Accept the offer', as: 'rider', method: 'POST', path: (c) => `/api/riders/${c.rider.id}/offers/${c.offer}/accept`, needs: 'offer' },
  { name: 'Track it live (SSE)', as: 'customer', method: 'GET', path: (c) => `/api/orders/${c.order.id}/track`, needs: 'order', stream: true },
  { name: 'Pick up, then deliver', as: 'rider', method: 'POST', path: (c) => `/api/orders/${c.order.id}/status`, needs: 'order', body: (c) => ({ status: c.order.status === 'PICKED_UP' ? 'DELIVERED' : 'PICKED_UP' }) },
  { name: 'Read the order', as: 'customer', method: 'GET', path: (c) => `/api/orders/${c.order.id}`, needs: 'order' },
  { name: 'Ask the AI', as: 'customer', method: 'POST', path: () => '/api/support/ask', needs: 'order', body: (c) => ({ order_id: c.order.id, question: 'Why is it late?' }) },
  { name: 'Delay reasons for ops', as: 'admin', method: 'GET', path: () => '/api/ops/delays' },
];

export function startConsole($) {
  let ctx = null;
  let chosen = STEPS[0];
  let stream = null;

  $('base-url').textContent = location.origin;
  const say = (status, text) => {
    $('c-status').textContent = status;
    $('c-response').textContent = text;
  };
  const tokenFor = async (role) => (role === 'admin' ? adminToken() : ctx?.[role]?.token);

  async function prepare() {
    if (ctx) return;
    const area = await newArea({ riders: 1, restaurants: 1, customers: 1 });
    ctx = { near: area.near, customer: area.customers[0], restaurant: area.restaurants[0], rider: area.riders[0], order: null, offer: null };
  }

  async function choose(step) {
    chosen = step;
    for (const button of $('c-steps').children) button.setAttribute('aria-pressed', String(button.step === step));
    try {
      await prepare();
    } catch {
      return say('', 'The server is not answering yet. Try again in a moment.');
    }
    if (chosen !== step) return;
    const missing = step.needs && !ctx[step.needs];
    $('c-send').disabled = !!missing;
    $('c-copy').disabled = !!missing;
    $('c-method').textContent = step.method;
    $('c-path').value = missing ? '' : step.path(ctx);
    $('c-as').textContent = step.as === 'provider' ? 'Signed with the test webhook secret' : `Uses ${step.as === 'admin' ? 'an' : 'a'} ${step.as} token${step.key ? ' and a new Idempotency-Key' : ''}`;
    const body = missing || !step.body ? '' : JSON.stringify(step.body(ctx), null, 2);
    $('c-body').value = body;
    $('c-body-box').hidden = !body;
    say('', missing ? need[step.needs] : 'Change anything you like, then send it.');
  }

  function learn(status, body) {
    if (status >= 300) return;
    if (chosen.key || chosen.name === 'Read the order' || chosen.path(ctx).endsWith('/status')) ctx.order = { id: body.id, total: body.total, status: body.status };
    if (chosen.name.startsWith('List')) ctx.offer = body.offers?.[0]?.offer_id ?? ctx.offer;
  }

  async function send() {
    stream?.close();
    stream = null;
    const path = $('c-path').value.trim();
    if (!path.startsWith('/')) return say('', 'The path must start with /');
    let body;
    if (!$('c-body-box').hidden) {
      try { body = JSON.parse($('c-body').value); } catch { return say('', 'The body is not valid JSON.'); }
    }
    $('c-send').disabled = true;
    const token = await tokenFor(chosen.as);
    $('c-send').disabled = false;

    if (chosen.stream) {
      const lines = [];
      say('Open', 'Waiting for events…');
      stream = new EventSource(`${path}?token=${token}`);
      stream.onmessage = (event) => {
        lines.unshift(JSON.stringify(JSON.parse(event.data), null, 2));
        say(`${lines.length} event${lines.length === 1 ? '' : 's'}, newest first`, lines.slice(0, 20).join('\n\n'));
      };
      stream.onerror = () => { stream?.close(); $('c-status').textContent = `${lines.length} events, then the stream closed`; };
      return undefined;
    }
    const started = performance.now();
    const result = chosen.signed
      ? await sendPayment({ id: body.data?.order_id, total: body.data?.amount }, { id: body.id })
      : await call(chosen.method, path, { token, body, headers: chosen.key ? { 'idempotency-key': crypto.randomUUID() } : {} });
    say(`${result.status || 'No answer'} in ${Math.round(performance.now() - started)} ms`, JSON.stringify(result.body, null, 2));
    learn(result.status, result.body);
    return undefined;
  }

  async function copyCurl() {
    const token = await tokenFor(chosen.as);
    const parts = [`curl ${chosen.stream ? '-N ' : ''}-X ${chosen.method} '${location.origin}${$('c-path').value}'`];
    if (token) parts.push(`-H 'Authorization: Bearer ${token}'`);
    if (chosen.key) parts.push(`-H 'Idempotency-Key: ${crypto.randomUUID()}'`);
    if (chosen.signed) parts.push("-H 'X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>'");
    if (!$('c-body-box').hidden) parts.push("-H 'Content-Type: application/json'", `-d '${JSON.stringify(JSON.parse($('c-body').value))}'`);
    await copy(parts.join(' \\\n  '), $('c-copy'));
  }
  async function copy(text, button) {
    const label = button.textContent;
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = 'Copied';
    } catch {
      say('Copy this', text); // clipboard is blocked in some browsers
    }
    setTimeout(() => { button.textContent = label; }, 1500);
  }

  STEPS.forEach((step, i) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.step = step;
    button.textContent = `${i + 1}. ${step.name}`;
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => void choose(step));
    $('c-steps').append(button);
  });
  $('c-send').addEventListener('click', () => void send());
  $('c-copy').addEventListener('click', () => void copyCurl().catch(() => say('', 'The body is not valid JSON.')));
  $('copy-url').addEventListener('click', () => void copy(location.origin, $('copy-url')));
  for (const role of DEMO) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = `${role}@demo.tomato.dev`;
    button.addEventListener('click', async () => {
      const { status, body } = await call('POST', '/api/auth/login', { body: { email: `${role}@demo.tomato.dev`, password: 'tomato-demo' } });
      say(`${status} from POST /api/auth/login`, JSON.stringify(body, null, 2));
    });
    $('logins').append(button);
  }
  say('', 'Pick a step on the left. The first one places an order.');
  // The first step is filled in when someone scrolls here, so a quick visit costs the server nothing extra.
  const once = new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting) return;
    once.disconnect();
    void choose(STEPS[0]);
  }, { rootMargin: '-120px' });
  once.observe($('api'));
}
