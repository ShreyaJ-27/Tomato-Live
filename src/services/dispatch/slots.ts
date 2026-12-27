import type { Db } from '../../shared/db.js';

/**
 * Rider slots. Every function here must run in a transaction that already holds the
 * order's row lock. Locks are always taken order first, rider last, and only one rider
 * is locked per transaction, so two transactions can never wait on each other in a circle.
 */

/**
 * Takes one slot from the first rider in the list who has room. Returns that rider's id.
 * NO KEY UPDATE is the lock a normal UPDATE takes. A plain FOR UPDATE is stronger and also
 * blocks foreign key checks on the rider, which caused a deadlock with acceptOffer.
 */
export async function reserveFirstFree(tx: Db, riderIds: string[]): Promise<string | null> {
  const { rows } = await tx.query<{ id: string }>(
    `UPDATE riders SET reserved = reserved + 1
      WHERE id = (
        SELECT id FROM riders
         WHERE id = ANY ($1::uuid[]) AND active + reserved < capacity
         ORDER BY array_position($1::uuid[], id)
         LIMIT 1
         FOR NO KEY UPDATE
      )
      RETURNING id`,
    [riderIds],
  );
  return rows[0]?.id ?? null;
}

/** Closes the order's open offer, if there is one, and gives the slot back. */
export async function closeOpenOffer(
  tx: Db, orderId: string, status: 'DECLINED' | 'EXPIRED' | 'REVOKED',
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `WITH closed AS (
       UPDATE offers SET status = $2, responded_at = now()
        WHERE order_id = $1 AND status = 'PENDING' RETURNING rider_id
     )
     UPDATE riders SET reserved = reserved - 1 FROM closed WHERE riders.id = closed.rider_id`,
    [orderId, status],
  );
  return rowCount === 1;
}

export async function reservedToActive(tx: Db, riderId: string): Promise<void> {
  await tx.query('UPDATE riders SET reserved = reserved - 1, active = active + 1 WHERE id = $1', [riderId]);
}

export async function releaseActiveSlot(tx: Db, riderId: string): Promise<void> {
  await tx.query('UPDATE riders SET active = active - 1 WHERE id = $1', [riderId]);
}
