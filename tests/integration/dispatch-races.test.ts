import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dispatchOrder, expireOffer } from '../../src/services/dispatch/dispatch.js';
import { sweepWaitingOrders } from '../../src/services/dispatch/worker.js';
import { pool } from '../../src/shared/db.js';
import { redis } from '../../src/shared/redis.js';
import {
  accept, type Actor, actors, adminToken, brokenInvariants, call, CENTRE, firstOffer, NOTHING_BROKEN, offersOf,
  ping, readyOrder, setStatus, start, until,
} from './helpers.js';

let stop: () => Promise<void>;
afterEach(async () => {
  expect(await brokenInvariants()).toEqual(NOTHING_BROKEN); // checked after every single test
  await stop();
});

describe('without the background worker, so each race is under our control', () => {
  beforeEach(async () => { stop = await start(); });

  it('makes one offer when 20 dispatches of the same order run together', async () => {
    const { riders, restaurants, customers } = await actors(10, 1, 1);
    await Promise.all(riders.map((rider) => ping(rider)));
    const orderId = await readyOrder(customers[0]!, restaurants[0]!);
    const results = await Promise.all(Array.from({ length: 20 }, () => dispatchOrder(orderId)));
    expect(results.filter((r) => r === 'offered')).toHaveLength(1);
  });

  it('never gives a rider more than their capacity when 20 orders want them at once', async () => {
    const { riders, restaurants, customers } = await actors(1, 1, 1, 2);
    await ping(riders[0]!);
    const orders = await Promise.all(Array.from({ length: 20 }, () => readyOrder(customers[0]!, restaurants[0]!)));
    const results = await Promise.all(orders.map((id) => dispatchOrder(id)));
    expect(results.filter((r) => r === 'offered')).toHaveLength(2);
    expect(await offersOf(riders[0]!)).toHaveLength(2);
  });

  it('counts 20 accepts of one offer as one, and gives each the same answer', async () => {
    const { riders, restaurants, customers } = await actors(1, 1, 1);
    await ping(riders[0]!);
    const orderId = await readyOrder(customers[0]!, restaurants[0]!);
    await dispatchOrder(orderId);
    const offer = (await offersOf(riders[0]!))[0]!;
    const results = await Promise.all(Array.from({ length: 20 }, () => accept(riders[0]!, offer.offer_id)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    const { rows } = await pool.query('SELECT active, reserved FROM riders WHERE id = $1', [riders[0]!.id]);
    expect(rows[0]).toEqual({ active: 1, reserved: 0 });
  });

  it('rejects a late accept even though no timeout job has run', async () => {
    const { riders, restaurants, customers } = await actors(1, 1, 1);
    await ping(riders[0]!);
    await dispatchOrder(await readyOrder(customers[0]!, restaurants[0]!));
    const offer = (await offersOf(riders[0]!))[0]!;
    await new Promise((resolve) => setTimeout(resolve, 2100));
    const late = await accept(riders[0]!, offer.offer_id);
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('OFFER_EXPIRED');
  });

  it('lets exactly one win when an accept races the timeout', async () => {
    const { riders, restaurants, customers } = await actors(20, 1, 1);
    const orders = await Promise.all(riders.map(() => readyOrder(customers[0]!, restaurants[0]!)));
    for (const [i, rider] of riders.entries()) {
      await ping(rider);
      await dispatchOrder(orders[i]!);
    }
    const open = (await pool.query("SELECT id, rider_id FROM offers WHERE status = 'PENDING'")).rows;
    await Promise.all(open.flatMap((offer) => {
      const rider = riders.find((r) => r.id === offer.rider_id)!;
      return [accept(rider, offer.id), expireOffer(offer.id, 'rider_offline')];
    }));
    const { rows } = await pool.query(
      "SELECT count(*)::int AS n FROM offers WHERE id = ANY ($1) AND status = 'PENDING'", [open.map((o) => o.id)]);
    expect(rows[0].n).toBe(0);
  });

  it('cannot both cancel an order and assign it', async () => {
    const { riders, restaurants, customers } = await actors(1, 1, 1);
    const admin = { id: '', token: await adminToken() };
    await ping(riders[0]!);
    const orderId = await readyOrder(customers[0]!, restaurants[0]!);
    await dispatchOrder(orderId);
    const offer = (await offersOf(riders[0]!))[0]!;
    await Promise.all([accept(riders[0]!, offer.offer_id), setStatus(admin, orderId, 'CANCELLED')]);
    const { rows } = await pool.query('SELECT active, reserved FROM riders WHERE id = $1', [riders[0]!.id]);
    expect(rows[0]).toEqual({ active: 0, reserved: 0 }); // whichever won, the slot is free again
  });

  it('does not let a rider answer or see another rider\'s offer', async () => {
    const { riders, restaurants, customers } = await actors(2, 1, 1);
    await ping(riders[0]!);
    await dispatchOrder(await readyOrder(customers[0]!, restaurants[0]!));
    const offer = (await offersOf(riders[0]!))[0]!;
    expect((await accept(riders[1]!, offer.offer_id)).status).toBe(403);
    expect((await call('GET', `/api/riders/${riders[0]!.id}/offers`, riders[1]!.token)).status).toBe(403);
  });

  it('batches a second order onto the rider already going to that restaurant', async () => {
    const { riders, restaurants, customers } = await actors(2, 1, 1);
    const [holder, closer] = riders as [Actor, Actor];
    await ping(holder, 1);
    const first = await readyOrder(customers[0]!, restaurants[0]!);
    await dispatchOrder(first);
    await accept(holder, (await offersOf(holder))[0]!.offer_id);

    await pool.query('UPDATE restaurants SET lat = $1, lng = $2', [CENTRE.lat, CENTRE.lng]);
    await ping(closer, 0); // nearer, but empty-handed
    const second = await readyOrder(customers[0]!, restaurants[0]!);
    await dispatchOrder(second);
    expect((await offersOf(holder))[0]).toMatchObject({ order_id: second, batched: true });
  });

  it('looks further out for riders during a surge', async () => {
    const { riders, restaurants, customers } = await actors(1, 1, 1);
    await pool.query('UPDATE restaurants SET lat = $1, lng = $2', [CENTRE.lat, CENTRE.lng]);
    await ping(riders[0]!, 8); // outside the normal 5 km
    expect(await dispatchOrder(await readyOrder(customers[0]!, restaurants[0]!))).toBe('offered');
  });
});

describe('with the worker running', () => {
  beforeEach(async () => { stop = await start({ workers: true }); });

  it('offers to the nearest rider, then to the next one after the timeout', async () => {
    const { riders, restaurants, customers } = await actors(2, 1, 1);
    const [near, far] = riders as [Actor, Actor];
    await pool.query('UPDATE restaurants SET lat = $1, lng = $2', [CENTRE.lat, CENTRE.lng]);
    await ping(near, 0.2);
    await ping(far, 3);
    const orderId = await readyOrder(customers[0]!, restaurants[0]!);

    const ignored = await firstOffer(near, orderId);
    expect(await offersOf(far)).toEqual([]);
    const next = await firstOffer(far, orderId); // the near rider never answers
    expect((await accept(near, ignored.offer_id)).body.error.code).toBe('OFFER_EXPIRED');
    expect((await accept(far, next.offer_id)).status).toBe(200);
    expect((await setStatus(far, orderId, 'PICKED_UP')).status).toBe(200);
    expect((await setStatus(far, orderId, 'DELIVERED')).body.status).toBe('DELIVERED');
  });

  it('moves on at once when a rider declines', async () => {
    const { riders, restaurants, customers } = await actors(2, 1, 1);
    await ping(riders[0]!, 0.1);
    const orderId = await readyOrder(customers[0]!, restaurants[0]!);
    const offer = await firstOffer(riders[0]!, orderId);
    await ping(riders[1]!, 3);
    await call('POST', `/api/riders/${riders[0]!.id}/offers/${offer.offer_id}/decline`, riders[0]!.token);
    await firstOffer(riders[1]!, orderId);
  });

  it('takes a silent rider offline and stops offering to them', async () => {
    const { riders, restaurants, customers } = await actors(1, 1, 1);
    const rider = riders[0]!;
    const state = async () => (await call('GET', `/api/riders/${rider.id}`, rider.token)).body;
    expect((await state()).online).toBe(false);
    await ping(rider);
    expect((await state()).online).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 4200));
    expect((await state()).online).toBe(false);
    const orderId = await readyOrder(customers[0]!, restaurants[0]!);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await offersOf(rider)).toEqual([]);
    await ping(rider); // back online: the waiting order finds them
    await firstOffer(rider, orderId);
  });

  it('recovers waiting orders after Redis loses everything', async () => {
    const { riders, restaurants, customers } = await actors(1, 1, 1);
    const orderId = await readyOrder(customers[0]!, restaurants[0]!);
    await redis.flushdb();
    await ping(riders[0]!);
    await firstOffer(riders[0]!, orderId);
  });

  it('cancels and refunds an order nobody can deliver', async () => {
    const { restaurants, customers } = await actors(0, 1, 1);
    const orderId = await readyOrder(customers[0]!, restaurants[0]!);
    await pool.query("UPDATE orders SET ready_at = now() - interval '31 minutes' WHERE id = $1", [orderId]);
    await sweepWaitingOrders();
    const { body } = await call('GET', `/api/orders/${orderId}`, customers[0]!.token);
    expect(body).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_DUE' });
  });

  it('delivers 60 orders with 15 riders who all grab, retry and ignore offers at random', async () => {
    const { riders, restaurants, customers } = await actors(15, 3, 5);
    let delivered = 0;
    let running = true;
    const ride = async (rider: Actor) => {
      while (running) {
        await ping(rider, Math.random() * 2);
        for (const offer of await offersOf(rider)) {
          if (Math.random() < 0.15) continue; // ignored: it must time out and move on
          const [first] = await Promise.all([accept(rider, offer.offer_id), accept(rider, offer.offer_id)]);
          if (first.status !== 200) continue;
          await setStatus(rider, offer.order_id, 'PICKED_UP');
          if ((await setStatus(rider, offer.order_id, 'DELIVERED')).status === 200) delivered += 1;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    const riding = riders.map(ride);
    await Promise.all(Array.from({ length: 60 }, (_, i) =>
      readyOrder(customers[i % 5]!, restaurants[i % 3]!)));
    await until(async () => delivered === 60, 25_000);
    running = false;
    await Promise.all(riding);
  });
});
