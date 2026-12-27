import { describe, expect, it } from 'vitest';
import type { OrderRow } from '../../src/modules/orders/repo.js';
import { findUngrounded, writeAnswer } from '../../src/modules/support/answer.js';
import { classifyDelay, type DelayFacts } from '../../src/modules/support/delay.js';
import { type OrderFacts, STATUS_MEANING } from '../../src/modules/support/tools.js';
import { CENTER, east } from '../helpers/city.js';

const NOW = Date.parse('2026-01-01T12:00:00Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000);

function delay(order: Partial<OrderRow>, facts: Partial<DelayFacts> = {}) {
  const drop = east(2_000);
  return classifyDelay(
    {
      order: {
        restaurant_lat: CENTER.lat, restaurant_lng: CENTER.lng, drop_lat: drop.lat, drop_lng: drop.lng, prep_minutes: 15,
        paid_at: null, accepted_at: null, ready_at: null, assigned_at: null, picked_up_at: null, delivered_at: null, cancelled_at: null,
        ...order,
      } as OrderRow,
      etaSeconds: 600, offersPassedOn: 0, riderOnline: true, batched: false, ...facts,
    },
    NOW,
  );
}

describe('delay classification', () => {
  const t = { placed_at: ago(60), paid_at: ago(59), accepted_at: ago(58) };

  it('blames nobody while the order is on schedule', () => {
    const r = delay({ ...t, promised_at: new Date(NOW + 20 * 60_000) });
    expect(r).toMatchObject({ is_late: false, reason: null });
  });

  it.each([
    ['KITCHEN_DELAY', { ...t }, {}],
    ['RESTAURANT_SLOW_TO_ACCEPT', { placed_at: ago(60), paid_at: ago(59) }, {}],
    ['AWAITING_PAYMENT', { placed_at: ago(60) }, {}],
    ['NO_RIDER_AVAILABLE', { ...t, ready_at: ago(43) }, {}],
    ['RIDERS_NOT_ACCEPTING', { ...t, ready_at: ago(43) }, { offersPassedOn: 4 }],
    ['RIDER_SLOW_TO_PICKUP', { ...t, ready_at: ago(43), assigned_at: ago(42) }, {}],
    ['RIDER_OFFLINE', { ...t, ready_at: ago(43), assigned_at: ago(42) }, { riderOnline: false }],
    ['SLOW_DELIVERY', { ...t, ready_at: ago(43), assigned_at: ago(42), picked_up_at: ago(38) }, {}],
    ['BATCHED_DELIVERY', { ...t, ready_at: ago(43), assigned_at: ago(42), picked_up_at: ago(38) }, { batched: true }],
  ] as const)('finds %s', (reason, order, facts) => {
    expect(delay({ ...order, promised_at: ago(5) }, facts)).toMatchObject({ is_late: true, late_by_minutes: 15, reason });
  });

  it('blames the longest overrun, not the latest one', () => {
    const r = delay({ placed_at: ago(70), paid_at: ago(69), accepted_at: ago(68), ready_at: ago(20), assigned_at: ago(17), promised_at: ago(5) });
    expect(r.reason).toBe('KITCHEN_DELAY');
  });
});

const facts = (over: Partial<OrderFacts> = {}): OrderFacts => {
  const status = over.status ?? 'READY';
  return {
    found: true, order_id: 'o1', status, status_meaning: STATUS_MEANING[status], payment_status: 'PAID', restaurant: 'Dosa Corner',
    total: 100, rider_assigned: false, rider_name: null, rider_online: null, eta_minutes: 14, promised_at: '', delivered_at: null,
    cancel_reason: null, is_late: false, late_by_minutes: 0, delay_reason: null, delay_reason_text: null, ...over,
  };
};

describe('grounding check on model answers', () => {
  it.each([
    ['Your order (status: READY) is cooked and should reach you in about 14 minutes.', {}],
    ['It has not been picked up yet (status: READY). We will let you know once it is delivered.', {}],
    ["It's on schedule, so it isn't late (status: READY).", {}],
    ['The rider has picked up your food (status: PICKED_UP), about 14 minutes to go.', { status: 'PICKED_UP' as const }],
    ['It is running 9 minutes late because riders nearby are busy (status: READY).', { is_late: true, late_by_minutes: 9 }],
  ])('accepts: %s', (answer, over) => {
    expect(findUngrounded(answer, facts(over))).toBeNull();
  });

  it.each([
    ['Your food is nearly there!', 'no status'],
    ['Good news (status: DELIVERED).', 'another status'],
    ['Status: READY, and also PICKED_UP.', 'a second status'],
    ['Your order (status: READY) was delivered a moment ago.', 'a contradicting claim'],
    ['Your order (status: READY) is out for delivery.', 'a contradicting claim'],
    ['Your order (status: READY) has been cancelled.', 'a contradicting claim'],
    ['Status: READY. It will be there in 5 minutes.', 'an invented time'],
    ['Status: READY. Sorry, it is running a bit late.', 'an invented delay'],
  ])('rejects: %s', (answer) => {
    expect(findUngrounded(answer, facts())).toBeTypeOf('string');
  });
});

describe('answers written from the data', () => {
  it('always pass their own grounding check', () => {
    for (const status of ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const) {
      for (const late of [false, true]) {
        const f = facts({
          status, is_late: late, late_by_minutes: late ? 7 : 0, eta_minutes: status === 'DELIVERED' || status === 'CANCELLED' ? null : 14,
          delay_reason_text: late ? 'the kitchen is taking longer than planned to prepare the food' : null,
        });
        const answer = writeAnswer('Why is it late?', f);
        expect(answer).toContain(status);
        expect(findUngrounded(answer, f), answer).toBeNull();
      }
    }
  });

  it('says so when it is not late, or not found', () => {
    expect(writeAnswer('why is it late?', facts())).toMatch(/not late/);
    expect(writeAnswer('where is it?', { found: false })).toMatch(/can't find/);
    expect(writeAnswer('where is it?', null)).toMatch(/can't find any orders/);
  });
});
