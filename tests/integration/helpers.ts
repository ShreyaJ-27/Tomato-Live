import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { startDispatchWorker } from '../../src/services/dispatch/worker.js';
import { seedAdmin, seedDemoAccounts } from '../../src/services/identity/service.js';
import { startOfflineSweeper } from '../../src/services/location/sweeper.js';
import { sign } from '../../src/services/payment/signature.js';
import { migrate, pool } from '../../src/shared/db.js';
import { redis } from '../../src/shared/redis.js';

export interface Actor {
  id: string;
  token: string;
}
export const CENTRE = { lat: 12.9716, lng: 77.5946 };

export let app: FastifyInstance;

/** A clean database and Redis, plus a running app. Pass workers: true for dispatch tests. */
export async function start(options: { workers?: boolean } = {}): Promise<() => Promise<void>> {
  await migrate();
  await pool.query(
    'TRUNCATE users, restaurants, menu_items, riders, orders, order_items, order_events, idempotency_keys, payment_events, offers CASCADE',
  );
  await redis.flushdb();
  await seedAdmin();
  await seedDemoAccounts();
  app = await buildApp();
  await app.ready();
  const stopWorker = options.workers ? startDispatchWorker() : async () => {};
  const stopSweeper = options.workers ? startOfflineSweeper() : () => {};
  return async () => {
    stopSweeper();
    await stopWorker();
    await app.close();
  };
}

export async function call(
  method: 'GET' | 'POST', url: string, token?: string, body?: unknown, headers: Record<string, string> = {},
) {
  const response = await app.inject({
    method, url,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body === undefined ? {} : { payload: body as object }),
  });
  return { status: response.statusCode, body: response.json(), headers: response.headers };
}

export async function actors(
  riders: number, restaurants: number, customers: number, capacity = 2,
): Promise<{ riders: Actor[]; restaurants: Actor[]; customers: Actor[] }> {
  const { body } = await call('POST', '/api/eval/actors', undefined, {
    riders, restaurants, customers, near: CENTRE, rider_capacity: capacity,
  });
  return body;
}

export async function adminToken(): Promise<string> {
  const { body } = await call('POST', '/api/auth/login', undefined, {
    email: 'admin@test.dev', password: 'admin-password',
  });
  return body.token;
}

export const newOrder = (customer: Actor, restaurant: Actor, key: string = randomUUID(), body = {}) =>
  call('POST', '/api/orders', customer.token, {
    restaurant_id: restaurant.id,
    items: [{ name: 'Test Thali', quantity: 2, price: 100 }],
    drop: { lat: CENTRE.lat + 0.01, lng: CENTRE.lng + 0.01 },
    ...body,
  }, { 'idempotency-key': key });

export function webhook(event: unknown, options: { at?: number; secret?: string; body?: string } = {}) {
  const at = options.at ?? Math.floor(Date.now() / 1000);
  const signedBody = JSON.stringify(event);
  return app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: {
      'content-type': 'application/json',
      'x-signature': `t=${at},v1=${sign(signedBody, at, options.secret ?? 'whsec_test')}`,
    },
    payload: options.body ?? signedBody,
  });
}

export const paid = (order: { id: string; total: number }, id: string = randomUUID()) =>
  webhook({ id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });

export const setStatus = (actor: Actor, orderId: string, status: string) =>
  call('POST', `/api/orders/${orderId}/status`, actor.token, { status });

export async function readyOrder(customer: Actor, restaurant: Actor, body = {}): Promise<string> {
  const { body: order } = await newOrder(customer, restaurant, randomUUID(), body);
  await paid(order);
  await setStatus(restaurant, order.id, 'READY');
  return order.id;
}

/** offsetKm moves the rider north of the centre. */
export const ping = (rider: Actor, offsetKm = 0) =>
  call('POST', `/api/riders/${rider.id}/location`, rider.token, {
    lat: CENTRE.lat + offsetKm / 111.32, lng: CENTRE.lng,
  });

export const offersOf = async (rider: Actor): Promise<{ offer_id: string; order_id: string; batched: boolean }[]> =>
  (await call('GET', `/api/riders/${rider.id}/offers`, rider.token)).body.offers;

export const accept = (rider: Actor, offerId: string) =>
  call('POST', `/api/riders/${rider.id}/offers/${offerId}/accept`, rider.token);

export async function until<T>(check: () => Promise<T | undefined | false>, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) throw new Error('Timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export const firstOffer = (rider: Actor, orderId?: string) =>
  until(async () => (await offersOf(rider)).find((o) => !orderId || o.order_id === orderId));

/** The promises that must hold in the database after any amount of chaos. */
export async function brokenInvariants() {
  const { rows } = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM riders WHERE active + reserved > capacity OR active < 0 OR reserved < 0) AS over_capacity,
      (SELECT count(*)::int FROM (SELECT order_id FROM offers WHERE status = 'ACCEPTED'
         GROUP BY order_id HAVING count(*) > 1) x) AS double_assigned,
      (SELECT count(*)::int FROM riders r WHERE r.active <>
         (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP'))) AS active_drift,
      (SELECT count(*)::int FROM riders r WHERE r.reserved <>
         (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING')) AS reserved_drift`);
  return rows[0];
}
export const NOTHING_BROKEN = { over_capacity: 0, double_assigned: 0, active_drift: 0, reserved_drift: 0 };
