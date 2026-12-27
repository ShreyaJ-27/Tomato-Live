import { randomUUID } from 'node:crypto';
import { config } from '../../shared/config.js';
import { type Db, pool, transaction } from '../../shared/db.js';
import { conflict, forbidden, notFound } from '../../shared/errors.js';
import { orderChannel, publish, recordEvent } from '../../shared/events.js';
import { distanceKm, type Point } from '../../shared/geo.js';
import { nearbyRiders } from '../location/store.js';
import { afterStatusChange, applyStatus, lockOrder, type OrderRow } from '../order/orders.js';
import { queueDispatch, queueOfferTimeout } from './queue.js';
import { closeOpenOffer, reservedToActive, reserveFirstFree } from './slots.js';
import { measureSurge } from './surge.js';

interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'EXPIRED' | 'REVOKED';
  round: number;
  distance_m: number;
  batched: boolean;
  expires_at: Date;
}

// ---------------------------------------------------------------- offering

/**
 * Offers one READY order to the best rider with a free slot.
 * Safe to run twice, or in parallel, for the same order: the row lock makes the second
 * run wait, and it then sees the open offer and stops.
 */
export async function dispatchOrder(orderId: string): Promise<'offered' | 'no_rider' | 'nothing_to_do'> {
  // Redis is read before the transaction, so no lock is held while waiting on the network.
  const [place, sameRestaurant] = await Promise.all([restaurantOf(orderId), ridersAtSameRestaurant(orderId)]);
  if (!place) return 'nothing_to_do';
  const { riders, batchKm } = await findCandidates(place);
  const batchRiders = new Set(sameRestaurant.filter((r) => r.dropGapKm <= batchKm).map((r) => r.riderId));

  const outcome = await transaction(async (tx) => {
    // Sent together, run in this order: the two reads start only once the lock is ours.
    const [order, open, asked] = await Promise.all([
      lockOrder(tx, orderId),
      tx.query("SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING'", [orderId]),
      tx.query<{ rider_id: string }>(
        `SELECT f.rider_id FROM offers f JOIN orders o ON o.id = f.order_id
          WHERE f.order_id = $1 AND f.round = o.dispatch_round`,
        [orderId],
      ),
    ]);
    if (order.status !== 'READY' || order.rider_id || open.rowCount) return 'nothing_to_do' as const;

    const askedIds = new Set(asked.rows.map((row) => row.rider_id));
    const candidates = riders.filter((rider) => !askedIds.has(rider.id));
    // Stable sort: riders already going to this restaurant first, then nearest first.
    candidates.sort((a, b) => Number(batchRiders.has(b.id)) - Number(batchRiders.has(a.id)));

    const riderId = await reserveFirstFree(tx, candidates.map((rider) => rider.id));
    if (!riderId) {
      // Everyone free has been asked. Start a new round so they can be asked again.
      if (askedIds.size > 0) {
        await tx.query('UPDATE orders SET dispatch_round = dispatch_round + 1 WHERE id = $1', [orderId]);
      }
      return 'no_rider' as const;
    }

    const distance = riders.find((rider) => rider.id === riderId)!.distanceKm;
    const id = randomUUID();
    await Promise.all([
      tx.query(
        `INSERT INTO offers (id, order_id, rider_id, round, distance_m, batched, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp() + $7 * interval '1 second')`,
        [id, orderId, riderId, order.dispatch_round, Math.round(distance * 1000),
          batchRiders.has(riderId), config.OFFER_TTL_SECONDS],
      ),
      recordEvent(tx, orderId, 'OFFERED', riderId, { batched: batchRiders.has(riderId) }),
    ]);
    return { offerId: id };
  });

  if (typeof outcome === 'string') return outcome;
  await queueOfferTimeout(outcome.offerId);
  return 'offered';
}

async function restaurantOf(orderId: string): Promise<Point | undefined> {
  const { rows } = await pool.query<Point>(
    `SELECT r.lat, r.lng FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
      WHERE o.id = $1 AND o.status = 'READY' AND o.rider_id IS NULL`,
    [orderId],
  );
  return rows[0];
}

/** Normal radius first. When demand beats supply, look further out and batch more freely. */
async function findCandidates(place: Point) {
  const radius = config.DISPATCH_RADIUS_KM;
  const surge = await measureSurge(place, radius);
  if (surge.active) return { riders: await nearbyRiders(place, radius * 2), batchKm: 4 };
  return { riders: await nearbyRiders(place, radius), batchKm: 2 };
}

/** Riders on the way to the same restaurant, and how far apart the two drops are. */
async function ridersAtSameRestaurant(orderId: string): Promise<{ riderId: string; dropGapKm: number }[]> {
  const { rows } = await pool.query<{ rider_id: string; mine: Point; theirs: Point }>(
    `SELECT other.rider_id,
            json_build_object('lat', mine.drop_lat, 'lng', mine.drop_lng) AS mine,
            json_build_object('lat', other.drop_lat, 'lng', other.drop_lng) AS theirs
       FROM orders mine
       JOIN orders other ON other.restaurant_id = mine.restaurant_id
                        AND other.status = 'READY' AND other.rider_id IS NOT NULL
      WHERE mine.id = $1`,
    [orderId],
  );
  return rows.map((row) => ({ riderId: row.rider_id, dropGapKm: distanceKm(row.mine, row.theirs) }));
}

