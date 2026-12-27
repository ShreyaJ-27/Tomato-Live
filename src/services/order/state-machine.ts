import type { Role } from '../../shared/auth.js';
import type { OrderStatus } from '../../shared/schemas.js';

/**
 * The whole order lifecycle in one table: current status -> next status -> who may do it.
 * If a pair is not listed here, it is illegal.
 */
export const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, Role[]>>> = {
  PLACED: {
    ACCEPTED: ['restaurant'], // and only once paid, see changeStatus()
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  ACCEPTED: {
    READY: ['restaurant'],
    CANCELLED: ['restaurant', 'admin'],
  },
  READY: {
    PICKED_UP: ['rider'],
    CANCELLED: ['admin'],
  },
  PICKED_UP: {
    DELIVERED: ['rider'],
  },
  DELIVERED: {},
  CANCELLED: {},
};

export type TransitionCheck = 'ok' | 'illegal' | 'wrong_role';

export function checkTransition(from: OrderStatus, to: OrderStatus, role: Role): TransitionCheck {
  const allowedRoles = TRANSITIONS[from][to];
  if (!allowedRoles) return 'illegal';
  return allowedRoles.includes(role) ? 'ok' : 'wrong_role';
}

export const nextStatuses = (from: OrderStatus): string[] => Object.keys(TRANSITIONS[from]);
