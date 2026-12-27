import { Queue } from 'bullmq';
import { config } from '../../shared/config.js';

export const QUEUE_NAME = 'dispatch';
export const connection = { url: config.REDIS_URL };

export type DispatchJob =
  | { kind: 'dispatch'; orderId: string }
  | { kind: 'offer-timeout'; offerId: string }
  | { kind: 'rider-offline'; riderId: string };

export const dispatchQueue = new Queue<DispatchJob>(QUEUE_NAME, {
  connection,
  defaultJobOptions: { removeOnComplete: true, removeOnFail: true },
});
dispatchQueue.on('error', (error) => console.error('Dispatch queue:', error.message));

/**
 * Losing a job is safe, because the sweeper in worker.ts finds the work again in Postgres.
 * So a Redis problem is logged here and never fails the restaurant's request.
 */
async function add(job: DispatchJob, options: { jobId?: string; delay?: number } = {}): Promise<void> {
  try {
    await dispatchQueue.add(job.kind, job, options);
  } catch (error) {
    console.error(`Could not queue ${job.kind}:`, (error as Error).message);
  }
}

/** The job id drops repeats while the same order is already waiting in the queue. */
export const queueDispatch = (orderId: string) =>
  add({ kind: 'dispatch', orderId }, { jobId: `dispatch-${orderId}` });

export const queueOfferTimeout = (offerId: string) =>
  add({ kind: 'offer-timeout', offerId }, { delay: config.OFFER_TTL_SECONDS * 1000 + 50 });

export const queueRiderOffline = (riderId: string) => add({ kind: 'rider-offline', riderId });
