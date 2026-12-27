import { pool } from '../../shared/db.js';
import type { OrderRow } from '../order/orders.js';
import { getPosition, type RiderPosition } from '../location/store.js';
import { loadTrackedOrder, riderPositionOf, type TrackedOrder, trackingView } from '../tracking/view.js';
import { classifyDelay } from './delay.js';

/** Everything support may say about an order, read from the live data. */
export async function loadFacts(order: OrderRow, now = new Date()) {
  const tracked = await loadTrackedOrder(order.id);
  const position = await riderPositionOf(tracked);
  const view = trackingView(tracked, position, now);
  const [events, offers] = await Promise.all([
    pool.query<{ type: string; at: Date }>(
      'SELECT type, created_at AS at FROM order_events WHERE order_id = $1 ORDER BY id LIMIT 50',
      [order.id],
    ),
    pool.query<{ unanswered: number }>(
      `SELECT count(*)::int AS unanswered FROM offers
        WHERE order_id = $1 AND status IN ('EXPIRED', 'DECLINED')`,
      [order.id],
    ),
  ]);

  const delay = delayOf(tracked, offers.rows[0]?.unanswered ?? 0, position, view, now);

  return {
    order_id: tracked.id,
    status: tracked.status,
    total: tracked.total,
    refund_due: tracked.refund_due,
    rider_assigned: tracked.rider_id !== null,
    rider_online: position?.online ?? false,
    eta_minutes: view.eta_minutes,
    timeline: events.rows.map((event) => ({ event: event.type, at: event.at.toISOString() })),
    delay,
  };
}
export type Facts = Awaited<ReturnType<typeof loadFacts>>;

/**
 * Delay reasons for many orders at once, for ops. One query for all of them, then Redis
 * only for riders who are still carrying something.
 */
export async function classifyRecentOrders(limit: number, now = new Date()) {
  const { rows } = await pool.query<TrackedOrder & { unanswered: number }>(
    `SELECT o.*, r.prep_minutes, json_build_object('lat', r.lat, 'lng', r.lng) AS restaurant,
            (SELECT count(*)::int FROM offers f
              WHERE f.order_id = o.id AND f.status IN ('EXPIRED', 'DECLINED')) AS unanswered
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
      WHERE o.created_at > now() - interval '24 hours'
      ORDER BY o.created_at DESC LIMIT $1`,
    [limit],
  );
  const carrying = rows.filter((o) => o.rider_id && (o.status === 'READY' || o.status === 'PICKED_UP'));
  const riderIds = [...new Set(carrying.map((o) => o.rider_id!))];
  const found = await Promise.all(riderIds.map((id) => getPosition(id)));
  const positions = new Map(riderIds.map((id, i) => [id, found[i] ?? null]));

  return rows.map((order) => {
    const position = positions.get(order.rider_id ?? '') ?? null;
    const view = trackingView(order, position, now);
    return { order_id: order.id, status: order.status, ...delayOf(order, order.unanswered, position, view, now) };
  });
}

function delayOf(
  order: TrackedOrder, unansweredOffers: number, position: RiderPosition | null,
  view: ReturnType<typeof trackingView>, now: Date,
) {
  return classifyDelay({
    status: order.status,
    createdAt: order.created_at,
    promisedAt: order.promised_at,
    acceptedAt: order.accepted_at,
    readyAt: order.ready_at,
    assignedAt: order.assigned_at,
    deliveredAt: order.delivered_at,
    prepMinutes: order.prep_minutes,
    unansweredOffers,
    riderOnline: position?.online ?? false,
    etaAt: view.eta_at ? new Date(view.eta_at) : null,
  }, now);
}

/** The tools the model may call. None takes an order id: the server has already fixed it. */
export const TOOLS = {
  get_order_status: {
    description: 'Current status, ETA in minutes, and whether a rider is assigned and online.',
    run: ({ order_id, status, total, refund_due, rider_assigned, rider_online, eta_minutes }: Facts) =>
      ({ order_id, status, total, refund_due, rider_assigned, rider_online, eta_minutes }),
  },
  get_delay_reason: {
    description: 'Whether the order is late, by how many minutes, and why.',
    run: (facts: Facts) => facts.delay,
  },
  get_order_timeline: {
    description: 'What has happened to the order so far, with times.',
    run: (facts: Facts) => facts.timeline,
  },
} as const;
export type ToolName = keyof typeof TOOLS;
