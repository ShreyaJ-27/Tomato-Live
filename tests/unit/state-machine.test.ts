import { describe, expect, it } from 'vitest';
import { ROLES } from '../../src/shared/auth.js';
import { ORDER_STATUSES } from '../../src/shared/schemas.js';
import { checkTransition } from '../../src/services/order/state-machine.js';

// Written out by hand on purpose: this list is the specification, not a copy of the code.
const ALLOWED = [
  'PLACED>ACCEPTED:restaurant',
  'PLACED>CANCELLED:customer', 'PLACED>CANCELLED:restaurant', 'PLACED>CANCELLED:admin',
  'ACCEPTED>READY:restaurant',
  'ACCEPTED>CANCELLED:restaurant', 'ACCEPTED>CANCELLED:admin',
  'READY>PICKED_UP:rider', 'READY>CANCELLED:admin',
  'PICKED_UP>DELIVERED:rider',
];

describe('order state machine', () => {
  it('allows exactly the listed moves out of all 144 combinations', () => {
    const ok = [];
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        for (const role of ROLES) {
          if (checkTransition(from, to, role) === 'ok') ok.push(`${from}>${to}:${role}`);
        }
      }
    }
    expect(ok.sort()).toEqual([...ALLOWED].sort());
  });

  it('tells an illegal move apart from the wrong role', () => {
    expect(checkTransition('PLACED', 'DELIVERED', 'admin')).toBe('illegal');
    expect(checkTransition('ACCEPTED', 'READY', 'customer')).toBe('wrong_role');
  });
});
