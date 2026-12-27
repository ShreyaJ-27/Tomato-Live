import { Redis } from 'ioredis';
import { config } from './config.js';

/** Normal commands. Commands sent in the same tick share one network write, which saves CPU. */
export const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 3, enableAutoPipelining: true });

/** A Redis connection that subscribes cannot run other commands, so it needs its own. */
export const subscriber = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });

for (const connection of [redis, subscriber]) {
  connection.on('error', (error: Error) => console.error('Redis:', error.message));
}
