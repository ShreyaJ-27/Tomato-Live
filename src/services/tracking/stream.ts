import type { ServerResponse } from 'node:http';
import { orderChannel, riderChannel, subscribe } from '../../shared/events.js';
import { getPosition } from '../location/store.js';
import { loadTrackedOrder, riderPositionOf, type TrackedOrder, trackingView } from './view.js';

const HEARTBEAT_MS = 15_000;
const openStreams = new Set<ServerResponse>();

/** Lets a shutdown finish at once instead of waiting for every viewer to leave. */
export function closeAllStreams(): void {
  for (const stream of openStreams) stream.end();
}

/**
 * Sends one order's live updates as Server-Sent Events.
 * It listens to two Redis channels: the order's (status, rider assigned) and, once there
 * is a rider, the rider's (position). A ping is published once, whoever is watching.
 */
export async function streamOrder(orderId: string, response: ServerResponse): Promise<void> {
  const cleanups: (() => void)[] = [];
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    openStreams.delete(response);
    for (const cleanup of cleanups) cleanup();
    response.end();
  };
  response.on('close', close);
  openStreams.add(response);

  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // tells Nginx-style proxies to pass events on at once
  });

  let eventId = 0;
  const send = (type: string, view: ReturnType<typeof trackingView>) => {
    if (closed) return;
    eventId += 1;
    response.write(`id: ${eventId}\ndata: ${JSON.stringify({ type, ...view })}\n\n`);
  };

  let order: TrackedOrder;
  let watchedRider: string | null = null;

  const watchRider = async (riderId: string) => {
    watchedRider = riderId;
    const stop = await subscribe(riderChannel(riderId), (message) => {
      enqueue(async () => {
        const type = message.type === 'offline' ? 'rider_offline' : 'location';
        send(type, trackingView(order, await getPosition(riderId)));
      });
    });
    if (closed) stop();
    else cleanups.push(stop);
  };

  /** Reloads from Postgres, so the stream shows the committed state and not the message. */
  const refresh = async (type: string) => {
    order = await loadTrackedOrder(orderId);
    if (order.rider_id && order.rider_id !== watchedRider) await watchRider(order.rider_id);
    send(type, trackingView(order, await riderPositionOf(order)));
    if (order.status === 'DELIVERED' || order.status === 'CANCELLED') close();
  };

  // One at a time, so events leave in the order they happened.
  let queue = Promise.resolve();
  const enqueue = (work: () => Promise<void>) => {
    queue = queue.then(async () => {
      if (!closed) await work();
    }).catch((error: Error) => {
      console.error('Tracking stream failed:', error.message);
      close(); // the client reconnects and gets a fresh snapshot
    });
  };

  // Subscribe first and send the snapshot second. A change in between is then sent, not lost.
  enqueue(async () => {
    const stop = await subscribe(orderChannel(orderId), (message) => {
      enqueue(() => refresh(String(message.type)));
    });
    if (closed) return stop();
    cleanups.push(stop);
    await refresh('snapshot');
  });

  const heartbeat = setInterval(() => {
    if (!closed) response.write(': heartbeat\n\n');
  }, HEARTBEAT_MS);
  cleanups.push(() => clearInterval(heartbeat));
}
