/**
 * Checks each requirement from the brief against a running server. Takes about 2.5 minutes,
 * because it really waits for the 30 s offer timeout and the 60 s offline rule.
 *
 *   npm run smoke
 *   npm run smoke -- --url https://your-app.onrender.com
 */
import { createHmac, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { type Point, randomNear } from '../src/shared/geo.js';

const { values: args } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    secret: { type: 'string', default: process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test' },
  },
});
const base = args.url.replace(/\/$/, '');
interface Actor { id: string; token: string }

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
function check(name: string, passed: boolean, seen?: unknown): void {
  if (!passed) failures += 1;
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${passed ? '' : `  (saw ${JSON.stringify(seen)})`}`);
}

async function api(method: string, path: string, actor?: Actor, body?: unknown, headers = {}) {
  const response = await fetch(base + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(actor ? { authorization: `Bearer ${actor.token}` } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text.startsWith('{') ? JSON.parse(text) : {} as any };
}

async function until<T>(work: () => Promise<T | undefined>, ms: number): Promise<T | undefined> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const result = await work();
    if (result !== undefined) return result;
    await sleep(500);
  }
  return undefined;
}

const near: Point = randomNear({ lat: 12.97, lng: 77.59 }, 200); // away from anyone else's test
const north = (km: number): Point => ({ lat: near.lat + km / 111.32, lng: near.lng });
const pay = (order: any, options: { id?: string; secret?: string; ageSeconds?: number } = {}) => {
  const event = JSON.stringify({
    id: options.id ?? randomUUID(), type: 'payment.succeeded', data: { order_id: order.id, amount: order.total },
  });
  const t = Math.floor(Date.now() / 1000) - (options.ageSeconds ?? 0);
  const v1 = createHmac('sha256', options.secret ?? args.secret).update(`${t}.${event}`).digest('hex');
  return api('POST', '/api/payments/webhook', undefined, event, { 'x-signature': `t=${t},v1=${v1}` });
};
const setStatus = (actor: Actor, id: string, status: string) =>
  api('POST', `/api/orders/${id}/status`, actor, { status });
const ping = (rider: Actor, at: Point) => api('POST', `/api/riders/${rider.id}/location`, rider, at);
const offerFor = (rider: Actor, orderId: string, ms: number) => until(async () => {
  const { body } = await api('GET', `/api/riders/${rider.id}/offers`, rider);
  return body.offers?.find((offer: any) => offer.order_id === orderId);
}, ms);

console.log(`Checking ${base}\n`);

check('docs are at /docs', (await fetch(`${base}/docs`)).status === 200);
const made = await api('POST', '/api/eval/actors', undefined, { riders: 2, restaurants: 1, customers: 2, near, rider_capacity: 2 });
check('test hook creates actors', made.status === 200, made);
if (made.status !== 200) process.exit(1);
const [nearRider, farRider] = made.body.riders as [Actor, Actor];
const [customer, stranger] = made.body.customers as [Actor, Actor];
const restaurant = made.body.restaurants[0] as Actor;

const body = { restaurant_id: restaurant.id, items: [{ name: 'Smoke test meal', quantity: 2, price: 120 }], drop: north(2) };
const place = (key: string) => api('POST', '/api/orders', customer, body, { 'idempotency-key': key });

// M1
const anonymous = await api('POST', '/api/orders', undefined, body);
check('M1 anonymous callers get 401 in the one error format', anonymous.status === 401 && !!anonymous.body.error?.code, anonymous);
check('M1 the wrong role gets 403', (await api('POST', '/api/orders', nearRider, body)).status === 403);
check('M1 bad input gets 400', (await api('POST', '/api/orders', customer, {}, { 'idempotency-key': 'x' })).status === 400);

// M2
const key = randomUUID();
const copies = await Promise.all(Array.from({ length: 10 }, () => place(key)));
check('M2 ten identical requests make one order', new Set(copies.map((c) => c.body.id)).size === 1, copies.map((c) => c.status));
const order = copies[0]!.body;
check('M2 order has id, status and total', order.status === 'PLACED' && order.total === 240, order);
check('M2 an illegal move gets 409', (await setStatus(restaurant, order.id, 'READY')).status === 409);
check('M2 strangers cannot read the order', (await api('GET', `/api/orders/${order.id}`, stranger)).status === 403);

// M6
check('M6 cannot accept before payment', (await setStatus(restaurant, order.id, 'ACCEPTED')).status === 409);
check('M6 forged webhook gets 401', (await pay(order, { secret: 'wrong' })).status === 401);
check('M6 old webhook gets 401', (await pay(order, { ageSeconds: 900 })).status === 401);
const eventId = randomUUID();
check('M6 real webhook accepts the order', (await pay(order, { id: eventId })).status === 200 &&
  (await api('GET', `/api/orders/${order.id}`, customer)).body.status === 'ACCEPTED');
check('M6 a repeated webhook changes nothing', (await pay(order, { id: eventId })).body.duplicate === true);

// M5: open the stream now and let it collect until delivery
const events: any[] = [];
const stream = await fetch(`${base}/api/orders/${order.id}/track`, { headers: { authorization: `Bearer ${customer.token}` } });
const streamEnded = (async () => {
  let text = '';
  for await (const chunk of stream.body!.pipeThrough(new TextDecoderStream())) {
    text += chunk;
    const parts = text.split('\n\n');
    text = parts.pop()!;
    for (const part of parts) {
      const data = part.split('\n').find((line) => line.startsWith('data: '));
      if (data) events.push(JSON.parse(data.slice(6)));
    }
  }
  return true;
})();

// M3 and M4
await ping(nearRider, north(0.1));
await ping(farRider, north(3.5));
await setStatus(restaurant, order.id, 'READY');
const readyAt = Date.now();
const firstOffer = await offerFor(nearRider, order.id, 10_000);
check('M4 the nearest rider gets the offer within seconds', !!firstOffer, firstOffer);
console.log(`      (${((Date.now() - readyAt) / 1000).toFixed(1)} s)`);
console.log('      ... letting the offer time out (30 s)');
let next: any;
const giveUp = Date.now() + 45_000;
while (!next && Date.now() < giveUp) {
  await ping(farRider, north(3.5));
  next = await offerFor(farRider, order.id, 4000);
}
const waited = (Date.now() - readyAt) / 1000;
check('M4 after 30 s it moves to the next rider', !!next && waited >= 29, waited);
const late = await api('POST', `/api/riders/${nearRider.id}/offers/${firstOffer?.offer_id}/accept`, nearRider);
check('M4 a late accept gets 409', late.status === 409, late.body);
const accepts = await Promise.all([1, 2, 3].map(() =>
  api('POST', `/api/riders/${farRider.id}/offers/${next?.offer_id}/accept`, farRider)));
check('M4 accept works, and repeated taps are harmless', accepts.every((a) => a.status === 200), accepts.map((a) => a.status));

// M7, while the order is live
const answer = await api('POST', '/api/support/ask', customer, { question: 'Where is my order?', order_id: order.id });
check('M7 support states the real status', answer.body.status === 'READY' && answer.body.answer.length > 0, answer.body);
console.log(`      (${answer.body.source}: "${answer.body.answer}")`);
const why = await api('POST', '/api/support/ask', customer, { question: 'Why is it late?', order_id: order.id });
check('M7 support gives a delay reason', typeof why.body.delay?.reason === 'string', why.body);
check('M7 support will not discuss other people\'s orders',
  (await api('POST', '/api/support/ask', stranger, { question: 'Where is it?', order_id: order.id })).status === 403);

// M5 continued
await setStatus(farRider, order.id, 'PICKED_UP');
for (const km of [3, 2.6, 2.2]) {
  await ping(farRider, north(km));
  await sleep(1200);
}
await setStatus(farRider, order.id, 'DELIVERED');
const ended = await Promise.race([streamEnded, sleep(5000).then(() => false)]);
const moves = events.filter((e) => e.type === 'location' && e.status === 'PICKED_UP');
check('M5 the stream shows every status', ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'].every((s) => events.some((e) => e.status === s)), events.map((e) => e.status));
check('M5 the rider moves on the stream', new Set(moves.map((e) => e.rider.lat)).size >= 2, moves);
check('M5 the ETA falls as the rider gets closer', moves.length >= 2 && moves.at(-1).eta_seconds < moves[0].eta_seconds, moves.map((e) => e.eta_seconds));
check('M5 the stream closes after delivery', ended);

// Bonus
const limited = await api('GET', `/api/orders/${order.id}`, customer);
check('Bonus rate limit headers are present', limited.headers.has('x-ratelimit-limit'));

// M3
await ping(nearRider, north(0.1));
const online = async () => (await api('GET', `/api/riders/${nearRider.id}`, nearRider)).body.online;
check('M3 a rider who pings is online', (await online()) === true);
console.log('      ... staying silent for 62 s');
await sleep(62_000);
check('M3 a rider silent for 60 s is offline', (await online()) === false);

console.log(failures === 0 ? '\nEverything passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
