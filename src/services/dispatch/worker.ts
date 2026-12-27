import { type Job, Worker } from 'bullmq';
import { config } from '../../shared/config.js';
import { pool } from '../../shared/db.js';
import { every } from '../../shared/every.js';
import { dispatchOrder, expireOffer, giveUp, releaseOfflineRider } from './dispatch.js';
import { connection, type DispatchJob, QUEUE_NAME, queueDispatch } from './queue.js';

async function handle(job: Job<DispatchJob>): Promise<void> {
  const data = job.data;
  if (data.kind === 'dispatch') await dispatchOrder(data.orderId);
  if (data.kind === 'offer-timeout') await expireOffer(data.offerId);
  if (data.kind === 'rider-offline') await releaseOfflineRider(data.riderId);
}

/**
 * The queue makes dispatch fast. This sweep makes it reliable: every 2 seconds it asks
 * Postgres which orders still need a rider. That covers lost jobs, a wiped Redis, and
 * orders that found every rider busy.
 */
export async function sweepWaitingOrders(): Promise<void> {
  const overdue = await pool.query<{ id: string }>(
    `SELECT id FROM offers
      WHERE status = 'PENDING' AND expires_at < clock_timestamp() - interval '1 second' LIMIT 200`,
  );
  for (const offer of overdue.rows) await expireOffer(offer.id);

  const waiting = await pool.query<{ id: string; too_long: boolean }>(
    `SELECT o.id, o.ready_at < now() - $1 * interval '1 minute' AS too_long
       FROM orders o
      WHERE o.status = 'READY' AND o.rider_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
        -- After a minute without a rider, look every 10 s and not every 2 s. The hash spreads
        -- those orders out, so a pile of old ones never slows down the new ones.
        AND (o.ready_at > now() - interval '1 minute'
             OR mod(floor(extract(epoch FROM now()) / 2)::int + hashtext(o.id::text), 5) = 0
             OR o.ready_at < now() - $1 * interval '1 minute')
      ORDER BY o.ready_at LIMIT 200`,
    [config.DISPATCH_GIVE_UP_MINUTES],
  );
  for (const order of waiting.rows) {
    if (order.too_long) await giveUp(order.id);
    else await queueDispatch(order.id);
  }
}

/** Starts the async worker. It shares no code path with the HTTP request that caused the job. */
export function startDispatchWorker(): () => Promise<void> {
  const worker = new Worker<DispatchJob>(QUEUE_NAME, handle, { connection, concurrency: 5 });
  worker.on('failed', (job, error) => console.error(`Job ${job?.name} failed:`, error.message));
  worker.on('error', (error) => console.error('Dispatch worker:', error.message));
  const stopSweep = every(2000, 'dispatch sweep', sweepWaitingOrders);

  return async () => {
    stopSweep();
    await worker.close();
  };
}
