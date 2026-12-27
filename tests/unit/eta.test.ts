import { describe, expect, it } from 'vitest';
import { type EtaInput, etaMinutes } from '../../src/services/tracking/eta.js';

const now = new Date('2026-12-27T12:00:00Z');
const base: EtaInput = {
  status: 'PLACED', acceptedAt: null, prepMinutes: 15, now, rider: null,
  restaurant: { lat: 12.97, lng: 77.59 }, drop: { lat: 12.99, lng: 77.59 },
};
const riderAt = (lat: number) => ({ lat, lng: 77.59, speed_kmh: 20 });

describe('ETA', () => {
  it('falls at every step of the order', () => {
    const steps = [
      etaMinutes(base),
      etaMinutes({ ...base, status: 'ACCEPTED', acceptedAt: new Date(now.getTime() - 5 * 60_000) }),
      etaMinutes({ ...base, status: 'READY', rider: riderAt(12.965) }),
      etaMinutes({ ...base, status: 'PICKED_UP', rider: riderAt(12.97) }),
      etaMinutes({ ...base, status: 'DELIVERED' }),
    ] as number[];
    expect(steps).toEqual([...steps].sort((a, b) => b - a));
    expect(steps.at(-1)).toBe(0);
  });

  it('falls as the rider gets closer', () => {
    const far = etaMinutes({ ...base, status: 'PICKED_UP', rider: riderAt(12.97) })!;
    const near = etaMinutes({ ...base, status: 'PICKED_UP', rider: riderAt(12.985) })!;
    expect(near).toBeLessThan(far);
  });

  it('is realistic: about 2.2 km at 20 km/h on roads takes 8 to 10 minutes', () => {
    const minutes = etaMinutes({ ...base, status: 'PICKED_UP', rider: riderAt(12.97) })!;
    expect(minutes).toBeGreaterThan(8);
    expect(minutes).toBeLessThan(10);
  });

  it('is null for a cancelled order', () => expect(etaMinutes({ ...base, status: 'CANCELLED' })).toBeNull());
});
