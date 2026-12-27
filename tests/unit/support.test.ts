import { describe, expect, it } from 'vitest';
import { isGrounded, templateAnswer } from '../../src/services/support/answer.js';
import { classifyDelay, type DelayFacts } from '../../src/services/support/delay.js';
import type { Facts } from '../../src/services/support/facts.js';

const now = new Date('2026-12-27T12:00:00Z');
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

const onTime: DelayFacts = {
  status: 'PICKED_UP', createdAt: ago(20), promisedAt: ago(-10), acceptedAt: ago(20), readyAt: ago(8),
  assignedAt: ago(7), deliveredAt: null, prepMinutes: 15, unansweredOffers: 0, riderOnline: true, etaAt: ago(-5),
};
const reason = (change: Partial<DelayFacts>) => classifyDelay({ ...onTime, ...change }, now).reason;

describe('delay reasons', () => {
  it.each([
    ['ON_TIME', {}],
    ['PAYMENT_PENDING', { status: 'PLACED', acceptedAt: null, readyAt: null, assignedAt: null }],
    ['RESTAURANT_SLOW', { status: 'ACCEPTED', acceptedAt: ago(30), readyAt: null, assignedAt: null }],
    ['NO_RIDER_AVAILABLE', { status: 'READY', readyAt: ago(5), assignedAt: null }],
    ['OFFERS_TIMED_OUT', { status: 'READY', readyAt: ago(1), assignedAt: null, unansweredOffers: 2 }],
    ['RIDER_OFFLINE', { riderOnline: false }],
    ['RIDER_SLOW', { promisedAt: ago(5) }],
    ['RESTAURANT_SLOW', { promisedAt: ago(5), acceptedAt: ago(60) }],
    ['CANCELLED', { status: 'CANCELLED' }],
  ] as [string, Partial<DelayFacts>][])('%s', (expected, change) => expect(reason(change)).toBe(expected));

  it('counts how late it is', () => {
    expect(classifyDelay({ ...onTime, promisedAt: ago(5) }, now).minutes_late).toBe(10);
  });
});

describe('grounding check', () => {
  const facts = {
    order_id: 'x', status: 'READY', total: 200, refund_due: false, rider_assigned: true, rider_online: true,
    eta_minutes: 12, timeline: [], delay: { reason: 'ON_TIME', explanation: '', minutes_late: 0 },
  } as unknown as Facts;
  const reply = (answer: string, change = {}) =>
    isGrounded({ answer, status: 'READY', eta_minutes: 12, ...change }, facts);

  it('passes an honest answer', () => expect(reply('Your food is ready and will be delivered in 12 minutes.')).toBe(true));
  it('blocks an invented status', () => expect(reply('It is on its way.', { status: 'PICKED_UP' })).toBe(false));
  it('blocks an invented number', () => expect(reply('It arrives in 5 minutes.')).toBe(false));
  it('blocks a false claim', () => {
    expect(reply('Your order has been delivered.')).toBe(false);
    expect(reply('It was cancelled.')).toBe(false);
  });
  it('the template states the real status and ETA', () => {
    expect(templateAnswer(facts)).toContain('READY');
    expect(templateAnswer(facts)).toContain('12 minutes');
  });
});
