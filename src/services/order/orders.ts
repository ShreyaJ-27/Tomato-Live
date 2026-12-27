import { createHash, randomUUID } from 'node:crypto';
import type { User } from '../../shared/auth.js';
import { type Db, pool, transaction } from '../../shared/db.js';
import { badRequest, conflict, forbidden, notFound } from '../../shared/errors.js';
import { orderChannel, publish, recordEvent } from '../../shared/events.js';
import { distanceKm, type Point } from '../../shared/geo.js';
import type { OrderStatus } from '../../shared/schemas.js';
import { closeOpenOffer, releaseActiveSlot } from '../dispatch/slots.js';
import { queueDispatch } from '../dispatch/queue.js';
import { DEFAULT_SPEED_KMH, ROAD_FACTOR } from '../tracking/eta.js';
import { checkTransition, nextStatuses } from './state-machine.js';

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  total: number;
  drop_lat: number;
  drop_lng: number;
  dispatch_round: number;
  refund_due: boolean;
  created_at: Date;
  promised_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  restaurant_confirmed_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
}

export interface NewOrder {
  restaurant_id: string;
  items: { menu_item_id?: string; name?: string; quantity: number; price?: number }[];
  drop?: Point;
}

/** Every status an order can move to, with the column that records when. */
const TIMESTAMP_COLUMN = {
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
} as const;

// ---------------------------------------------------------------- reading

