import { pool } from '../../shared/db.js';
import { notFound } from '../../shared/errors.js';
import type { Point } from '../../shared/geo.js';
import { getPosition, type RiderPosition } from '../location/store.js';
import type { OrderRow } from '../order/orders.js';
import { etaMinutes } from './eta.js';

export interface TrackedOrder extends OrderRow {
  restaurant: Point;
  prep_minutes: number;
}

export async function loadTrackedOrder(orderId: string): Promise<TrackedOrder> {
  const { rows } = await pool.query<TrackedOrder>(
    `SELECT o.*, r.prep_minutes, json_build_object('lat', r.lat, 'lng', r.lng) AS restaurant
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.id = $1`,
    [orderId],
  );
  if (!rows[0]) throw notFound('Order');
  return rows[0];
}

export const riderPositionOf = (order: OrderRow): Promise<RiderPosition | null> =>
  order.rider_id ? getPosition(order.rider_id) : Promise.resolve(null);

/** What a customer sees. The live stream and the support bot both use this one function. */
export function trackingView(order: TrackedOrder, rider: RiderPosition | null, now = new Date()) {
  const minutes = etaMinutes({
    status: order.status,
    acceptedAt: order.accepted_at,
    prepMinutes: order.prep_minutes,
    restaurant: order.restaurant,
    drop: { lat: order.drop_lat, lng: order.drop_lng },
    rider,
    now,
  });
  const seconds = minutes === null ? null : Math.round(minutes * 60);
  return {
    order_id: order.id,
    status: order.status,
    rider: order.rider_id
      ? {
          id: order.rider_id,
          lat: rider?.lat ?? null,
          lng: rider?.lng ?? null,
          online: rider?.online ?? false,
          last_seen: rider?.last_seen.toISOString() ?? null,
        }
      : null,
    eta_seconds: seconds,
    eta_minutes: seconds === null ? null : Math.ceil(seconds / 60),
    eta_at: seconds === null ? null : new Date(now.getTime() + seconds * 1000).toISOString(),
    at: now.toISOString(),
  };
}
