import type { OrderStatus } from '../../shared/schemas.js';
import type { Facts } from './facts.js';

export const STATUS_TEXT: Record<OrderStatus, string> = {
  PLACED: 'placed and waiting for payment',
  ACCEPTED: 'accepted, and the restaurant is preparing it',
  READY: 'ready at the restaurant',
  PICKED_UP: 'picked up and on its way to you',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
};

const minutes = (n: number) => `${n} minute${n === 1 ? '' : 's'}`;

/** An answer made only from facts. Used when there is no model, or its answer fails the check. */
export function templateAnswer(facts: Facts): string {
  const parts = [`Your order is ${STATUS_TEXT[facts.status]} (status: ${facts.status}).`];
  if (facts.status === 'READY') {
    parts.push(facts.rider_assigned ? 'A rider is on the way to collect it.' : 'We are finding a rider.');
  }
  if (facts.status !== 'DELIVERED' && facts.eta_minutes !== null) {
    parts.push(`It should arrive in about ${minutes(facts.eta_minutes)}.`);
  }
  if (facts.delay.minutes_late > 0) parts.push(`It is ${minutes(facts.delay.minutes_late)} behind the promised time.`);
  if (facts.delay.reason !== 'CANCELLED') parts.push(facts.delay.explanation);
  if (facts.refund_due) parts.push('Your payment is due to be refunded.');
  return parts.join(' ');
}

/** Phrases that claim something has already happened, and the statuses where that is true. */
const CLAIMS: [RegExp, OrderStatus[]][] = [
  [/\b(is|was|been|already|successfully) delivered\b/i, ['DELIVERED']],
  [/\b(is|was|been|already) cancell?ed\b/i, ['CANCELLED']],
  [/\b(was|been|already|has) picked (it |your order )?up\b|\bout for delivery\b/i, ['PICKED_UP', 'DELIVERED']],
];

/**
 * The model's answer is only shown if it agrees with the database:
 * it must state the real status and ETA, use no number we did not give it,
 * and claim nothing that has not happened.
 */
export function isGrounded(
  reply: { answer: string; status: string; eta_minutes: number | null },
  facts: Facts,
): boolean {
  if (reply.status !== facts.status || reply.eta_minutes !== facts.eta_minutes) return false;
  if (reply.answer.trim().length === 0 || reply.answer.length > 1000) return false;

  const known = new Set((JSON.stringify(facts).match(/\d+(\.\d+)?/g) ?? []).map(Number));
  const used = (reply.answer.match(/\d+(\.\d+)?/g) ?? []).map(Number);
  if (used.some((number) => !known.has(number))) return false;

  return CLAIMS.every(([claim, trueWhen]) => !claim.test(reply.answer) || trueWhen.includes(facts.status));
}