export async function findOrder(orderId: string, db: Db = pool): Promise<OrderRow> {
  const { rows } = await db.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

/** Locks the row until the transaction ends. Every change to an order starts here. */
export async function lockOrder(tx: Db, orderId: string): Promise<OrderRow> {
  const { rows } = await tx.query<OrderRow>('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

export function assertCanView(user: User, order: OrderRow): void {
  const people = [order.customer_id, order.restaurant_id, order.rider_id];
  if (user.role !== 'admin' && !people.includes(user.id)) {
    throw forbidden('This order belongs to someone else');
  }
}

function paymentStatus(order: OrderRow): 'PENDING' | 'PAID' | 'REFUND_DUE' {
  if (!order.paid_at) return 'PENDING';
  return order.refund_due ? 'REFUND_DUE' : 'PAID';
}

export async function toOrderJson(order: OrderRow) {
  const items = await pool.query<{ name: string; quantity: number; unit_price: number }>(
    'SELECT name, quantity, unit_price FROM order_items WHERE order_id = $1 ORDER BY id',
    [order.id],
  );
  const iso = (date: Date | null) => date?.toISOString() ?? null;
  return {
    id: order.id,
    status: order.status,
    total: order.total,
    payment_status: paymentStatus(order),
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    rider_id: order.rider_id,
    items: items.rows,
    drop: { lat: order.drop_lat, lng: order.drop_lng },
    created_at: order.created_at.toISOString(),
    promised_at: order.promised_at.toISOString(),
    paid_at: iso(order.paid_at),
    accepted_at: iso(order.accepted_at),
    ready_at: iso(order.ready_at),
    assigned_at: iso(order.assigned_at),
    picked_up_at: iso(order.picked_up_at),
    delivered_at: iso(order.delivered_at),
    cancelled_at: iso(order.cancelled_at),
  };
}

// ---------------------------------------------------------------- creating

/**
 * Creates an order once per (customer, Idempotency-Key).
 * If two identical requests race, the second INSERT waits for the first transaction
 * to finish, then sees the key is taken and returns the first order.
 */
export async function createOrder(customer: User, key: string, input: NewOrder) {
  const requestHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const orderId = randomUUID();

  const replayOf = await transaction(async (tx) => {
    const claimed = await tx.query(
      `INSERT INTO idempotency_keys (customer_id, key, request_hash, order_id)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [customer.id, key, requestHash, orderId],
    );
    if (claimed.rowCount === 0) {
      const { rows } = await tx.query<{ request_hash: string; order_id: string }>(
        'SELECT request_hash, order_id FROM idempotency_keys WHERE customer_id = $1 AND key = $2',
        [customer.id, key],
      );
      const first = rows[0]!;
      if (first.request_hash !== requestHash) {
        throw conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used for a different order');
      }
      return first.order_id;
    }
    await insertOrder(tx, orderId, customer, input);
    return null;
  });

  return { order: await findOrder(replayOf ?? orderId), replayed: replayOf !== null };
}

async function insertOrder(tx: Db, orderId: string, customer: User, input: NewOrder): Promise<void> {
  const restaurants = await tx.query<Point & { prep_minutes: number; allow_custom_items: boolean }>(
    'SELECT lat, lng, prep_minutes, allow_custom_items FROM restaurants WHERE id = $1',
    [input.restaurant_id],
  );
  const restaurant = restaurants.rows[0];
  if (!restaurant) throw notFound('Restaurant');

  const items = await priceItems(tx, input, restaurant.allow_custom_items);
  const total = Math.round(items.reduce((sum, i) => sum + i.unit_price * i.quantity, 0) * 100) / 100;
  if (total > 1_000_000) throw badRequest('The order total is too large');

  const drop = input.drop ?? (await savedAddress(tx, customer.id));
  const travelMinutes = ((distanceKm(restaurant, drop) * ROAD_FACTOR) / DEFAULT_SPEED_KMH) * 60;
  const promisedMinutes = restaurant.prep_minutes + travelMinutes + 10; // 10 to find a rider and collect

  await tx.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, total, drop_lat, drop_lng, promised_at)
     VALUES ($1, $2, $3, $4, $5, $6, now() + $7 * interval '1 minute')`,
    [orderId, customer.id, input.restaurant_id, total, drop.lat, drop.lng, promisedMinutes],
  );
  await tx.query(
    `INSERT INTO order_items (order_id, name, quantity, unit_price)
     SELECT $1, name, quantity, unit_price
       FROM unnest($2::text[], $3::int[], $4::numeric[]) AS item (name, quantity, unit_price)`,
    [orderId, items.map((i) => i.name), items.map((i) => i.quantity), items.map((i) => i.unit_price)],
  );
  await recordEvent(tx, orderId, 'PLACED', customer.id);
}

/** The menu price always wins. A price sent by the caller only counts for test-hook restaurants. */
async function priceItems(tx: Db, input: NewOrder, allowCustomItems: boolean) {
  const { rows: menu } = await tx.query<{ id: string; name: string; price: number }>(
    'SELECT id, name, price FROM menu_items WHERE restaurant_id = $1',
    [input.restaurant_id],
  );
  return input.items.map((item, index) => {
    const listed = menu.find((m) =>
      item.menu_item_id ? m.id === item.menu_item_id : m.name.toLowerCase() === item.name?.toLowerCase(),
    );
    if (listed) return { name: listed.name, quantity: item.quantity, unit_price: listed.price };
    if (allowCustomItems && item.price !== undefined) {
      return { name: item.name ?? 'Custom item', quantity: item.quantity, unit_price: item.price };
    }
    throw badRequest('This item is not on the restaurant\'s menu', { field: `items.${index}` });
  });
}

async function savedAddress(tx: Db, customerId: string): Promise<Point> {
  const { rows } = await tx.query<{ lat: number | null; lng: number | null }>(
    'SELECT home_lat AS lat, home_lng AS lng FROM users WHERE id = $1',
    [customerId],
  );
  const { lat, lng } = rows[0] ?? {};
  if (lat == null || lng == null) {
    throw badRequest('Send a drop location, or save an address when you register', { field: 'drop' });
  }
  return { lat, lng };
}

// ---------------------------------------------------------------- changing status

/** Handles POST /api/orders/:id/status for every role. */
export async function changeStatus(user: User, orderId: string, to: OrderStatus): Promise<OrderRow> {
  const updated = await transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    // Customers and restaurants must own the order. A rider may not be assigned yet, so that
    // is checked after legality: an impossible move is a 409 whoever asks for it.
    if (user.role !== 'rider') assertCanView(user, order);

    // Payment already accepted the order. The restaurant may confirm that once.
    if (to === 'ACCEPTED' && order.status === 'ACCEPTED' && user.role === 'restaurant' && !order.restaurant_confirmed_at) {
      await tx.query('UPDATE orders SET restaurant_confirmed_at = now() WHERE id = $1', [orderId]);
      await recordEvent(tx, orderId, 'RESTAURANT_CONFIRMED', user.id);
      return findOrder(orderId, tx);
    }

    const check = checkTransition(order.status, to, user.role);
    if (check === 'illegal' || to === 'PLACED') { // nothing ever moves back to PLACED
      throw conflict('INVALID_TRANSITION', `An order cannot go from ${order.status} to ${to}`, {
        from: order.status, to, allowed: nextStatuses(order.status),
      });
    }
    if (check === 'wrong_role') throw forbidden(`A ${user.role} cannot move an order to ${to}`);
    assertCanView(user, order);
    if (to === 'ACCEPTED' && !order.paid_at) {
      throw conflict('PAYMENT_REQUIRED', 'The order can only be accepted after payment succeeds');
    }

    return applyStatus(tx, order, to, user.id);
  });

  await afterStatusChange(updated);
  return updated;
}

/**
 * Writes a status the caller has already checked, plus its side effects on rider slots.
 * The order row must be locked by the same transaction.
 */
export async function applyStatus(
  tx: Db, order: OrderRow, to: keyof typeof TIMESTAMP_COLUMN,
  actorId: string | null, data: Record<string, unknown> = {},
): Promise<OrderRow> {
  // Sent together to save round trips. Postgres runs them in this order.
  const steps: Promise<unknown>[] = [
    tx.query(
      `UPDATE orders SET status = $2, ${TIMESTAMP_COLUMN[to]} = now(),
              refund_due = ($2 = 'CANCELLED' AND paid_at IS NOT NULL)
        WHERE id = $1`,
      [order.id, to],
    ),
    recordEvent(tx, order.id, to, actorId, data),
  ];
  if (to === 'CANCELLED') steps.push(closeOpenOffer(tx, order.id, 'REVOKED'));
  if ((to === 'CANCELLED' || to === 'DELIVERED') && order.rider_id) {
    steps.push(releaseActiveSlot(tx, order.rider_id));
  }
  await Promise.all(steps);
  return findOrder(order.id, tx);
}

/** Runs after the commit. If the process dies first, the sweeper finds the READY order. */
export async function afterStatusChange(order: OrderRow): Promise<void> {
  await publish(orderChannel(order.id), { type: 'status', status: order.status });
  if (order.status === 'READY') await queueDispatch(order.id);
}
