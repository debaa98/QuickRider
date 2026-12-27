import { describe, expect, it } from 'vitest';
import { offset } from '../../src/lib/geo.js';
import { fitsRoute, rank } from '../../src/modules/dispatch/ranking.js';
import { Signal } from '../../src/modules/riders/locationStore.js';
import { etaSeconds, type EtaInput, planRoute, type Stop, travelSeconds } from '../../src/modules/tracking/eta.js';
import { CENTER, east, west } from '../helpers/city.js';

const order = (id: string, pickup = CENTER, drop = east(2_000)): Stop[] => [
  { orderId: id, kind: 'pickup', point: pickup },
  { orderId: id, kind: 'drop', point: drop },
];

describe('route planning', () => {
  it('collects before it drops, and visits stops along the way in order', () => {
    const route = planRoute(west(500), [...order('far', CENTER, east(3_000)), ...order('near', CENTER, east(1_000))]);
    const names = route.stops.map((s) => `${s.kind}:${s.orderId}`);
    expect(names.slice(0, 2).sort()).toEqual(['pickup:far', 'pickup:near']);
    expect(names.slice(2)).toEqual(['drop:near', 'drop:far']);
  });

  it('still respects pickup-before-drop when there are too many stops to try every order', () => {
    const stops = Array.from({ length: 6 }, (_, i) => order(`o${i}`, east(i * 400), west(i * 300 + 100))).flat();
    const seen = new Set<string>();
    const { stops: planned } = planRoute(CENTER, stops);
    expect(planned).toHaveLength(12);
    for (const s of planned) {
      if (s.kind === 'pickup') seen.add(s.orderId);
      else expect(seen.has(s.orderId)).toBe(true);
    }
  });
});

describe('ETA', () => {
  const base: EtaInput = {
    orderId: 'a', status: 'PICKED_UP', restaurant: CENTER, drop: east(3_000), prepMinutes: 15,
    acceptedAt: null, pickedUpAt: new Date(), riderStops: [order('a', CENTER, east(3_000))[1]!], riderPosition: CENTER,
  };

  it('is plausible and shrinks as the rider approaches', () => {
    const at = [0, 1_000, 2_000, 2_900].map((m) => etaSeconds({ ...base, riderPosition: east(m) })!);
    expect(at[0]).toBeGreaterThan(8 * 60); // 3 km in the city
    expect(at[0]).toBeLessThan(15 * 60);
    expect(at).toEqual([...at].sort((a, b) => b - a));
    expect(at[3]).toBeLessThan(60);
  });

  it("includes the rider's other stop when that comes first", () => {
    const alone = etaSeconds(base)!;
    const shared = etaSeconds({ ...base, riderStops: [...base.riderStops, { orderId: 'b', kind: 'drop', point: east(1_000) }] })!;
    expect(shared).toBeGreaterThan(alone);
  });

  it('covers every stage', () => {
    const none = { riderPosition: null, riderStops: [] };
    const placed = etaSeconds({ ...base, ...none, status: 'PLACED' })!;
    const ready = etaSeconds({ ...base, ...none, status: 'READY' })!;
    expect(placed - ready).toBe(15 * 60);
    expect(etaSeconds({ ...base, status: 'DELIVERED' })).toBe(0);
    expect(etaSeconds({ ...base, status: 'CANCELLED' })).toBeNull();
    const cooking = { ...base, ...none, status: 'ACCEPTED' as const };
    const start = Date.now();
    expect(etaSeconds({ ...cooking, acceptedAt: new Date(start - 10 * 60_000) }, start)! - ready).toBe(5 * 60);
    // Past its prep time the kitchen still needs a moment; the ETA must not claim it is done.
    expect(etaSeconds({ ...cooking, acceptedAt: new Date(start - 60 * 60_000) }, start)! - ready).toBe(120);
  });
});

describe('batching and ranking', () => {
  const idle = (id: string, distanceM: number, signal: Signal = Signal.LIVE) => ({ id, distanceM, signal, position: west(distanceM), stops: [] as Stop[] });

  it('batches along the same route but not in the opposite direction', () => {
    const carrying = order('a', CENTER, east(3_000));
    expect(fitsRoute(west(300), carrying, CENTER, east(3_300))).toBe(true);
    expect(fitsRoute(west(300), carrying, CENTER, west(4_000))).toBe(false);
    // Already 2 km down the road with the food: going back is not "on the way".
    expect(fitsRoute(east(2_000), [carrying[1]!], CENTER, east(3_300))).toBe(false);
    expect(fitsRoute(CENTER, [], CENTER, east(1_000))).toBe(false);
  });

  it('is nearest-first between idle riders', () => {
    expect(rank([idle('b', 900), idle('a', 200), idle('c', 4_000)], CENTER, east(2_000), 1).map((r) => r.id)).toEqual(['a', 'b', 'c']);
  });

  it('prefers a rider already going that way over a slightly nearer idle one, but not a much nearer one', () => {
    const going = { ...idle('going', 700), stops: order('a', CENTER, east(3_000)) };
    expect(rank([idle('idle', 300), going], CENTER, east(3_200), 1)[0]).toMatchObject({ id: 'going', batched: true });
    expect(rank([idle('idle', 100), { ...going, distanceM: 1_500 }], CENTER, east(3_200), 1)[0]!.id).toBe('idle');
    expect(rank([idle('idle', 900), { ...going, distanceM: 500 }], CENTER, west(3_200), 1)[0]!.id).toBe('idle');
  });

  it('asks riders it still hears from first, then quiet ones, then ones with only a seeded position', () => {
    const riders = [idle('seeded', 10, Signal.SEEDED), idle('quiet', 50, Signal.QUIET), idle('live', 3_000)];
    expect(rank(riders, CENTER, east(2_000), 1).map((r) => r.id)).toEqual(['live', 'quiet', 'seeded']);
  });

  it('travel time is symmetric and zero at the destination', () => {
    const p = offset(CENTER, 1_234, 45);
    expect(travelSeconds(CENTER, p)).toBeCloseTo(travelSeconds(p, CENTER), 6);
    expect(travelSeconds(p, p)).toBe(0);
  });
});