// ---------------------------------------------------------------- answering

/** Orders waiting for this rider's answer. */
export async function openOffers(riderId: string) {
  const { rows } = await pool.query<OfferRow & { restaurant: Point; drop: Point }>(
    `SELECT f.*,
            json_build_object('lat', r.lat, 'lng', r.lng) AS restaurant,
            json_build_object('lat', o.drop_lat, 'lng', o.drop_lng) AS drop
       FROM offers f
       JOIN orders o ON o.id = f.order_id
       JOIN restaurants r ON r.id = o.restaurant_id
      WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > now()
      ORDER BY f.created_at`,
    [riderId],
  );
  return rows;
}

/** Locks the order and then the offer: the same sequence everywhere. */
async function lockOffer(tx: Db, riderId: string, offerId: string) {
  const found = await tx.query<OfferRow>('SELECT * FROM offers WHERE id = $1', [offerId]);
  if (!found.rows[0]) throw notFound('Offer');
  if (found.rows[0].rider_id !== riderId) throw forbidden('This offer is for another rider');

  const order = await lockOrder(tx, found.rows[0].order_id);
  // Read again now that we hold the lock, using the database clock at this exact moment.
  const { rows } = await tx.query<OfferRow & { expired: boolean }>(
    'SELECT *, expires_at <= clock_timestamp() AS expired FROM offers WHERE id = $1 FOR UPDATE',
    [offerId],
  );
  return { order, offer: rows[0]! };
}

const assertOpen = (offer: OfferRow & { expired: boolean }) => {
  if (offer.status !== 'PENDING' || offer.expired) {
    throw conflict('OFFER_EXPIRED', 'This offer is no longer open', {
      offer_status: offer.status === 'PENDING' ? 'EXPIRED' : offer.status,
    });
  }
};

/** A late accept always fails here, even if the timeout job has not run yet. */
export async function acceptOffer(riderId: string, offerId: string): Promise<OrderRow> {
  const { order, changed } = await transaction(async (tx) => {
    const { order, offer } = await lockOffer(tx, riderId, offerId);
    // A retry after a lost response gets the same answer as the first call.
    if (offer.status === 'ACCEPTED') return { order, changed: false };
    assertOpen(offer);

    const [, assigned] = await Promise.all([
      reservedToActive(tx, riderId),
      tx.query<OrderRow>(
        `UPDATE orders SET rider_id = $2, assigned_at = now()
          WHERE id = $1 AND status = 'READY' AND rider_id IS NULL RETURNING *`,
        [order.id, riderId],
      ),
      tx.query("UPDATE offers SET status = 'ACCEPTED', responded_at = now() WHERE id = $1", [offerId]),
      recordEvent(tx, order.id, 'RIDER_ASSIGNED', riderId),
    ]);
    // Throwing undoes all four writes.
    if (!assigned.rows[0]) throw conflict('ORDER_UNAVAILABLE', 'This order no longer needs a rider');
    return { order: assigned.rows[0], changed: true };
  });

  if (changed) await publish(orderChannel(order.id), { type: 'rider_assigned' });
  return order;
}

export async function declineOffer(riderId: string, offerId: string): Promise<void> {
  const orderId = await transaction(async (tx) => {
    const { order, offer } = await lockOffer(tx, riderId, offerId);
    if (offer.status === 'DECLINED') return null;
    assertOpen(offer);
    await closeOpenOffer(tx, order.id, 'DECLINED');
    await recordEvent(tx, order.id, 'OFFER_DECLINED', riderId);
    return order.id;
  });
  if (orderId) await queueDispatch(orderId);
}

// ---------------------------------------------------------------- timeouts

/** Closes one offer. Does nothing if it was answered, or if its time is not up yet. */
export async function expireOffer(offerId: string, reason: 'timeout' | 'rider_offline' = 'timeout'): Promise<void> {
  const orderId = await transaction(async (tx) => {
    const found = await tx.query<OfferRow>('SELECT * FROM offers WHERE id = $1', [offerId]);
    if (!found.rows[0]) return null;
    const { order, offer } = await lockOffer(tx, found.rows[0].rider_id, offerId);
    if (offer.status !== 'PENDING' || (reason === 'timeout' && !offer.expired)) return null;
    await closeOpenOffer(tx, order.id, 'EXPIRED');
    await recordEvent(tx, order.id, 'OFFER_EXPIRED', offer.rider_id, { reason });
    return order.id;
  });
  if (orderId) await dispatchOrder(orderId); // straight on to the next rider
}

export async function releaseOfflineRider(riderId: string): Promise<void> {
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM offers WHERE rider_id = $1 AND status = 'PENDING'",
    [riderId],
  );
  for (const offer of rows) await expireOffer(offer.id, 'rider_offline');
}

/** After too long without a rider, cancel and refund instead of leaving the customer waiting. */
export async function giveUp(orderId: string): Promise<void> {
  const cancelled = await transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (order.status !== 'READY' || order.rider_id) return null;
    return applyStatus(tx, order, 'CANCELLED', null, { reason: 'no_rider_found' });
  });
  if (cancelled) await afterStatusChange(cancelled);
}
