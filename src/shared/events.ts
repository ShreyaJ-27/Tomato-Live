import type { Db } from './db.js';
import { redis, subscriber } from './redis.js';

/**
 * Two kinds of event:
 *  - recordEvent: permanent history in Postgres, written inside the transaction
 *  - publish:     a live nudge over Redis pub/sub, sent after the commit
 */
export async function recordEvent(
  tx: Db,
  orderId: string,
  type: string,
  actorId: string | null = null,
  data: Record<string, unknown> = {},
): Promise<void> {
  await tx.query(
    'INSERT INTO order_events (order_id, type, actor_id, data) VALUES ($1, $2, $3, $4)',
    [orderId, type, actorId, JSON.stringify(data)],
  );
}

export const orderChannel = (orderId: string) => `order:${orderId}`;
export const riderChannel = (riderId: string) => `rider:${riderId}`;

/** A lost live message must never fail the request: the change is already committed. */
export async function publish(channel: string, message: Record<string, unknown>): Promise<void> {
  try {
    await redis.publish(channel, JSON.stringify(message));
  } catch (error) {
    console.error(`Could not publish to ${channel}:`, (error as Error).message);
  }
}

type Listener = (message: Record<string, unknown>) => void;
const listeners = new Map<string, Set<Listener>>();

subscriber.on('message', (channel: string, raw: string) => {
  const message = JSON.parse(raw) as Record<string, unknown>;
  for (const listener of listeners.get(channel) ?? []) listener(message);
});

/** Many viewers share one Redis subscription per channel. Returns the unsubscribe function. */
export async function subscribe(channel: string, listener: Listener): Promise<() => void> {
  const existing = listeners.get(channel);
  if (existing) {
    existing.add(listener);
  } else {
    listeners.set(channel, new Set([listener]));
  }
  // Awaited even when another viewer subscribed first, because that call may still be in flight.
  await subscriber.subscribe(channel);

  return () => {
    const set = listeners.get(channel);
    set?.delete(listener);
    if (set?.size === 0) {
      listeners.delete(channel);
      void subscriber.unsubscribe(channel).catch(() => undefined);
    }
  };
}
