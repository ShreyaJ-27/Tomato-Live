import { distanceKm, type Point } from '../../shared/geo.js';
import type { OrderStatus } from '../../shared/schemas.js';

export const ROAD_FACTOR = 1.3; // roads are longer than a straight line
export const DEFAULT_SPEED_KMH = 20;
export const MIN_SPEED_KMH = 10; // a rider at a red light should not make the ETA explode
export const MAX_SPEED_KMH = 40;
const FIND_RIDER_MINUTES = 5;
const COLLECT_MINUTES = 2;

export interface EtaInput {
  status: OrderStatus;
  acceptedAt: Date | null;
  prepMinutes: number;
  restaurant: Point;
  drop: Point;
  rider: (Point & { speed_kmh: number }) | null;
  now: Date;
}

const travelMinutes = (from: Point, to: Point, speedKmh: number) =>
  ((distanceKm(from, to) * ROAD_FACTOR) / speedKmh) * 60;

/** Minutes until delivery: the sum of the steps still to come. Null once cancelled. */
export function etaMinutes(input: EtaInput): number | null {
  const { status, restaurant, drop, rider } = input;
  const speed = rider?.speed_kmh ?? DEFAULT_SPEED_KMH;
  const toCustomer = travelMinutes(restaurant, drop, speed);

  switch (status) {
    case 'CANCELLED':
      return null;
    case 'DELIVERED':
      return 0;
    case 'PLACED':
      return input.prepMinutes + FIND_RIDER_MINUTES + COLLECT_MINUTES + toCustomer;
    case 'ACCEPTED': {
      const cooked = input.acceptedAt ? (input.now.getTime() - input.acceptedAt.getTime()) / 60_000 : 0;
      const cooking = Math.max(1, input.prepMinutes - cooked);
      return cooking + FIND_RIDER_MINUTES + COLLECT_MINUTES + toCustomer;
    }
    case 'READY': {
      const toRestaurant = rider ? travelMinutes(rider, restaurant, speed) : FIND_RIDER_MINUTES;
      return toRestaurant + COLLECT_MINUTES + toCustomer;
    }
    case 'PICKED_UP':
      // With no position left in Redis, assume the whole trip is still ahead.
      return rider ? travelMinutes(rider, drop, speed) : toCustomer;
  }
}
