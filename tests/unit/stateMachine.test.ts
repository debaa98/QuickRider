import { describe, expect, it } from 'vitest';
import type { Role } from '../../src/lib/auth.js';
import { STATUSES, type Status, transitionError } from '../../src/modules/orders/stateMachine.js';

const LEGAL: [Status, Status, Role[]][] = [
  ['PLACED', 'ACCEPTED', ['restaurant', 'admin']],
  ['ACCEPTED', 'READY', ['restaurant', 'admin']],
  ['READY', 'PICKED_UP', ['rider', 'admin']],
  ['PICKED_UP', 'DELIVERED', ['rider', 'admin']],
  ['PLACED', 'CANCELLED', ['customer', 'restaurant', 'admin']],
  ['ACCEPTED', 'CANCELLED', ['customer', 'restaurant', 'admin']],
  ['READY', 'CANCELLED', ['restaurant', 'admin']],
];

describe('order state machine', () => {
  it('allows exactly the documented transitions, for exactly the documented roles', () => {
    const allowed: string[] = [];
    for (const from of STATUSES) {
      for (const to of STATUSES) {
        for (const role of ['customer', 'restaurant', 'rider', 'admin'] as const) {
          if (!transitionError(from, to, role)) allowed.push(`${from}>${to}:${role}`);
        }
      }
    }
    expect(allowed.sort()).toEqual(LEGAL.flatMap(([f, t, roles]) => roles.map((r) => `${f}>${t}:${r}`)).sort());
  });

  it('answers 409 for a wrong step and 403 for a wrong role', () => {
    expect(transitionError('PLACED', 'DELIVERED', 'restaurant')).toMatchObject({ statusCode: 409, code: 'ILLEGAL_TRANSITION' });
    expect(transitionError('READY', 'PICKED_UP', 'restaurant')).toMatchObject({ statusCode: 403 });
    expect(transitionError('PLACED', 'READY', 'customer')).toMatchObject({ statusCode: 403 });
    expect(transitionError('READY', 'CANCELLED', 'customer')).toMatchObject({ statusCode: 409, code: 'CANCELLATION_TOO_LATE' });
  });
});
