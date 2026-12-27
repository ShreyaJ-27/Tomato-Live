import { publish, riderChannel } from '../../shared/events.js';
import { every } from '../../shared/every.js';
import { queueRiderOffline } from '../dispatch/queue.js';
import { removeSilentRiders } from './store.js';

/** Every 5 seconds: mark silent riders offline and free any offer they were holding. */
export function startOfflineSweeper(): () => void {
  return every(5000, 'offline sweeper', async () => {
    for (const riderId of await removeSilentRiders()) {
      await publish(riderChannel(riderId), { type: 'offline' });
      await queueRiderOffline(riderId);
    }
  });
}
