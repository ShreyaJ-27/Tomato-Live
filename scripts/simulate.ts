/**
 * Simulates a lunch rush against a running server, using only its public API.
 *
 *   npm run simulate                                       200 orders, 100 riders, local server
 *   npm run simulate -- --orders 300 --seconds 120
 *   npm run simulate -- --url https://your-app.onrender.com
 *
 * It exits with code 1 if any order got two riders or any rider was overloaded.
 * The server needs EVAL_MODE=true.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { distanceKm, type Point, randomNear } from '../src/shared/geo.js';

const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    seconds: { type: 'string', default: '120' },
    secret: { type: 'string', default: process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test' },
  },
});
const base = args.url.replace(/\/+$/, '');
const ORDERS = Number(args.orders);
const RIDERS = Number(args.riders);
const SECONDS = Number(args.seconds);
const CAPACITY = 2;
const CENTRE: Point = randomNear({ lat: 12.9716, lng: 77.5946 }, 200); // a fresh area for each run
const IGNORE_RATE = 0.05; // riders sometimes miss an offer, so timeouts happen too

interface Actor { id: string; token: string }
interface Offer { offer_id: string; order_id: string; batched: boolean; restaurant: Point; drop: Point }

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const latencies: number[] = [];
const failures = new Map<string, number>();

async function api(method: string, path: string, token?: string, body?: unknown, headers = {}) {
  const started = performance.now();
  try {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const json = (await response.json()) as any;
    latencies.push(performance.now() - started);
    if (response.status >= 500 || response.status === 429) note(`HTTP ${response.status} ${path.split('/')[2]}`);
    return { status: response.status, body: json };
  } catch (error) {
    note(`network: ${(error as Error).name}`);
    return { status: 0, body: {} as any };
  }
}
const note = (what: string): void => {
  failures.set(what, (failures.get(what) ?? 0) + 1);
};

function step(from: Point, to: Point, km: number): Point {
  const distance = distanceKm(from, to);
  if (distance <= km) return to;
  const share = km / distance;
  return { lat: from.lat + (to.lat - from.lat) * share, lng: from.lng + (to.lng - from.lng) * share };
}

const readyAt = new Map<string, number>();
const assignedTo = new Map<string, string[]>(); // order -> every rider told "accepted"
const assignSeconds: number[] = [];
const stats = { created: 0, delivered: 0, accepts: 0, batched: 0, ignored: 0, overloads: 0 };
let running = true;

async function runOrder(customer: Actor, restaurant: Actor): Promise<void> {
  const placed = await api('POST', '/api/orders', customer.token, {
    restaurant_id: restaurant.id,
    items: [{ name: 'Simulated meal', quantity: 1, price: 199 }],
    drop: randomNear(CENTRE, 3),
  }, { 'idempotency-key': randomUUID() });
  if (placed.status !== 201) return;
  const { id, total } = placed.body;

  const event = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: id, amount: total } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', args.secret).update(`${t}.${event}`).digest('hex');
  await api('POST', '/api/payments/webhook', undefined, event, {
    'content-type': 'application/json', 'x-signature': `t=${t},v1=${v1}`,
  });
  const ready = await api('POST', `/api/orders/${id}/status`, restaurant.token, { status: 'READY' });
  if (ready.status !== 200) return note(`READY refused: ${ready.body.error?.code}`);
  stats.created += 1;
  readyAt.set(id, performance.now());
}

async function runRider(rider: Actor): Promise<void> {
  let position = randomNear(CENTRE, 3);
  const holding = new Map<string, Offer & { pickedUp: boolean }>();
  const ignored = new Set<string>();
  let lastPing = -Infinity;
  await sleep(Math.random() * 2000);

  while (running) {
    if (performance.now() - lastPing >= 5000) {
      lastPing = performance.now();
      await api('POST', `/api/riders/${rider.id}/location`, rider.token, position);
    }

    const { body } = await api('GET', `/api/riders/${rider.id}/offers`, rider.token);
    for (const offer of (body.offers ?? []) as Offer[]) {
      if (ignored.has(offer.offer_id)) continue;
      if (Math.random() < IGNORE_RATE) {
        ignored.add(offer.offer_id);
        stats.ignored += 1;
        continue;
      }
      // Two taps at once, as a nervous thumb would send.
      const path = `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`;
      const taps = await Promise.all([api('POST', path, rider.token), api('POST', path, rider.token)]);
      if (!taps.some((tap) => tap.status === 200)) continue;
      stats.accepts += 1;
      if (offer.batched) stats.batched += 1;
      assignedTo.set(offer.order_id, [...(assignedTo.get(offer.order_id) ?? []), rider.id]);
      const ready = readyAt.get(offer.order_id);
      if (ready) assignSeconds.push((performance.now() - ready) / 1000);
      holding.set(offer.order_id, { ...offer, pickedUp: false });
      if (holding.size > CAPACITY) stats.overloads += 1;
    }

    // Collect everything first, then deliver. Riders move faster than life so the run stays short.
    const next = [...holding.values()].sort((a, b) => Number(a.pickedUp) - Number(b.pickedUp))[0];
    if (next) {
      const target = next.pickedUp ? next.drop : next.restaurant;
      position = step(position, target, 0.35);
      if (distanceKm(position, target) < 0.01) {
        const status = next.pickedUp ? 'DELIVERED' : 'PICKED_UP';
        const moved = await api('POST', `/api/orders/${next.order_id}/status`, rider.token, { status });
        if (moved.status !== 200) note(`${status} refused: ${moved.body.error?.code}`);
        if (next.pickedUp) {
          holding.delete(next.order_id);
          if (moved.status === 200) stats.delivered += 1;
        } else {
          next.pickedUp = true;
        }
      }
    }
    await sleep(1000);
  }
}

/** Follows one order's live stream and counts what arrives. */
async function watchOneOrder(customer: Actor, orderId: string) {
  const response = await fetch(`${base}/api/orders/${orderId}/track`, {
    headers: { authorization: `Bearer ${customer.token}` },
  });
  const counts: Record<string, number> = {};
  void (async () => {
    for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
      for (const match of chunk.matchAll(/"type":"(\w+)"/g)) counts[match[1]!] = (counts[match[1]!] ?? 0) + 1;
    }
  })().catch(() => undefined);
  return counts;
}

