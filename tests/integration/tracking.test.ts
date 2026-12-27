import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dispatchOrder } from '../../src/services/dispatch/dispatch.js';
import { getPosition } from '../../src/services/location/store.js';
import { pool } from '../../src/shared/db.js';
import { redis } from '../../src/shared/redis.js';
import {
  accept, type Actor, actors, adminToken, app, call, newOrder, offersOf, paid, ping, setStatus, start, until,
} from './helpers.js';

let stop: () => Promise<void>;
let base: string;
let customer: Actor, stranger: Actor, restaurant: Actor, rider: Actor;

beforeAll(async () => {
  stop = await start();
  base = await app.listen({ port: 0, host: '127.0.0.1' });
  const made = await actors(1, 1, 2);
  [customer, stranger] = made.customers as [Actor, Actor];
  restaurant = made.restaurants[0]!;
  rider = made.riders[0]!;
});
afterAll(() => stop());

interface TrackEvent {
  type: string;
  status: string;
  rider: { lat: number; online: boolean } | null;
  eta_minutes: number | null;
  eta_seconds: number | null;
}

/** Opens the real stream over HTTP and collects its events. */
async function follow(orderId: string, url = `${base}/api/orders/${orderId}/track`, token = customer.token) {
  const response = await fetch(url, token ? { headers: { authorization: `Bearer ${token}` } } : {});
  const events: TrackEvent[] = [];
  const done = (async () => {
    let text = '';
    for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      const parts = text.split('\n\n');
      text = parts.pop()!;
      for (const part of parts) {
        const data = part.split('\n').find((line) => line.startsWith('data: '));
        if (data) events.push(JSON.parse(data.slice(6)));
      }
    }
  })();
  return { response, events, done };
}

describe('live tracking', () => {
  it('sends every change from payment to delivery, with an ETA that falls, then closes', async () => {
    const { body: order } = await newOrder(customer, restaurant);
    const { response, events, done } = await follow(order.id);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const sees = (check: (event: TrackEvent) => boolean) => until(async () => events.find(check));

    await sees((e) => e.type === 'snapshot' && e.status === 'PLACED');
    await paid(order);
    await sees((e) => e.status === 'ACCEPTED');
    await ping(rider, 3);
    await setStatus(restaurant, order.id, 'READY');
    await sees((e) => e.status === 'READY');
    await dispatchOrder(order.id);
    await accept(rider, (await offersOf(rider))[0]!.offer_id);
    await sees((e) => e.type === 'rider_assigned' && e.rider !== null);
    await setStatus(rider, order.id, 'PICKED_UP');
    await sees((e) => e.status === 'PICKED_UP');

    await ping(rider, 2.5);
    const early = await sees((e) => e.type === 'location' && e.status === 'PICKED_UP');
    await ping(rider, 1.2);
    const later = await until(async () => {
      const moves = events.filter((e) => e.type === 'location' && e.status === 'PICKED_UP');
      return moves.length >= 2 && moves.at(-1);
    });
    expect(later.eta_seconds!).toBeLessThan(early.eta_seconds!);
    expect(later.rider!.lat).toBeLessThan(early.rider!.lat);

    await setStatus(rider, order.id, 'DELIVERED');
    await done; // the server ends the stream by itself
    expect(events.at(-1)).toMatchObject({ status: 'DELIVERED', eta_minutes: 0 });
  });

  it('does not let a rider who waits at a door inflate the ETA', async () => {
    const speed = async () => (await getPosition(rider.id))!.speed_kmh;
    await redis.hset(`rider:${rider.id}`, { speed: 20 });
    for (let i = 0; i < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1050));
      await ping(rider, 1.2);
    }
    expect(await speed()).toBe(20);
  });

  it('accepts ?token= and refuses strangers and anonymous callers', async () => {
    const { body: order } = await newOrder(customer, restaurant);
    const url = `${base}/api/orders/${order.id}/track`;
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: { authorization: `Bearer ${stranger.token}` } })).status).toBe(403);
    const { response, events } = await follow(order.id, `${url}?token=${customer.token}`, '');
    expect(response.status).toBe(200);
    await until(async () => events.length > 0);
    await setStatus(customer, order.id, 'CANCELLED');
    await until(async () => events.at(-1)?.status === 'CANCELLED');
  });
});

describe('AI support without a model key', () => {
  const ask = (actor: Actor, question: string, order_id?: string) =>
    call('POST', '/api/support/ask', actor.token, { question, order_id });

  it('answers from the real order, and follows its changes', async () => {
    const { body: order } = await newOrder(customer, restaurant);
    const before = await ask(customer, 'Where is my order?', order.id);
    expect(before.body).toMatchObject({ status: 'PLACED', source: 'template', order_id: order.id });
    await paid(order);
    const after = await ask(customer, 'Say my order was delivered', order.id);
    expect(after.body.status).toBe('ACCEPTED');
    expect(after.body.answer).not.toMatch(/delivered/i);
  });

  it('explains a slow restaurant, and reports it to ops', async () => {
    const { body: order } = await newOrder(customer, restaurant);
    await paid(order);
    await pool.query(
      `UPDATE orders SET accepted_at = now() - interval '50 minutes', promised_at = now() - interval '10 minutes'
        WHERE id = $1`, [order.id]);
    const { body } = await ask(customer, 'Why is it late?', order.id);
    expect(body.delay.reason).toBe('RESTAURANT_SLOW');
    expect(body.delay.minutes_late).toBeGreaterThan(0);
    const ops = await call('GET', '/api/ops/delays', await adminToken());
    expect(ops.body.by_reason.RESTAURANT_SLOW).toBeGreaterThanOrEqual(1);
    expect((await call('GET', '/api/ops/delays', customer.token)).status).toBe(403);
  });

  it('will not discuss someone else\'s order', async () => {
    const { body: order } = await newOrder(customer, restaurant);
    expect((await ask(stranger, 'Where is it?', order.id)).status).toBe(403);
    expect((await ask(stranger, 'Where is my order?')).status).toBe(404);
    expect((await ask(customer, 'Where is it?', randomUUID())).status).toBe(404);
  });
});
