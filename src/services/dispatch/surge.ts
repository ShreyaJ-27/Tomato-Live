import { pool } from '../../shared/db.js';
import type { Point } from '../../shared/geo.js';
import { nearbyRiders } from '../location/store.js';

export interface Surge {
  waiting_orders: number;
  free_slots: number;
  ratio: number;
  active: boolean;
}

/** Surge means more READY orders waiting near this point than free rider slots near it. */
export async function measureSurge(centre: Point, radiusKm: number): Promise<Surge> {
  const riders = await nearbyRiders(centre, radiusKm);
  // A box in degrees is close enough for counting, and needs no map extension.
  const latRange = radiusKm / 111.32;
  const lngRange = latRange / Math.max(0.01, Math.cos((centre.lat * Math.PI) / 180));
  const { rows } = await pool.query<{ waiting: number; free: number }>(
    `SELECT
       (SELECT count(*)::int FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
         WHERE o.status = 'READY' AND o.rider_id IS NULL
           AND abs(r.lat - $2) <= $3 AND abs(r.lng - $4) <= $5) AS waiting,
       (SELECT coalesce(sum(capacity - active - reserved), 0)::int
          FROM riders WHERE id = ANY ($1::uuid[])) AS free`,
    [riders.map((r) => r.id), centre.lat, latRange, centre.lng, lngRange],
  );
  const { waiting, free } = rows[0]!;
  return {
    waiting_orders: waiting,
    free_slots: free,
    ratio: Math.round((waiting / Math.max(1, free)) * 100) / 100,
    active: waiting > 0 && waiting > free,
  };
}
