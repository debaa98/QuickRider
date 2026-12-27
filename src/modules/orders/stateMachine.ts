import type { Role } from '../../lib/auth.js';
import { type AppError, conflict, forbidden } from '../../lib/errors.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];
export const isTerminal = (s: Status) => s === 'DELIVERED' || s === 'CANCELLED';

const NEXT: Record<Status, readonly Status[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  // Food that has left the restaurant can only be delivered.
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

const WHO: Record<Status, readonly Role[]> = {
  PLACED: [],
  ACCEPTED: ['restaurant', 'admin'],
  READY: ['restaurant', 'admin'],
  PICKED_UP: ['rider', 'admin'],
  DELIVERED: ['rider', 'admin'],
  CANCELLED: ['customer', 'restaurant', 'admin'],
};

/** Customers may cancel until the food is cooked; after that the restaurant or an admin has to. */
const CUSTOMER_CAN_CANCEL: readonly Status[] = ['PLACED', 'ACCEPTED'];

export const nextStatuses = (from: Status) => NEXT[from];

/** Returns the reason a transition is refused, or undefined when it is legal. */
export function transitionError(from: Status, to: Status, role: Role): AppError | undefined {
  const illegal = !NEXT[from].includes(to);
  const illegalTransition = () =>
    conflict('ILLEGAL_TRANSITION', `An order cannot go from ${from} to ${to}`, { from, to, allowed: NEXT[from] });

  // The people running the order get told what is wrong with the order itself first.
  if (illegal && (role === 'restaurant' || role === 'admin')) return illegalTransition();
  if (!WHO[to].includes(role)) return forbidden(`A ${role} cannot set an order to ${to}`);
  if (illegal) return illegalTransition();
  if (to === 'CANCELLED' && role === 'customer' && !CUSTOMER_CAN_CANCEL.includes(from)) {
    return conflict('CANCELLATION_TOO_LATE', 'The food is already cooked, so this order can no longer be cancelled', {
      from,
      to,
    });
  }
  return undefined;
}
