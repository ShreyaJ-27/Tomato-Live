import type { OrderStatus } from '../../shared/schemas.js';

export const DELAY_REASONS = {
  ON_TIME: 'The order is on time.',
  PAYMENT_PENDING: 'The payment has not gone through yet, so the restaurant has not started.',
  RESTAURANT_SLOW: 'The restaurant is taking longer than usual to prepare the food.',
  NO_RIDER_AVAILABLE: 'The food is ready, but no rider is free nearby yet.',
  OFFERS_TIMED_OUT: 'The food is ready, but the riders we asked have not accepted yet.',
  RIDER_OFFLINE: 'We have lost contact with the rider\'s phone.',
  RIDER_SLOW: 'The rider is taking longer than expected.',
  CANCELLED: 'The order was cancelled.',
} as const;
export type DelayReason = keyof typeof DELAY_REASONS;

export interface DelayFacts {
  status: OrderStatus;
  createdAt: Date;
  promisedAt: Date;
  acceptedAt: Date | null;
  readyAt: Date | null;
  assignedAt: Date | null;
  deliveredAt: Date | null;
  prepMinutes: number;
  unansweredOffers: number; // expired or declined
  riderOnline: boolean;
  etaAt: Date | null;
}

const PAYMENT_GRACE_MINUTES = 2;
const DISPATCH_GRACE_MINUTES = 2;

const minutesBetween = (from: Date | null, to: Date | null) =>
  from && to ? (to.getTime() - from.getTime()) / 60_000 : 0;

/**
 * Plain rules, not a model, so ops gets the same answer every time and tests can check it.
 * First: is a step stuck right now? Then, if the order is late, which finished step lost the time?
 */
export function classifyDelay(facts: DelayFacts, now = new Date()) {
  const arrival = facts.deliveredAt ?? facts.etaAt ?? now;
  const minutesLate = Math.max(0, Math.round(minutesBetween(facts.promisedAt, arrival)));
  const result = (reason: DelayReason) => ({
    reason,
    explanation: DELAY_REASONS[reason],
    minutes_late: reason === 'CANCELLED' ? 0 : minutesLate,
  });

  const cooking = minutesBetween(facts.acceptedAt, facts.readyAt ?? now);
  const waitingForRider = minutesBetween(facts.readyAt, facts.assignedAt ?? now);
  const cookingOverrun = cooking - facts.prepMinutes;
  const noRider: DelayReason = facts.unansweredOffers > 0 ? 'OFFERS_TIMED_OUT' : 'NO_RIDER_AVAILABLE';

  switch (facts.status) {
    case 'CANCELLED':
      return result('CANCELLED');
    case 'PLACED':
      return result(minutesBetween(facts.createdAt, now) > PAYMENT_GRACE_MINUTES ? 'PAYMENT_PENDING' : 'ON_TIME');
    case 'ACCEPTED':
      return result(cookingOverrun > 0 ? 'RESTAURANT_SLOW' : 'ON_TIME');
    case 'READY':
      if (!facts.assignedAt && (waitingForRider > DISPATCH_GRACE_MINUTES || facts.unansweredOffers > 0)) {
        return result(noRider);
      }
      break;
  }

  const riderHasOrder = facts.assignedAt !== null && facts.status !== 'DELIVERED';
  if (riderHasOrder && !facts.riderOnline) return result('RIDER_OFFLINE');
  if (minutesLate === 0) return result('ON_TIME');

  // Late: blame the step that went furthest over its allowance.
  const dispatchOverrun = waitingForRider - DISPATCH_GRACE_MINUTES;
  if (cookingOverrun > 0 && cookingOverrun >= dispatchOverrun) return result('RESTAURANT_SLOW');
  if (dispatchOverrun > 0) return result(noRider);
  return result('RIDER_SLOW');
}