const percentile = (values: number[], p: number) =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))] ?? 0;

// ---------------------------------------------------------------- the run

console.log(`${ORDERS} orders over ${SECONDS} s, ${RIDERS} riders, against ${base}`);
const made = await api('POST', '/api/eval/actors', undefined, {
  riders: RIDERS, restaurants: 10, customers: 20, near: CENTRE, rider_capacity: CAPACITY,
});
if (made.status !== 200) {
  console.error('Could not create actors. Is the server up with EVAL_MODE=true?', made.status, made.body);
  process.exit(1);
}
const { riders, restaurants, customers } = made.body as Record<'riders' | 'restaurants' | 'customers', Actor[]>;

const riding = riders.map(runRider);
await sleep(3000); // everyone comes online

const placing: Promise<void>[] = [];
const started = performance.now();
for (let i = 0; i < ORDERS; i += 1) {
  placing.push(runOrder(customers[i % customers.length]!, restaurants[i % restaurants.length]!));
  const nextAt = started + ((i + 1) * SECONDS * 1000) / ORDERS;
  await sleep(Math.max(0, nextAt - performance.now()));
  if ((i + 1) % 50 === 0) console.log(`  ${i + 1} placed, ${stats.accepts} assigned, ${stats.delivered} delivered`);
}
await Promise.all(placing);

const [watchedOrder] = [...readyAt.keys()].slice(-1);
const watchedCustomer = customers[(ORDERS - 1) % customers.length]!;
const streamCounts = watchedOrder ? await watchOneOrder(watchedCustomer, watchedOrder) : {};

const deadline = performance.now() + 180_000;
while (stats.delivered < stats.created && performance.now() < deadline) await sleep(500);
running = false;
await Promise.all(riding);

const doubleAssigned = [...assignedTo.values()].filter((list) => new Set(list).size > 1).length;
let serverOverloads = 0;
let slotsNotFreed = 0;
for (const rider of riders) {
  const { body } = await api('GET', `/api/riders/${rider.id}`, rider.token);
  if (body.active_orders + body.pending_offers > body.capacity) serverOverloads += 1;
  if (stats.delivered === stats.created && body.active_orders !== 0) slotsNotFreed += 1;
}

console.log('\nResult');
console.table({
  'orders ready': stats.created,
  'orders delivered': stats.delivered,
  'orders with two riders': doubleAssigned,
  'riders over capacity': stats.overloads + serverOverloads,
  'riders with a stuck slot': slotsNotFreed,
  'offers ignored on purpose': stats.ignored,
  'batched orders': stats.batched,
  'ready to assigned, median (s)': Number(percentile(assignSeconds, 0.5).toFixed(2)),
  'ready to assigned, 95th percentile (s)': Number(percentile(assignSeconds, 0.95).toFixed(2)),
  'request time, median (ms)': Math.round(percentile(latencies, 0.5)),
  'request time, 95th percentile (ms)': Math.round(percentile(latencies, 0.95)),
  requests: latencies.length,
});
console.log('Live events for the last order:', streamCounts);
if (failures.size) console.log('Problems:', Object.fromEntries(failures));

const passed = stats.created === ORDERS && stats.delivered === ORDERS &&
  doubleAssigned + stats.overloads + serverOverloads + slotsNotFreed === 0;
console.log(passed ? '\nPASSED' : '\nFAILED');
process.exit(passed ? 0 : 1);
