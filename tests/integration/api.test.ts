import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_PASSWORD, seedDemoAccounts } from '../../src/services/identity/service.js';
import { pool } from '../../src/shared/db.js';
import { type Actor, actors, adminToken, app, call, newOrder, paid, setStatus, start, webhook } from './helpers.js';

let stop: () => Promise<void>;
let customer: Actor, stranger: Actor, restaurant: Actor, rider: Actor;

beforeAll(async () => {
  stop = await start();
  const made = await actors(1, 1, 2);
  [customer, stranger] = made.customers as [Actor, Actor];
  restaurant = made.restaurants[0]!;
  rider = made.riders[0]!;
});
afterAll(() => stop());

describe('auth, roles and errors', () => {
  const account = { role: 'customer', name: 'Asha', email: 'Asha@Test.dev', password: 'long-enough' };

  it('registers, signs in, and refuses a second account with the same email', async () => {
    expect((await call('POST', '/api/auth/register', undefined, account)).status).toBe(201);
    const again = await call('POST', '/api/auth/register', undefined, { ...account, email: 'asha@test.dev' });
    expect(again.body.error.code).toBe('EMAIL_TAKEN');
    const login = await call('POST', '/api/auth/login', undefined, account);
    expect(login.body.token).toBeTypeOf('string');
    const wrong = await call('POST', '/api/auth/login', undefined, { ...account, password: 'nope-nope' });
    expect(wrong.status).toBe(401);
  });

  it('has a working demo login for every role, and seeding twice is harmless', async () => {
    await seedDemoAccounts();
    for (const role of ['customer', 'restaurant', 'rider', 'admin']) {
      const { body } = await call('POST', '/api/auth/login', undefined, {
        email: `${role}@demo.tomato.dev`, password: DEMO_PASSWORD,
      });
      expect(body.role).toBe(role);
    }
  });

  it('never lets anyone register as admin', async () => {
    const result = await call('POST', '/api/auth/register', undefined, { ...account, role: 'admin', email: 'x@y.dev' });
    expect(result.status).toBe(400);
  });

  it('uses one error shape for every kind of failure', async () => {
    const failures = [
      await call('GET', `/api/orders/${randomUUID()}`),
      await call('GET', `/api/orders/${randomUUID()}`, 'not-a-token'),
      await call('GET', `/api/orders/${randomUUID()}`, customer.token),
      await call('GET', '/api/orders/not-a-uuid', customer.token),
      await call('POST', '/api/orders', rider.token, {}),
      await call('POST', '/api/orders', customer.token, {}, { 'idempotency-key': 'k' }),
      await call('GET', '/nowhere'),
    ];
    expect(failures.map((f) => f.status)).toEqual([401, 401, 404, 400, 403, 400, 404]);
    for (const { body } of failures) {
      expect(Object.keys(body)).toEqual(['error']);
      expect(Object.keys(body.error).sort()).toEqual(['code', 'details', 'message', 'request_id']);
    }
  });

  it('puts test restaurants at exact places when asked', async () => {
    const place = { lat: 12.9, lng: 77.5 };
    const { body } = await call('POST', '/api/eval/actors', undefined, { restaurants: 1, restaurant_locations: [place] });
    const { rows } = await pool.query('SELECT lat, lng FROM restaurants WHERE id = $1', [body.restaurants[0].id]);
    expect(rows[0]).toEqual(place);
  });

  it('serves the demo site at /, without shadowing the API', async () => {
    const page = await app.inject({ method: 'GET', url: '/' });
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).toContain('<title>Tomato Live</title>');
    for (const file of ['/style.css', '/js/main.js', '/vendor/three-0.170.0.module.min.js', '/fonts/gabarito-v6.woff2']) {
      expect((await app.inject({ method: 'GET', url: file })).statusCode).toBe(200);
    }
    for (const secret of ['/.env', '/../.env', '/..%2f.env', '/package.json']) {
      expect((await app.inject({ method: 'GET', url: secret })).statusCode).toBe(404);
    }
    expect((await call('GET', '/api/nothing')).body.error.code).toBe('NOT_FOUND');
  });

  it('accepts doubled and trailing slashes in the address', async () => {
    expect((await call('POST', '//api/eval/actors', undefined, { riders: 1 })).status).toBe(200);
    expect((await call('GET', '/health/')).status).toBe(200);
  });

  it('serves OpenAPI docs with every contract route', async () => {
    const { body } = await call('GET', '/docs/json');
    for (const path of [
      '/api/orders', '/api/orders/{id}', '/api/orders/{id}/status', '/api/orders/{id}/track',
      '/api/riders/{id}/location', '/api/riders/{id}/offers', '/api/riders/{id}/offers/{offerId}/accept',
      '/api/payments/webhook', '/api/support/ask', '/api/eval/actors',
    ]) expect(body.paths).toHaveProperty([path]);
    expect(body.paths['/api/payments/webhook'].post.requestBody).toBeDefined();
  });
});

