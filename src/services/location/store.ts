import { config } from '../../shared/config.js';
import { riderChannel } from '../../shared/events.js';
import { distanceKm, type Point } from '../../shared/geo.js';
import { redis } from '../../shared/redis.js';
import { DEFAULT_SPEED_KMH, MAX_SPEED_KMH, MIN_SPEED_KMH } from '../tracking/eta.js';

/**
 * Rider positions live only in Redis:
 *   riders:geo   GEO set    where each rider is, for "nearest" queries
 *   riders:seen  sorted set  when each rider last pinged, for "who went silent"
 *   rider:<id>   hash       last position, time and smoothed speed, for ETA
 * Each ping overwrites the last one, so memory grows with riders and not with pings.
 */
const GEO = 'riders:geo';
const SEEN = 'riders:seen';
const riderKey = (riderId: string) => `rider:${riderId}`;

const offlineBefore = () => Date.now() - config.RIDER_OFFLINE_SECONDS * 1000;

export interface RiderPosition extends Point {
  speed_kmh: number;
  last_seen: Date;
  online: boolean;
}

/** One read and one pipelined write: two round trips per ping, and none to Postgres. */
export async function savePing(riderId: string, point: Point): Promise<void> {
  const previous = await getPosition(riderId);
  const now = Date.now();
  const speed = previous ? smoothSpeed(previous, point, now) : DEFAULT_SPEED_KMH;

  const results = await redis
    .multi()
    .geoadd(GEO, point.lng, point.lat, riderId)
    .zadd(SEEN, now, riderId)
    .hset(riderKey(riderId), { lat: point.lat, lng: point.lng, seen: now, speed })
    .expire(riderKey(riderId), 86_400)
    .publish(riderChannel(riderId), JSON.stringify({ type: 'location' }))
    .exec();
  const failed = results?.find(([error]) => error);
  if (failed?.[0]) throw failed[0];
}

/** Mostly the old speed plus a bit of the new one, so one GPS jump cannot swing the ETA. */
function smoothSpeed(previous: RiderPosition, point: Point, now: number): number {
  const hours = (now - previous.last_seen.getTime()) / 3_600_000;
  if (hours < 1 / 3600) return previous.speed_kmh; // under a second apart: too noisy to use
  const measured = distanceKm(previous, point) / hours;
  if (measured < 3) return previous.speed_kmh; // standing still says nothing about riding speed
  const blended = previous.speed_kmh * 0.7 + Math.min(measured, MAX_SPEED_KMH) * 0.3;
  return Math.max(MIN_SPEED_KMH, blended);
}

export async function getPosition(riderId: string): Promise<RiderPosition | null> {
  const saved = await redis.hgetall(riderKey(riderId));
  if (!saved.seen) return null;
  const seen = Number(saved.seen);
  return {
    lat: Number(saved.lat),
    lng: Number(saved.lng),
    speed_kmh: Number(saved.speed),
    last_seen: new Date(seen),
    online: seen > offlineBefore(),
  };
}

/** Online riders within the radius, nearest first. */
export async function nearbyRiders(centre: Point, radiusKm: number, limit = 300) {
  const found = (await redis.geosearch(
    GEO, 'FROMLONLAT', centre.lng, centre.lat, 'BYRADIUS', radiusKm, 'km',
    'ASC', 'COUNT', limit, 'WITHDIST',
  )) as [string, string][];
  if (found.length === 0) return [];

  // Checked here as well as by the sweeper, so a silent rider is skipped at 60 s exactly.
  const seen = await redis.zmscore(SEEN, ...found.map(([id]) => id));
  return found
    .map(([id, km]) => ({ id, distanceKm: Number(km) }))
    .filter((_, index) => Number(seen[index] ?? 0) > offlineBefore());
}

/**
 * Removes riders who went silent and returns the ones this call removed.
 * With several instances sweeping, ZREM returns 1 to only one of them.
 */
export async function removeSilentRiders(): Promise<string[]> {
  const silent = await redis.zrangebyscore(SEEN, '-inf', offlineBefore(), 'LIMIT', 0, 500);
  const removed: string[] = [];
  for (const riderId of silent) {
    if ((await redis.zrem(SEEN, riderId)) !== 1) continue;
    await redis.zrem(GEO, riderId);
    removed.push(riderId);
  }
  return removed;
}
