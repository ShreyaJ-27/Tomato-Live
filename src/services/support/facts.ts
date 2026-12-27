import { pool } from '../../shared/db.js';
import type { OrderRow } from '../order/orders.js';
import { loadTrackedOrder, riderPositionOf, trackingView } from '../tracking/view.js';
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

  const delay = classifyDelay({
    status: tracked.status,
    createdAt: tracked.created_at,
    promisedAt: tracked.promised_at,
    acceptedAt: tracked.accepted_at,
    readyAt: tracked.ready_at,
    assignedAt: tracked.assigned_at,
    deliveredAt: tracked.delivered_at,
    prepMinutes: tracked.prep_minutes,
    unansweredOffers: offers.rows[0]?.unanswered ?? 0,
    riderOnline: position?.online ?? false,
    etaAt: view.eta_at ? new Date(view.eta_at) : null,
  }, now);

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