describe('orders', () => {
  it('creates one order from 50 identical requests at once', async () => {
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 50 }, () => newOrder(customer, restaurant, key)));
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM idempotency_keys WHERE key = $1', [key]);
    expect(rows[0].n).toBe(1);
  });

  it('refuses the same key for a different order, but not for another customer', async () => {
    const key = randomUUID();
    const first = await newOrder(customer, restaurant, key);
    const changed = await newOrder(customer, restaurant, key, { items: [{ name: 'Tea', quantity: 1, price: 10 }] });
    expect(changed.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const other = await newOrder(stranger, restaurant, key);
    expect(other.status).toBe(201);
    expect(other.body.id).not.toBe(first.body.id);
  });

  it('needs an Idempotency-Key', async () => {
    const result = await call('POST', '/api/orders', customer.token, { restaurant_id: restaurant.id, items: [{ name: 'Tea', price: 1 }] });
    expect(result.status).toBe(400);
  });

  it('charges the menu price, whatever price the caller sends', async () => {
    const { body } = await newOrder(customer, restaurant, randomUUID(), {
      items: [{ name: 'veg biryani', quantity: 2, price: 1 }],
    });
    expect(body.total).toBe(398);
  });

  it('understands other field spellings and falls back to the saved address', async () => {
    const result = await call('POST', '/api/orders', customer.token,
      { restaurantId: restaurant.id, items: [{ name: 'Tea', qty: 3, unit_price: 10.5 }] },
      { 'idempotency-key': randomUUID() });
    expect(result.status).toBe(201);
    expect(result.body.total).toBe(31.5);
  });

  it('hides an order from everyone who is not part of it', async () => {
    const { body: order } = await newOrder(customer, restaurant);
    const statusFor = async (token: string) => (await call('GET', `/api/orders/${order.id}`, token)).status;
    expect(await statusFor(customer.token)).toBe(200);
    expect(await statusFor(restaurant.token)).toBe(200);
    expect(await statusFor(await adminToken())).toBe(200);
    expect(await statusFor(stranger.token)).toBe(403);
    expect(await statusFor(rider.token)).toBe(403);
  });

  it('rejects illegal moves with 409 and the wrong role with 403', async () => {
    const { body: order } = await newOrder(customer, restaurant);
    expect((await setStatus(restaurant, order.id, 'READY')).body.error.code).toBe('INVALID_TRANSITION');
    expect((await setStatus(rider, order.id, 'DELIVERED')).status).toBe(409);
    expect((await setStatus(customer, order.id, 'ACCEPTED')).status).toBe(403);
    expect((await setStatus(restaurant, order.id, 'ACCEPTED')).body.error.code).toBe('PAYMENT_REQUIRED');
    expect((await setStatus(customer, order.id, 'CANCELLED')).body.status).toBe('CANCELLED');
    expect((await setStatus(customer, order.id, 'CANCELLED')).status).toBe(409);
  });
});

describe('payment webhook', () => {
  const event = (order: { id: string; total: number }, id: string = randomUUID()) =>
    ({ id, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const statusOf = async (id: string) => (await call('GET', `/api/orders/${id}`, customer.token)).body.status;

  it('accepts the order, and lets the restaurant confirm once', async () => {
    const { body: order } = await newOrder(customer, restaurant);
    expect((await paid(order)).json()).toEqual({ received: true, duplicate: false });
    expect(await statusOf(order.id)).toBe('ACCEPTED');
    expect((await setStatus(restaurant, order.id, 'ACCEPTED')).status).toBe(200);
    expect((await setStatus(restaurant, order.id, 'ACCEPTED')).status).toBe(409);
  });

  it('rejects forged, changed, old and unsigned events, and changes nothing', async () => {
    const { body: order } = await newOrder(customer, restaurant);
    const body = event(order);
    const now = Math.floor(Date.now() / 1000);
    expect((await webhook(body, { secret: 'wrong' })).statusCode).toBe(401);
    expect((await webhook(body, { body: JSON.stringify(body).replace('succeeded', 'Succeeded') })).statusCode).toBe(401);
    expect((await webhook(body, { at: now - 600 })).statusCode).toBe(401);
    expect((await call('POST', '/api/payments/webhook', undefined, body)).status).toBe(401);
    expect(await statusOf(order.id)).toBe('PLACED');
  });

  it('processes 20 copies of one event once', async () => {
    const { body: order } = await newOrder(customer, restaurant);
    const id = randomUUID();
    const results = await Promise.all(Array.from({ length: 20 }, () => paid(order, id)));
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    expect(results.filter((r) => !r.json().duplicate)).toHaveLength(1);
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM order_events WHERE order_id = $1 AND type = 'ACCEPTED'", [order.id]);
    expect(rows[0].n).toBe(1);
  });

  it('refuses the wrong amount, then still accepts the right one', async () => {
    const { body: order } = await newOrder(customer, restaurant);
    expect((await webhook(event({ ...order, total: 1 }))).statusCode).toBe(422);
    expect(await statusOf(order.id)).toBe('PLACED');
    expect((await paid(order)).statusCode).toBe(200);
    expect(await statusOf(order.id)).toBe('ACCEPTED');
  });

  it('flags a refund when the payment arrives after a cancellation', async () => {
    const { body: order } = await newOrder(customer, restaurant);
    await setStatus(customer, order.id, 'CANCELLED');
    await paid(order);
    const { body } = await call('GET', `/api/orders/${order.id}`, customer.token);
    expect(body).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_DUE' });
  });

  it('answers 404 for an unknown order', async () => {
    expect((await webhook(event({ id: randomUUID(), total: 5 }))).statusCode).toBe(404);
  });
});

describe('rate limiting', () => {
  it('answers 429 with Retry-After once the limit is passed', async () => {
    // The limit is 60 a minute. Even if the minute rolls over mid-test, 121 calls must pass it.
    const results = [];
    for (let i = 0; i < 121; i += 1) {
      results.push(await call('POST', '/api/support/ask', stranger.token, { question: 'where is my order?' }));
    }
    const limited = results.find((r) => r.status === 429)!;
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });
});
